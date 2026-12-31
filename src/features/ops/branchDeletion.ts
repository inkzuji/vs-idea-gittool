import { protectionFor } from './protection';
import { showDialog } from '../../host/dialog';
import * as vscode from 'vscode';
import type { Ctx } from '../../context';
import type { Repository } from '../../git/repository';
import { getOutputChannel } from '../../host/output';
import { repositoryLabel, repositoryName } from '../../shared/repositoryLabel';
import { translate } from '../../shared/l10n';
import { parsePushPorcelain } from './engine';

export interface DeleteTarget {
  root: string;
  name: string;
  type: 'local' | 'remote';
  hash?: string;
}

interface Branch extends DeleteTarget {
  repo: Repository;
  hash: string;
  remote: string;
  merge: string;
  upstream?: string;
  upstreamHash?: string;
  unmergedBase?: string;
  deletingUpstream?: boolean;
}

function group<T, K>(items: T[], key: (item: T) => K) {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const k = key(item);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(item);
  }
  return groups;
}

function label(b: DeleteTarget, repository = repositoryName(b.root), showLocal = true) {
  return [repository, showLocal && b.type === 'local' ? translate('Local') : '', b.name].filter(Boolean).join(' · ');
}

// Read the actual refs, including worktree occupancy and the configured upstream even after pruning.
async function snapshot(repo: Repository) {
  const fmt = '%(refname)%00%(objectname)%00%(worktreepath)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(symref)%00%(HEAD)';
  const text = await repo.execText(['for-each-ref', `--format=${fmt}`, 'refs/heads', 'refs/remotes'], { quiet: true });
  const refs = new Map<string, string[]>();
  for (const line of text.split('\n')) {
    const [full, ...fields] = line.split('\0');
    if (fields.length === 7) refs.set(full, fields);
  }
  return refs;
}

function refName(t: DeleteTarget) {
  return (t.type === 'local' ? 'refs/heads/' : 'refs/remotes/') + t.name;
}

async function prepare(ctx: Ctx, targets: DeleteTarget[], errors: string[]) {
  const ready: Branch[] = [];
  for (const [root, items] of group(targets, t => t.root)) {
    const repo = ctx.repos.get(root);
    if (!repo) {
      for (const t of items) errors.push(`${label(t)}: ${translate('The repository is not available any more')}`);
      continue;
    }
    let refs;
    try {
      refs = await snapshot(repo);
    } catch (e) {
      for (const t of items) errors.push(`${label(t)}: ${String(e)}`);
      continue;
    }
    for (const t of items) {
      try {
        const local = t.type === 'local';
        const row = refs.get(refName(t));
        if (!row) throw new Error(translate('Branch {0} not found', t.name));
        const [hash, occupied, upstream, remote, merge, symref, head] = row;
        if (symref || (t.hash && hash !== t.hash)) throw new Error(translate('Branch changed. Refresh and retry.'));
        if (head === '*' || occupied) throw new Error(translate('Branch is already checked out'));
        if (local) {
          ready.push({ ...t, repo, hash, remote, merge, upstream, upstreamHash: refs.get(upstream)?.[0] });
        } else {
          const names = repo.remotes.map(r => r.name).filter(n => t.name.startsWith(n + '/'));
          if (names.length !== 1) throw new Error(translate('Cannot determine the remote for {0}', t.name));
          const branch = t.name.slice(names[0].length + 1);
          if (protectionFor(repo)(branch)) throw new Error(translate('Protected branch {0} cannot be deleted', t.name));
          ready.push({ ...t, repo, hash, remote: names[0], merge: 'refs/heads/' + branch });
        }
      } catch (e) {
        errors.push(`${label(t)}: ${String(e)}`);
      }
    }
  }
  return ready;
}

