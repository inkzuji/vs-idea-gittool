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
  unmerged: number;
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
    const selected = new Set(items.map(refName));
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
          // An upstream being deleted in the same batch cannot preserve these commits.
          const base = selected.has(upstream) ? 'HEAD' : refs.get(upstream)?.[0] ?? 'HEAD';
          const unmerged = Number(await repo.execText(['rev-list', '--count', `${base}..${hash}`, '--'], { quiet: true }));
          ready.push({ ...t, repo, hash, remote, merge, unmerged });
        } else {
          const names = repo.remotes.map(r => r.name).filter(n => t.name.startsWith(n + '/'));
          if (names.length !== 1) throw new Error(translate('Cannot determine the remote for {0}', t.name));
          ready.push({ ...t, repo, hash, remote: names[0], merge: `refs/heads/${t.name.slice(names[0].length + 1)}`, unmerged: 0 });
        }
      } catch (e) {
        errors.push(`${label(t)}: ${String(e)}`);
      }
    }
  }
  return ready;
}

function deletionTitle(local: number, remote: number) {
  if (!remote) return local === 1 ? translate('Delete Local Branch') : translate('Delete Local Branches');
  if (!local) return remote === 1 ? translate('Delete Remote Branch') : translate('Delete Remote Branches');
  return translate('Delete branches? Local: {0}, remote: {1}', local, remote);
}

async function confirmDeletion(items: Branch[], errors: string[]) {
  const remote = items.filter(b => b.type === 'remote').length;
  const local = items.length - remote;
  const mixed = local > 0 && remote > 0;
  const safe = items.filter(b => !b.unmerged);
  const hasUnmerged = safe.length < items.length;
  const repos = [...new Set(items.map(b => b.repo))];
  const lines = items.map(b => {
    const name = label(b, repos.length > 1 ? repositoryLabel(b.repo, repos) : '', mixed);
    if (!b.unmerged) return name;
    return b.unmerged === 1 ? translate('{0} — {1} unmerged commit', name, b.unmerged) : translate('{0} — {1} unmerged commits', name, b.unmerged);
  });
  if (errors.length) lines.push(translate('Skipped: {0}', errors.length));
  const title = deletionTitle(local, remote);
  const detail = [
    mixed && translate('Remote deletion affects other collaborators.'),
    hasUnmerged && translate('Force deletion may discard unmerged commits.'),
    lines.join('\n'),
  ].filter(Boolean).join('\n\n');
  const cancel = { title: translate('Cancel'), isCloseAffordance: true };
  if (!hasUnmerged) {
    const action = { title: items.length === 1 ? translate('Delete') : translate('Delete All') };
    const choice = await vscode.window.showWarningMessage(title, { modal: true, detail }, action, cancel);
    return choice?.title === action.title ? items : [];
  }

  const normal = mixed ? translate('Delete merged local ({0}) and remote ({1})', safe.length - remote, remote) : translate('Delete Merged Only ({0})', safe.length);
  const force = translate('Force Delete All');
  const buttons: vscode.MessageItem[] = safe.length ? [{ title: normal }, { title: force }, cancel] : [cancel, { title: force }];
  const choice = await vscode.window.showWarningMessage(title, { modal: true, detail }, ...buttons);
  if (choice?.title === normal) return safe;
  if (choice?.title === force) return items;
  return [];
}

async function deleteRemote(repo: Repository, remote: string, items: Branch[], errors: string[]) {
  // Explicit leases also protect against changes on the server that haven't been fetched yet.
  const leases = items.map(b => `--force-with-lease=${b.merge}:${b.hash}`);
  const result = await repo.exec(['push', '--porcelain', '--no-follow-tags', ...leases, '--', remote, ...items.map(b => `:${b.merge}`)], { allowFailure: true });
  const statuses = new Map(parsePushPorcelain(result.stdout).map(s => [s.to, s]));
  for (const b of items) {
    const status = statuses.get(b.merge);
    if (status?.flag !== '-') errors.push(`${label(b)}: ${status?.summary || result.stderr || translate('Push failed')}`);
  }
}

async function restore(items: Branch[]) {
  const errors: string[] = [];
  for (const [repo, branches] of group(items, b => b.repo)) {
    await repo.batch(async () => {
      for (const b of branches) {
        try {
          await repo.exec(['branch', '--no-track', '--', b.name, b.hash]);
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

export async function deleteBranches(ctx: Ctx, targets: DeleteTarget[]) {
  const errors: string[] = [];
  const unique = new Map<string, DeleteTarget>();
  for (const t of targets) {
    if (t.type !== 'local' && t.type !== 'remote') throw new Error(translate('Branch not found'));
    unique.set(JSON.stringify([t.root, t.type, t.name]), t);
  }
  const ready = await prepare(ctx, [...unique.values()], errors);
  const selected = ready.length ? await confirmDeletion(ready, errors) : [];
  if (ready.length && !selected.length) return;
  const undo: Branch[] = [];
  const skipped = ready.length - selected.length;
  let done = 0;
  if (selected.length) await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: translate('Delete Branches'), cancellable: false }, async progress => {
    for (const [repo, branches] of group(selected, b => b.repo)) {
      await repo.batch(async () => {
        const locals = branches.filter(b => b.type === 'local');
        for (const b of locals) {
          progress.report({ message: `${++done}/${selected.length} · ${b.name}` });
          try {
            const head = await repo.execText(['rev-parse', '--verify', `refs/heads/${b.name}`], { quiet: true });
            if (head.trim() !== b.hash) throw new Error(translate('Branch changed. Refresh and retry.'));
            await repo.exec(['branch', b.unmerged ? '-D' : '-d', '--', b.name]);
            undo.push(b);
          } catch (e) {
            errors.push(`${label(b)}: ${String(e)}`);
          }
        }
        for (const [remote, batch] of group(branches.filter(b => b.type === 'remote'), b => b.remote)) {
          done += batch.length;
          progress.report({ message: `${done}/${selected.length} · ${remote}` });
          try {
            await deleteRemote(repo, remote, batch, errors);
          } catch (e) {
            for (const b of batch) errors.push(`${label(b)}: ${String(e)}`);
          }
        }
      });
    }
  });
  const details = translate('Show Details');
  const revert = translate('Restore Local Branches');
  const actions = undo.length ? [revert] : [];
  if (errors.length) {
    getOutputChannel().appendLine(errors.join('\n'));
    actions.push(details);
  }
  const message = translate('Deleted: {0}. Skipped: {1}. Unavailable or failed: {2}.', unique.size - skipped - errors.length, skipped, errors.length);
  const choice = errors.length ? await vscode.window.showWarningMessage(message, ...actions) : await vscode.window.showInformationMessage(message, ...actions);
  if (choice === details) getOutputChannel().show(true);
  if (choice === revert) await restore(undo);
}