async function confirmRemote(items: Branch[], tracking: Branch[]) {
  const repos = [...new Set(items.map(b => b.repo))];
  const display = (b: Branch) => label(b, repos.length > 1 ? repositoryLabel(b.repo, repos) : '', false);
  const detail = items.map(display).join('\n');
  const title = items.length === 1 ? translate('Delete Remote Branch') : translate('Delete Remote Branches');
  const remove = { title: items.length === 1 ? translate('Delete') : translate('Delete All') };
  const both = { title: translate('Also Delete Tracking Branches') };
  const cancel = { title: translate('Cancel'), isCloseAffordance: true };
  const choices = tracking.length ? [remove, both, cancel] : [remove, cancel];
  const locals = tracking.length ? '\n\n' + translate('Tracking local branches: {0}', tracking.map(display).join(', ')) : '';
  const choice = await vscode.window.showWarningMessage(title, { modal: true, detail: detail + locals }, ...choices);
  if (choice?.title === both.title) return 'both';
  if (choice?.title === remove.title) return 'remote';
  return 'cancel';
}

async function verifyTip(b: Branch) {
  const head = await b.repo.execText(['rev-parse', '--verify', refName(b)], { quiet: true });
  if (head.trim() !== b.hash) throw new Error(translate('Branch changed. Refresh and retry.'));
}

async function confirmUnmerged(locals: Branch[], remotes: Branch[]) {
  const details: string[] = [];
  const repos = [...new Set(locals.map(b => b.repo))];
  for (const b of locals) {
    // A tracking ref being deleted in the same request cannot protect the local commits.
    b.deletingUpstream = remotes.some(r => r.repo === b.repo && refName(r) === b.upstream);
    const base = !b.deletingUpstream && b.upstreamHash ? b.upstreamHash : (await b.repo.execText(['rev-parse', '--verify', 'HEAD'], { quiet: true })).trim();
    const log = await b.repo.execText(['log', '--format=%h %s', `${base}..${b.hash}`, '--'], { quiet: true });
    if (!log.trim()) continue;
    b.unmergedBase = base;
    details.push(`${label(b, repositoryLabel(b.repo, repos))}\n${log.trim()}`);
  }
  if (!details.length) return true;
  const force = { title: translate('Force Delete') };
  const cancel = { title: translate('Cancel'), isCloseAffordance: true };
  const answer = await vscode.window.showWarningMessage(translate('Force delete branches with unmerged commits?'), {
    modal: true, detail: details.join('\n\n'),
  }, force, cancel);
  return answer === force;
}

async function deleteLocal(b: Branch) {
  await verifyTip(b);
  const result = await b.repo.exec(['branch', '-d', '--', b.name], { allowFailure: true });
  if (!result.exitCode) return;
  if (!b.unmergedBase || !/is not fully merged\b/.test(result.stderr)) throw new Error(result.stderr);
  const fresh = await snapshot(b.repo);
  const row = fresh.get(refName(b));
  if (!row || row[0] !== b.hash || row[1] || row[2] !== b.upstream || row[5] || row[6] === '*') {
    throw new Error(translate('Branch changed. Refresh and retry.'));
  }
  const upstream = fresh.get(row[2])?.[0];
  if (upstream !== b.upstreamHash && !(b.deletingUpstream && !upstream)) throw new Error(translate('Branch changed. Refresh and retry.'));
  const base = !b.deletingUpstream && upstream ? upstream : (await b.repo.execText(['rev-parse', '--verify', 'HEAD'], { quiet: true })).trim();
  if (base !== b.unmergedBase) throw new Error(translate('Branch changed. Refresh and retry.'));
  await verifyTip(b);
  await b.repo.exec(['branch', '-D', '--', b.name]);
}

async function deleteRemote(repo: Repository, remote: string, items: Branch[], errors: string[]) {
  const protectedBranch = protectionFor(repo);
  for (const b of items) {
    if (protectedBranch(b.merge.slice('refs/heads/'.length))) throw new Error(translate('Protected branch {0} cannot be deleted', b.name));
    await verifyTip(b);
  }
  const leases = items.map(b => '--force-with-lease=' + b.merge + ':' + b.hash);
  const result = await repo.exec(['push', '--porcelain', '--no-follow-tags', ...leases, '--', remote, ...items.map(b => ':' + b.merge)], { allowFailure: true });
  const statuses = new Map(parsePushPorcelain(result.stdout).map(s => [s.to, s]));
  const removed: Branch[] = [];
  for (const b of items) {
    const status = statuses.get(b.merge);
    if (status?.flag === '-') {
      removed.push(b);
      continue;
    }
    if (/remote ref does not exist|stale info/.test((status?.summary ?? '') + result.stderr)) {
      const live = await repo.exec(['ls-remote', '--exit-code', '--refs', remote, b.merge], { quiet: true, allowFailure: true });
      if (live.exitCode === 2) {
        // Prune only the confirmed stale tracking ref. Never remove a concurrently updated tip.
        const prune = await repo.exec(['update-ref', '-d', refName(b), b.hash], { allowFailure: true });
        if (!prune.exitCode) {
          removed.push(b);
          continue;
        }
      }
    }
    errors.push(label(b) + ': ' + (status?.summary || result.stderr || translate('Push failed')));
  }
  return removed;
}

// Retain the original tips for the current window even after VS Code dismisses a toast.
const recoverable = new Set<Branch>();

export async function restoreDeletedBranch(ctx: Ctx) {
  const candidates = [...recoverable].reverse().filter(b => ctx.repos.get(b.root) === b.repo);
  if (!candidates.length) return void vscode.window.showInformationMessage(translate('No deleted branches in this session'));
  const choice = await vscode.window.showQuickPick(candidates.map(branch => ({
    label: branch.name, description: branch.hash.slice(0, 8), detail: branch.root, branch,
  })), { title: translate('Restore Deleted Branch…'), matchOnDetail: true });
  if (choice) await restore([choice.branch]);
}

async function restore(items: Branch[]) {
  const errors: string[] = [];
  for (const [repo, branches] of group(items, b => b.repo)) {
    await repo.batch(async () => {
      for (const b of branches) {
        try {
          await repo.exec(['branch', '--no-track', '--', b.name, b.hash]);
          recoverable.delete(b);
          if (b.remote && b.merge) {
            await repo.exec(['config', '--local', `branch.${b.name}.remote`, b.remote]);
            await repo.exec(['config', '--local', `branch.${b.name}.merge`, b.merge]);
          }
        } catch (e) {
          errors.push(`${label(b)}: ${String(e)}`);
        }
      }
    });
  }
  if (errors.length) {
    getOutputChannel().appendLine(errors.join('\n'));
    getOutputChannel().show(true);
    void vscode.window.showWarningMessage(errors.length === 1 ? translate('Restore failed for {0} branch.', errors.length) : translate('Restore failed for {0} branches.', errors.length));
  } else void vscode.window.showInformationMessage(items.length === 1 ? translate('Restored {0} local branch.', items.length) : translate('Restored {0} local branches.', items.length));
}

async function reviewDeleted(items: Branch[]) {
  const repos = [...new Set(items.map(b => b.repo))];
  const branches = await Promise.all(items.map(async b => {
    const log = await b.repo.execText(['log', '--format=%H%x00%s%x00%an%x00%at', b.unmergedBase + '..' + b.hash, '--'], { quiet: true });
    const commits = log.split('\n').filter(Boolean).map(line => {
      const [hash, subject, author, time] = line.split('\0');
      return { hash, subject, author, date: Number(time) };
    });
    return { repository: repositoryLabel(b.repo, repos), branch: b.name, base: b.upstreamHash === b.unmergedBase ? b.upstream : b.unmergedBase?.slice(0, 8), commits };
  }));
  const answer = await showDialog<{ index: number }>('ops.notFullyMerged', { branches }, {
    title: translate('Branch Was Not Fully Merged'),
    handlers: {
      showDiff: async ({ index, hash }: { index: number; hash: string }) => {
        if (branches[index]?.commits.some(c => c.hash === hash)) {
          await vscode.commands.executeCommand('ideagittool.showCommitDiff', { root: items[index].root, hash });
        }
      },
    },
  });
  if (answer && items[answer.index]) await restore([items[answer.index]]);
}

async function trackingBranches(ctx: Ctx, remotes: Branch[]) {
  const candidates: DeleteTarget[] = [];
  for (const [repo, branches] of group(remotes, b => b.repo)) {
    const names = new Set(branches.map(refName));
    for (const [ref, [hash, occupied, upstream]] of await snapshot(repo)) {
      if (ref.startsWith('refs/heads/') && !occupied && names.has(upstream)) {
        candidates.push({ root: repo.root, name: ref.slice('refs/heads/'.length), type: 'local', hash });
      }
    }
  }
  return prepare(ctx, candidates, []);
}

async function deletableUpstreams(items: Branch[]) {
  const targets: DeleteTarget[] = [];
  for (const [repo, branches] of group(items, b => b.repo)) {
    const refs = await snapshot(repo);
    const tracked = new Set([...refs.values()].map(row => row[2]));
    for (const b of branches) {
      if (!b.upstreamHash || !b.upstream?.startsWith('refs/remotes/') || tracked.has(b.upstream)) continue;
      if (refs.get(b.upstream)?.[0] !== b.upstreamHash || protectionFor(repo)(b.merge.slice('refs/heads/'.length))) continue;
      targets.push({ root: b.root, name: b.upstream.slice('refs/remotes/'.length), type: 'remote', hash: b.upstreamHash });
    }
  }
  return targets;
}

export async function deleteBranches(ctx: Ctx, targets: DeleteTarget[]) {
  const errors: string[] = [];
  const unique = new Map<string, DeleteTarget>();
  for (const t of targets) {
    if (t.type !== 'local' && t.type !== 'remote') throw new Error(translate('Branch not found'));
    unique.set(JSON.stringify([t.root, t.type, t.name]), t);
  }
  const ready = await prepare(ctx, [...unique.values()], errors);
  if (errors.length) {
    void vscode.window.showWarningMessage(errors.join('\n'));
    return;
  }
  const locals = ready.filter(b => b.type === 'local');
  const remotes = ready.filter(b => b.type === 'remote');
  let tracking: Branch[] = [];
  if (remotes.length) {
    const candidates = (await trackingBranches(ctx, remotes)).filter(b => !locals.some(l => l.repo === b.repo && l.name === b.name));
    const choice = await confirmRemote(remotes, candidates);
    if (choice === 'cancel') return;
    if (choice === 'both') tracking = candidates;
  }
  if (!(await confirmUnmerged([...locals, ...tracking], remotes))) return;
  // A modal may have stayed open while another Git client changed a selected ref.
  const selected = [...ready, ...tracking];
  const current = await prepare(ctx, selected, errors);
  if (errors.length) return void vscode.window.showWarningMessage(errors.join('\n'));
  for (const b of current) {
    const old = selected.find(t => t.repo === b.repo && refName(t) === refName(b));
    if (!old || b.upstream !== old.upstream || b.upstreamHash !== old.upstreamHash || b.remote !== old.remote || b.merge !== old.merge) {
      return void vscode.window.showWarningMessage(translate('Branch changed. Refresh and retry.'));
    }
  }
  const undo: Branch[] = [];
  const removed: Branch[] = [];
  const removeLocals = async (items: Branch[]) => {
    for (const [repo, branches] of group(items, b => b.repo)) {
      await repo.batch(async () => {
        for (const b of branches) {
          try {
            await deleteLocal(b);
            undo.push(b);
            recoverable.add(b);
          } catch (e) {
            errors.push(label(b) + ': ' + String(e));
          }
        }
      });
    }
  };
  await removeLocals(locals);
  if (remotes.length && !errors.length) {
    for (const [repo, branches] of group(remotes, b => b.repo)) {
      await repo.batch(async () => {
        for (const [remote, batch] of group(branches, b => b.remote)) {
          try {
            removed.push(...await deleteRemote(repo, remote, batch, errors));
          } catch (e) {
            errors.push(String(e));
          }
        }
      });
    }
    await removeLocals(tracking.filter(b => removed.some(r => r.repo === b.repo && refName(r) === b.upstream)));
  }
  if (!undo.length && !removed.length && !errors.length) return;
  const unmerged = undo.filter(b => b.unmergedBase);
  const actions: string[] = [];
  const revert = translate('Restore Local Branches');
  const details = translate('Show Details');
  const view = translate('View Commits');
  const tracked = translate('Delete Tracked Branch');
  if (undo.length) actions.push(revert);
  if (unmerged.length) actions.push(view);
  let linked: DeleteTarget[] = [];
  if (!remotes.length && !errors.length && undo.some(b => b.upstreamHash)) {
    try {
      linked = await deletableUpstreams(undo);
    } catch (error) {
      errors.push(String(error));
    }
  }
  if (linked.length) actions.push(tracked);
  const repos = [...new Set(ready.map(r => r.repo))];
  const names = [...undo, ...removed].map(b => label(b, repos.length > 1 ? repositoryLabel(b.repo, repos) : '', false));
  let message = translate('Delete Branches');
  if (names.length === 1) message = translate('Deleted branch: {0}', names[0]);
  if (names.length > 1) message = translate('Deleted branches: {0}', names.join(', '));
  if (unmerged.length) message += ' ' + translate('Unmerged commits were discarded');
  if (errors.length) {
    getOutputChannel().appendLine(errors.join('\n'));
    message += ' ' + errors[0];
    actions.push(details);
  }
  const choice = errors.length ? await vscode.window.showWarningMessage(message, ...actions) : await vscode.window.showInformationMessage(message, ...actions);
  if (choice === details) getOutputChannel().show(true);
  if (choice === revert) await restore(undo);
  if (choice === view) await reviewDeleted(unmerged);
  if (choice === tracked) await deleteBranches(ctx, linked);
}

/** The cleanup tool confirms the entire selected list once, before any ref is touched. */
export async function cleanupBranches(ctx: Ctx, repo: Repository) {
  await repo.refresh();
  const refs = await snapshot(repo);
  const targets = repo.refs.filter(r => r.type === 'local' || r.type === 'remote');
  const candidates = targets.filter(r => r.type === 'local' && !r.current && !refs.get(r.fullName)?.[1]);
  if (!candidates.length) {
    void vscode.window.showInformationMessage(translate('No local branches available for cleanup'));
    return;
  }
  const selection = await showDialog<{ names: string[] }>('ops.cleanupBranches', {
    candidates, targets, current: repo.info.headHash,
  }, {
    title: translate('Branches Cleanup'),
    handlers: {
      merged: async ({ hash }: { hash: string }) => {
        if (hash !== repo.info.headHash && !targets.some(r => r.hash === hash)) throw new Error(translate('Branch changed. Refresh and retry.'));
        const text = await repo.execText(['for-each-ref', '--merged=' + hash, '--format=%(objectname)', 'refs/heads'], { quiet: true });
        return text.trim().split('\n');
      },
    },
  });
  if (!selection) return;
  const chosen = candidates.filter(r => selection.names.includes(r.name));
  if (!chosen.length) return;
  const remove = translate('Delete');
  const answer = await vscode.window.showWarningMessage(translate('Delete Local Branches'), {
    modal: true, detail: chosen.map(r => r.name).join('\n'),
  }, remove);
  if (answer === remove) await deleteBranches(ctx, chosen.map(r => ({ type: 'local', root: repo.root, name: r.name, hash: r.hash })));
}
