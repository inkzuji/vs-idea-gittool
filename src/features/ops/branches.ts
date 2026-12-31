import { deleteBranches } from './branchDeletion';
import * as vscode from 'vscode';
import { translate } from '../../shared/l10n';
import { Ctx } from '../../context';
import { Repository } from '../../git/repository';
import { showDialog } from '../../host/dialog';
import { openMultiDiff } from '../../host/gitContent';
import { getOutputChannel } from '../../host/output';
import { withProgress } from '../../host/ui';
import { showError } from '../../host/webviewHost';
import { ActionItem } from '../../shared/branchesProtocol';
import { repositoryLabel, repositoryName } from '../../shared/repositoryLabel';
import { Ref } from '../../shared/types';
import { NEW_WORKTREE, OPEN_WORKTREE, refActionModel } from './branchActions';
import { diffChanges } from './changes';
import { putLocalHistoryLabel, remoteOf, repoFor, reportOutcome, RootArg, settings, withSmartOperation } from './common';
import { checkWorktreeConflict } from './worktrees';
import { checkout, hasLocalChanges, isAncestor, revParse, validateNewBranch, worktreeOfBranch } from './engine';
import { merge, rebase } from './history';
import { ijIcon } from './icons';
import { pull, pushCommand } from './remote';
import { updateProjectCommand } from './update';

export type RefKind = 'local' | 'remote' | 'tag';

export interface BranchArg extends RootArg {
  name: string;
  type?: RefKind;
}

// ------------------------------------------------------------------ branches tab helpers

/** Branches checked out recently, from the HEAD reflog ("checkout: moving from A to B"). */
export async function recentBranches(repo: Repository, limit = 5): Promise<string[]> {
  const out = await repo.execText(['reflog', 'show', '--format=%gs', '-n', '300', 'HEAD', '--'], { quiet: true, allowFailure: true });
  const seen: string[] = [];
  for (const line of out.split('\n')) {
    const m = /^checkout: moving from (.+) to (.+)$/.exec(line);
    if (!m) continue;
    for (const b of [m[2], m[1]]) {
      if (b === repo.info.branch || seen.includes(b)) continue;
      if (repo.refs.some(r => r.type === 'local' && r.name === b)) seen.push(b);
    }
    if (seen.length >= limit) break;
  }
  return seen;
}

/** Synchronous branch control (Settings | Git: "Execute branch operations on all roots"). */
export function syncControl(ctx: Ctx) {
  return ctx.repos.repositories.length > 1 && settings().get<boolean>('branches.syncControl', true);
}

/**
 * Runs one action of a ref submenu (see refActionModel). With `roots` (synchronous branch control) the action
 * runs in every repository through runInRoots (precheck, per-repository report, undo); New Branch from…
 * shows one dialog for all of them.
 */
export async function runRefAction(ctx: Ctx, repo: Repository, ref: Ref, action: string, roots?: string[]) {
  const arg = { root: repo.root, name: ref.name, type: ref.type as RefKind };
  if (action === 'ideagittool.branch.delete' && (ref.type === 'local' || ref.type === 'remote')) {
    const type = ref.type;
    const targets = (roots ?? [repo.root]).map(root => {
      const selected = root === repo.root ? ref : ctx.repos.get(root)?.refs.find(r => r.fullName === ref.fullName);
      if (!selected) throw new Error(translate('Branch changed. Refresh and retry.'));
      return { root, name: ref.name, type, hash: selected.hash };
    });
    return deleteBranches(ctx, targets);
  }
  if (action === OPEN_WORKTREE) return vscode.commands.executeCommand('ideagittool.worktrees.open', { root: repo.root, branch: ref.name });
  if (action === NEW_WORKTREE) return vscode.commands.executeCommand('ideagittool.worktrees.create', { root: repo.root, ref: ref.name });
  if (action === 'ideagittool.branch.newBranchFrom' && roots) return newBranchCommand(ctx, { roots, startPoint: ref.name, title: translate('Create Branch from {0}', ref.name) });
  if (roots && roots.length > 1) return runInRoots(ctx, roots, ref, action);
  for (const root of roots ?? [repo.root]) await vscode.commands.executeCommand(action, { ...arg, root });
}

// ------------------------------------------------------------------ synchronous branch control (several repositories)

/** What a synchronous action did to one repository, so that it can be undone. */
interface Undoable {
  /** Branch checked out before the action; undefined when HEAD was detached. */
  branch?: string;
  /** HEAD before the action. */
  hash: string;
  /** HEAD right after the action; the undo refuses when HEAD moved since (the user continued working). */
  after?: string;
  /** Local branch the action created or checked out (Checkout of a remote branch, New Branch); removed with the undo. */
  created?: string;
  /** Tip of `created` right after the action; the undo touches the branch only while it still points there. */
  createdHash?: string;
  /** Tip of `created` before it was overwritten (New Branch with overwrite); restored instead of removing the branch. */
  previous?: string;
}

/**
 * How an action can be undone: by checking out the previous branch again, or only by resetting the rewritten branch.
 * "Checkout and Rebase onto…" rewrites the *other* branch (its previous tip is not recorded), so it is not undoable here.
 */
const UNDO_CHECKOUT = new Set(['ideagittool.branch.checkout', 'ideagittool.tag.checkout', 'ideagittool.branch.checkoutAndUpdate']);
const UNDO_HISTORY = new Set(['ideagittool.branch.mergeIntoCurrent', 'ideagittool.tag.mergeIntoCurrent', 'ideagittool.branch.rebaseCurrentOnto', 'ideagittool.branch.pullRebase', 'ideagittool.branch.pullMerge']);

export type RootStatus = 'done' | 'failed' | 'skipped';

/** Result of a synchronous action in one repository. */
export interface RootRun {
  /** The repository; undefined when the root is not open any more (reported as skipped). */
  repo?: Repository;
  /** Root path, also for a repository that is gone. */
  root: string;
  status: RootStatus;
  /** Why the repository was skipped or failed. */
  detail?: string;
  undo?: Undoable;
  /** The command id that ran, decides how the repository can be undone. */
  action: string;
}

/** Distinguishing name of a run's repository ("repo (2)" for equal folder names), or the folder of a gone root. */
function runLabel(run: RootRun, repos: Repository[]) {
  return run.repo ? repositoryLabel(run.repo, repos) : repositoryName(run.root);
}

/** Name of the action in reports (the same words as its menu item). */
function actionName(action: string, ref: Ref): string {
  switch (action) {
    case 'ideagittool.branch.checkout':
    case 'ideagittool.tag.checkout':
      return translate("Checkout '{0}'", ref.name);
    case 'ideagittool.branch.checkoutAndUpdate':
      return translate('Checkout and Update {0}', ref.name);
    case 'ideagittool.branch.checkoutAndRebase':
      return translate("Checkout and Rebase onto '{0}'", ref.name);
    case 'ideagittool.branch.mergeIntoCurrent':
    case 'ideagittool.tag.mergeIntoCurrent':
      return translate("Merge '{0}'", ref.name);
    case 'ideagittool.branch.rebaseCurrentOnto':
      return translate("Rebase onto '{0}'", ref.name);
    case 'ideagittool.branch.pullRebase':
    case 'ideagittool.branch.pullMerge':
      return translate("Pull '{0}'", ref.name);
    case 'ideagittool.branch.compare':
      return translate("Compare with '{0}'", ref.name);
    case 'ideagittool.branch.showDiffWithWorkingTree':
      return translate('Show Diff with Working Tree');
    case 'ideagittool.branch.push':
      return translate('Push…');
    case 'ideagittool.branch.update':
      return translate('Update');
    case 'ideagittool.branch.rename':
      return translate('Rename…');
    case 'ideagittool.branch.trackRemote':
      return translate('Set Tracked Branch…');
    case 'ideagittool.branch.toggleFavorite':
      return translate('Add to Favorites');
    case 'ideagittool.createBranch':
      return translate('New Branch {0}', ref.name);
    default:
      return action;
  }
}

/**
 * Prechecks a repository for a synchronous action. Returns the reason to skip it, or the snapshot to undo with.
 * Nothing is executed here: every repository is checked before the first one is touched.
 */
async function precheck(repo: Repository, ref: Ref, action: string): Promise<{ skip: string } | { undo: Undoable }> {
  if (repo.detectOperation() !== 'none') return { skip: translate('An operation is in progress') };
  if (repo.status.conflicts.length) return { skip: translate('Unresolved conflicts') };
  const fullName = ref.type === 'local' ? `refs/heads/${ref.name}` : ref.type === 'remote' ? `refs/remotes/${ref.name}` : `refs/tags/${ref.name}`;
  if (!(await revParse(repo, fullName))) return { skip: translate('{0} not found', ref.name) };
  const hash = repo.info.headHash ?? (await revParse(repo, 'HEAD'));
  if (!hash) return { skip: translate('No commits yet') };
  const undo: Undoable = { branch: repo.info.branch, hash };
  // Checkout of a remote branch creates the tracking local branch of the same name.
  if (ref.type === 'remote' && action === 'ideagittool.branch.checkout') {
    const local = ref.name.slice((ref.remote?.length ?? 0) + 1);
    if (!repo.refs.some(r => r.type === 'local' && r.name === local)) undo.created = local;
  }
  return { undo };
}

/** Runs the action in one repository: the commands of this module directly (quietly, the run reports), others through their command. */
async function runOne(ctx: Ctx, run: RootRun, ref: Ref, action: string) {
  const repo = run.repo!;
  const { root } = repo;
  const arg: BranchArg = { root, name: ref.name, type: ref.type as RefKind };
  const quiet = { quiet: true };
  try {
    switch (action) {
      case 'ideagittool.branch.checkout':
        await checkoutRefIn(repo, arg, quiet);
        break;
      case 'ideagittool.tag.checkout':
        // Checkout Tag: a detached HEAD at the tag (checkoutRevisionCommand for a resolved repository).
        await checkoutRevisionIn(repo, `refs/tags/${ref.name}`, quiet);
        break;
      case 'ideagittool.branch.checkoutAndRebase':
        await checkoutAndRebaseIn(repo, arg, quiet);
        break;
      case 'ideagittool.branch.mergeIntoCurrent':
        await mergeIn(repo, ref.name);
        break;
      case 'ideagittool.tag.mergeIntoCurrent':
        await mergeIn(repo, `refs/tags/${ref.name}`);
        break;
      case 'ideagittool.branch.rebaseCurrentOnto':
        await rebaseCurrentOntoIn(repo, arg);
        break;
      case 'ideagittool.branch.pullRebase':
        await pullIntoIn(repo, ref.name, true);
        break;
      case 'ideagittool.branch.pullMerge':
        await pullIntoIn(repo, ref.name, false);
        break;
      case 'ideagittool.branch.checkoutAndUpdate':
        await checkoutAndUpdateIn(ctx, repo, arg, quiet);
        break;
      case 'ideagittool.branch.update':
        await updateBranchIn(ctx, repo, arg, quiet);
        break;
      default:
        await vscode.commands.executeCommand(action, arg);
    }
  } catch (e) {
    run.status = 'failed';
    run.detail = e instanceof Error ? e.message : String(e);
    return;
  }
  await repo.refresh();
  // The action may have stopped with conflicts (merge, rebase): the user resolves them in that repository.
  if (repo.detectOperation() !== 'none') {
    run.status = 'failed';
    run.detail = repo.detectOperation() === 'rebase' ? translate('Rebase stopped with conflicts') : translate('Merge stopped with conflicts');
    return;
  }
  if (repo.status.conflicts.length) {
    run.status = 'failed';
    run.detail = translate('Unresolved conflicts');
    return;
  }
  if (run.undo) run.undo.after = repo.info.headHash;
  if (run.undo?.created) run.undo.createdHash = await revParse(repo, `refs/heads/${run.undo.created}`);
  run.status = 'done';
}

/**
 * Undoes a successful synchronous action in one repository, locally only. Refuses when HEAD moved after the action
 * or the working tree has changes (the user's later work is never overwritten); returns the reason when refused.
 */
export async function undoRun(run: RootRun): Promise<string | undefined> {
  const { repo, undo } = run;
  if (!repo || !undo) return undefined;
  // Read the live state: the cached info may predate what the user did since the action.
  await repo.refresh();
  const head = await revParse(repo, 'HEAD');
  if (undo.after && head !== undo.after) return translate('HEAD moved since the operation');
  if (await hasLocalChanges(repo, true)) return translate('The working tree has changes');
  if (UNDO_HISTORY.has(run.action!)) {
    // Merge / rebase rewrote the branch: only a reset to the previous tip undoes it.
    await repo.batch(() => repo.exec(['reset', '--hard', undo.hash, '--']));
  } else {
    // A branch the action created is removed (or put back) only while it still points at what the action created;
    // this is checked before anything else changes.
    if (undo.created) {
      const now = await revParse(repo, `refs/heads/${undo.created}`);
      if (now && undo.createdHash && now !== undo.createdHash) return translate('{0} has new commits', undo.created);
    }
    // Checkout: back to the previous branch (or the previous commit of a detached HEAD), never forced.
    const back = undo.branch ? ['checkout', undo.branch, '--'] : ['checkout', '--detach', undo.hash, '--'];
    const r = await repo.exec(back, { allowFailure: true });
    if (r.exitCode !== 0) return translate('Checkout failed');
    if (undo.created) {
      if (undo.previous) await repo.exec(['branch', '-f', '--', undo.created, undo.previous], { allowFailure: true });
      else await repo.exec(['branch', '-D', '--', undo.created], { allowFailure: true });
    }
  }
  await repo.refresh();
  return undefined;
}

/** "repo · branch" of every target of a synchronous action, so that the user sees where it runs. */
export function targetLabel(repo: Repository, repos?: Repository[]) {
  return `${repos && repos.length > 1 ? repositoryLabel(repo, repos) : repo.name} · ${repo.info.branch ?? repo.info.headHash?.slice(0, 8) ?? 'HEAD'}`;
}

/** Result of a synchronous run: per-repository statuses and the texts of the report. */
export function syncReport(runs: RootRun[], action: string, ref: Ref) {
  const repos = runs.flatMap(r => (r.repo ? [r.repo] : []));
  const name = actionName(action, ref);
  const failed = runs.filter(r => r.status === 'failed').length;
  const skipped = runs.filter(r => r.status === 'skipped').length;
  const title = failed
    ? translate('{0} failed in {1} of {2} repositories', name, failed, runs.length)
    : skipped
      ? translate('{0} completed with {1} of {2} repositories skipped', name, skipped, runs.length)
      : translate('{0} completed in {1} repositories', name, runs.length);
  const lines = runs.map(r => {
    const state = r.status === 'done' ? translate('done') : r.status === 'failed' ? translate('failed') : translate('skipped');
    const label = runLabel(r, repos);
    return r.detail ? translate('{0}: {1} ({2})', label, state, r.detail) : translate('{0}: {1}', label, state);
  });
  return { title, lines, failed, skipped };
}

/**
 * Shows the per-repository result of a synchronous run and, when some repositories failed, offers to undo the
 * successful ones. Everything stays local: nothing is pushed and no remote is changed.
 */
async function reportAndOfferUndo(runs: RootRun[], action: string, ref: Ref, canUndo: boolean) {
  const repos = runs.flatMap(r => (r.repo ? [r.repo] : []));
  const report = syncReport(runs, action, ref);
  getOutputChannel().appendLine([report.title, ...report.lines].join('\n'));
  const undoable = canUndo && report.failed > 0 ? runs.filter(r => r.status === 'done' && r.undo) : [];
  const undoLabel = translate('Undo Successful Repositories');
  const details = translate('Show Details');
  const buttons = undoable.length ? [undoLabel, details] : [details];
  const detail = report.lines.join('\n');
  const choice = report.failed
    ? await vscode.window.showWarningMessage(report.title, { modal: true, detail }, ...buttons)
    : await vscode.window.showInformationMessage(report.title, { modal: false, detail }, ...buttons);
  if (choice === details) getOutputChannel().show(true);
  if (choice !== undoLabel) return;
  const refused: string[] = [];
  for (const run of undoable) {
    const problem = await undoRun(run);
    if (problem) refused.push(translate('{0}: {1}', repositoryLabel(run.repo!, repos), problem));
  }
  if (refused.length) {
    getOutputChannel().appendLine([translate('Could not undo:'), ...refused].join('\n'));
    await vscode.window.showWarningMessage(translate('Could not undo {0} repositories. Their later changes were kept; see the Git console.', refused.length));
  } else {
    await vscode.window.showInformationMessage(translate('Undid {0} repositories', undoable.length));
  }
}

/**
 * Runs a ref action in several repositories like IntelliJ with "Execute branch operations on all roots":
 * every repository is prechecked first, the action runs root by root, and one notification lists the result
 * of each. When some failed, the successful ones can be undone together (locally only).
 * A root that is not open any more is reported as skipped.
 */
export async function runInRoots(ctx: Ctx, roots: string[], ref: Ref, action: string): Promise<RootRun[]> {
  const runs: RootRun[] = [];
  for (const root of roots) {
    const repo = ctx.repos.get(root);
    if (!repo) {
      runs.push({ root, status: 'skipped', detail: translate('The repository is not available any more'), action });
      continue;
    }
    const check = await precheck(repo, ref, action);
    if ('skip' in check) runs.push({ repo, root, status: 'skipped', detail: check.skip, action });
    else runs.push({ repo, root, status: 'skipped', undo: check.undo, action });
  }
  for (const run of runs) if (run.undo) await runOne(ctx, run, ref, action);
  await reportAndOfferUndo(runs, action, ref, UNDO_CHECKOUT.has(action) || UNDO_HISTORY.has(action));
  return runs;
}

/** The submenu of a ref, as shown by the Branches tab. `repos` are the repositories of a synchronous (common) action. */
export async function refActionsFor(repo: Repository, ref: Ref, opts: { repos?: Repository[]; mac: boolean }): Promise<ActionItem[]> {
  const repos = opts.repos;
  const sync = !!repos && repos.length > 0;
  const otherWorktree = ref.type === 'local' && !sync ? !!(await worktreeOfBranch(repo, ref.name)) : false;
  return refActionModel(ref as Ref & { type: RefKind }, { currentBranch: repo.info.branch, otherWorktree, sync, mac: opts.mac });
}

export async function checkoutTagOrRevision(ctx: Ctx, repo: Repository) {
  const refs = repo.refs.map(r => ({ value: r.name, icon: r.type === 'tag' ? 'nodes/tag' : 'general/vcs', group: r.type === 'local' ? translate('Local') : r.type === 'remote' ? translate('Remote') : translate('Tags') }));
  await showDialog('ops.checkoutRevision', { refs }, {
    title: translate('Checkout Tag or Revision'),
    validate: async (v: { ref: string }) => {
      const ok = await repo.exec(['rev-parse', '-q', '--verify', `${v.ref}^{commit}`], { allowFailure: true, quiet: true });
      if (ok.exitCode !== 0) return translate('Revision not found: {0}', v.ref);
      setTimeout(() => void vscode.commands.executeCommand('ideagittool.checkoutRevision', { root: repo.root, hash: v.ref }), 0);
      return true;
    },
  });
}

// ------------------------------------------------------------------ branch commands

function findRef(repo: Repository, arg: BranchArg): Ref | undefined {
  return repo.refs.find(r => r.name === arg.name && (!arg.type || r.type === arg.type));
}

export async function newBranchCommand(ctx: Ctx, arg?: RootArg & { startPoint?: string; title?: string; roots?: string[] }) {
  if (arg?.roots && arg.roots.length > 1) return newBranchInRoots(ctx, arg.roots, arg.startPoint, arg.title);
  const repo = await repoFor(ctx, arg);
  const start = arg?.startPoint;
  const startRef = start ? repo.refs.find(r => r.name === start) : undefined;
  const initial = startRef?.type === 'remote' ? start!.slice((startRef.remote?.length ?? 0) + 1) : '';
  const title = arg?.title ?? (start ? translate('Create Branch from {0}', startRef ? start : start.slice(0, 8)) : translate('Create New Branch'));
  const res = await showDialog<{ name: string; checkout: boolean; overwrite: boolean }>(
    'ops.newBranch',
    {
      title,
      okLabel: translate('Create'),
      initial,
      mode: 'create',
      checkout: true,
      showCheckout: true,
      showOverwrite: true,
      locals: repo.refs.filter(r => r.type === 'local').map(r => r.name),
      remotes: repo.refs.filter(r => r.type === 'remote').map(r => r.name),
    },
    { title, validate: (v: { name: string; overwrite: boolean }) => validateNewBranch(repo, v.name, v.overwrite) ?? true },
  );
  if (!res) return;
  const from = start ?? 'HEAD';
  if (res.checkout) {
    if (res.overwrite && repo.info.branch === res.name) throw new Error(translate('Cannot overwrite current branch {0}', res.name));
    const outcome = await withSmartOperation(repo, 'checkout', force =>
      repo.batch(() => checkout(repo, from, { newBranch: res.name, overwrite: res.overwrite, force, track: startRef?.type === 'remote' ? undefined : false })),
      { destination: start ?? res.name },
    );
    if (!outcome) return;
    if (outcome.kind === 'success') void vscode.window.showInformationMessage(start ? translate('Checked out new branch {0} from {1}', res.name, start) : translate('Checked out new branch {0}', res.name));
    else await reportOutcome(repo, outcome, { operation: 'checkout', failedTitle: translate('Could not create new branch {0}', res.name) });
  } else {
    await repo.batch(() => repo.exec(['branch', ...(res.overwrite ? ['-f'] : []), res.name, from]));
    void vscode.window.showInformationMessage(translate('Branch {0} was created', res.name));
  }
}

/** New Branch… with synchronous branch control: one dialog, the branch is created in every repository. */
async function newBranchInRoots(ctx: Ctx, roots: string[], start?: string, title = start ? translate('Create Branch from {0}', start) : translate('Create New Branch')) {
  const repos = roots.map(r => ctx.repos.get(r)).filter((r): r is Repository => !!r);
  const res = await showDialog<{ name: string; checkout: boolean; overwrite: boolean }>(
    'ops.newBranch',
    {
      title,
      okLabel: translate('Create'),
      initial: '',
      mode: 'create',
      checkout: true,
      showCheckout: true,
      showOverwrite: true,
      locals: [...new Set(repos.flatMap(r => r.refs.filter(x => x.type === 'local').map(x => x.name)))],
      remotes: [...new Set(repos.flatMap(r => r.refs.filter(x => x.type === 'remote').map(x => x.name)))],
    },
    {
      title,
      validate: (v: { name: string; overwrite: boolean }) => {
        for (const r of repos) {
          const err = validateNewBranch(r, v.name, v.overwrite);
          if (err) return repos.length > 1 ? translate('{0} in {1}', err, r.name) : err;
        }
        return true;
      },
    },
  );
  if (!res) return;
  await createBranchInRoots(ctx, roots, res, start);
}

/**
 * Creates (and checks out) the new branch in every repository like IntelliJ: every root is prechecked before the
 * first one changes, then the result lists each root and the successful ones can be undone together.
 */
export async function createBranchInRoots(ctx: Ctx, roots: string[], res: { name: string; checkout: boolean; overwrite: boolean }, start?: string) {
  const runs: RootRun[] = [];
  for (const root of roots) {
    const repo = ctx.repos.get(root);
    if (!repo) {
      runs.push({ root, status: 'skipped', detail: translate('The repository is not available any more'), action: 'ideagittool.createBranch' });
      continue;
    }
    const err = repo.detectOperation() !== 'none' ? translate('An operation is in progress') : repo.status.conflicts.length ? translate('Unresolved conflicts') : validateNewBranch(repo, res.name, res.overwrite);
    if (err) {
      runs.push({ repo, root, status: 'skipped', detail: err, action: 'ideagittool.createBranch' });
      continue;
    }
    const existing = repo.refs.find(r => r.type === 'local' && r.name === res.name);
    runs.push({
      repo, root, status: 'skipped', action: 'ideagittool.createBranch',
      undo: { branch: repo.info.branch, hash: repo.info.headHash ?? '', created: res.name, previous: res.overwrite ? existing?.hash : undefined },
    });
  }
  const ready = runs.filter(r => r.undo);
  const from = start ?? 'HEAD';
  for (const run of ready) {
    const repo = run.repo!;
    if (res.checkout) {
      const outcome = await withSmartOperation(repo, 'checkout', force => repo.batch(() => checkout(repo, from, { newBranch: res.name, overwrite: res.overwrite, force })), {
        destination: start ?? res.name,
      });
      if (outcome && outcome.kind === 'success') {
        run.status = 'done';
        run.undo!.after = repo.info.headHash;
        run.undo!.createdHash = await revParse(repo, `refs/heads/${res.name}`);
      } else {
        run.status = 'failed';
        run.detail = outcome?.kind === 'conflicts' ? translate('Conflicts') : outcome?.kind === 'localChanges' ? translate('Local changes would be overwritten') : translate('Cancelled');
        if (outcome && outcome.kind !== 'conflicts') await reportOutcome(repo, outcome, { operation: 'checkout', failedTitle: translate('Could not create new branch {0}', res.name) });
      }
    } else {
      const r = await repo.exec(['branch', ...(res.overwrite ? ['-f'] : []), res.name, from], { allowFailure: true });
      if (r.exitCode === 0) {
        run.status = 'done';
        run.undo!.after = repo.info.headHash;
        run.undo!.createdHash = await revParse(repo, `refs/heads/${res.name}`);
      } else {
        run.status = 'failed';
        run.detail = r.stderr.trim() || translate('git branch failed');
      }
    }
    await repo.refresh();
  }
  await reportAndOfferUndo(runs, 'ideagittool.createBranch', { name: res.name } as Ref, true);
}
/** Options of the branch commands when a synchronous run reports for every repository. */
export interface RunOpts {
  /** The caller reports the result; skip the per-repository success notification. */
  quiet?: boolean;
}

export async function checkoutRef(ctx: Ctx, arg: BranchArg, opts: RunOpts = {}) {
  await checkoutRefIn(await repoFor(ctx, arg), arg, opts);
}

/** checkoutRef for a resolved repository (synchronous runs already hold the repository). */
export async function checkoutRefIn(repo: Repository, arg: BranchArg, runOpts: RunOpts = {}) {
  const ref = findRef(repo, arg);
  let target = arg.name;
  let opts: { newBranch?: string; track?: boolean } = {};
  let label = arg.name;
  if (ref?.type === 'remote') {
    // Checkout of a remote branch creates (or reuses) a tracking local branch with the same name.
    const localName = arg.name.slice((ref.remote?.length ?? 0) + 1);
    const local = repo.refs.find(r => r.type === 'local' && r.name === localName);
    if (!local) {
      opts = { newBranch: localName, track: true };
      label = localName;
    } else if (local.hash !== ref.hash && !(await isAncestor(repo, local.hash, ref.hash))) {
      const rebaseLabel = translate('Rebase');
      const a = await vscode.window.showWarningMessage(
        translate("Local branch '{0}' has commits that do not exist in '{1}'. Rebase '{0}' onto '{1}', or drop local commits?", localName, arg.name),
        { modal: true },
        rebaseLabel,
        translate('Drop Local Commits'),
      );
      if (!a) return;
      if (a === rebaseLabel) {
        await checkoutRefIn(repo, { root: repo.root, name: localName, type: 'local' });
        await rebase(repo, [arg.name], localName, arg.name);
        return;
      }
      opts = { newBranch: localName, track: true };
      label = localName;
      const outcome = await withSmartOperation(repo, 'checkout', force => repo.batch(() => checkout(repo, target, { newBranch: localName, overwrite: true, force })), { destination: arg.name });
      if (outcome) await reportCheckout(repo, outcome, localName, undefined, runOpts);
      return;
    } else {
      target = localName;
      label = localName;
      // Fast-forward the local branch to the remote one, like "Checkout" in IntelliJ when the local branch is behind.
      if (local.hash !== ref.hash) await repo.exec(['branch', '-f', localName, arg.name], { allowFailure: true });
    }
  }
  let ignoreOtherWorktrees = false;
  if (!opts.newBranch) {
    const conflict = await checkWorktreeConflict(repo, target);
    if (conflict === 'cancel' || conflict === 'opened') return;
    ignoreOtherWorktrees = conflict === 'proceed';
  }
  await putLocalHistoryLabel(repo, translate('Before Checkout'));
  const outcome = await withSmartOperation(repo, 'checkout', force => repo.batch(() => checkout(repo, target, { ...opts, force, ignoreOtherWorktrees })), { destination: arg.name });
  if (!outcome) return;
  await reportCheckout(repo, outcome, label, ref?.type === 'remote' && opts.newBranch ? arg.name : undefined, runOpts);
}

/** `ideagittool.checkoutRevision` for a resolved repository: a detached HEAD at the revision. */
export async function checkoutRevisionIn(repo: Repository, hash: string, opts: RunOpts = {}) {
  await putLocalHistoryLabel(repo, translate('Before Checkout'));
  const outcome = await withSmartOperation(repo, 'checkout', force => repo.batch(() => checkout(repo, hash, { force })), { destination: hash.slice(0, 8) });
  if (!outcome) return;
  if (outcome.kind === 'success') {
    if (!opts.quiet) void vscode.window.showInformationMessage(translate('Checked out {0}', hash.slice(0, 8)));
  } else await reportOutcome(repo, outcome, { operation: 'checkout', failedTitle: translate('Could not checkout {0}', hash.slice(0, 8)) });
}

async function reportCheckout(repo: Repository, outcome: Awaited<ReturnType<typeof checkout>>, name: string, from?: string, opts: RunOpts = {}) {
  if (outcome.kind === 'success') {
    if (!opts.quiet) void vscode.window.showInformationMessage(from ? translate('Checked out new branch {0} from {1}', name, from) : translate('Checked out {0}', name));
  } else await reportOutcome(repo, outcome, { operation: 'checkout', failedTitle: translate('Could not checkout {0}', name) });
}

export async function newBranchFrom(ctx: Ctx, arg: BranchArg) {
  await newBranchCommand(ctx, { root: arg.root, startPoint: arg.name, title: translate('Create Branch from {0}', arg.name) });
}

export async function checkoutAndRebase(ctx: Ctx, arg: BranchArg, opts: RunOpts = {}) {
  await checkoutAndRebaseIn(await repoFor(ctx, arg), arg, opts);
}

export async function checkoutAndRebaseIn(repo: Repository, arg: BranchArg, opts: RunOpts = {}) {
  const cur = repo.info.branch;
  if (!cur) throw new Error(translate('Rebase is not possible in the detached HEAD state'));
  let branch = arg.name;
  const ref = findRef(repo, arg);
  if (ref?.type === 'remote') {
    // Creates a local branch for the remote one first.
    branch = arg.name.slice((ref.remote?.length ?? 0) + 1);
    if (!repo.refs.some(r => r.type === 'local' && r.name === branch)) await repo.exec(['branch', '--track', branch, arg.name]);
  }
  const ok = await rebase(repo, [cur, branch], branch, cur);
  if (ok && !opts.quiet) void vscode.window.showInformationMessage(translate('Checked out {0} and rebased it on {1}', branch, cur));
}

export async function checkoutAndUpdate(ctx: Ctx, arg: BranchArg, opts: RunOpts = {}) {
  await checkoutAndUpdateIn(ctx, await repoFor(ctx, arg), arg, opts);
}

export async function checkoutAndUpdateIn(ctx: Ctx, repo: Repository, arg: BranchArg, opts: RunOpts = {}) {
  await checkoutRefIn(repo, { ...arg, type: 'local' }, opts);
  if (repo.info.branch === arg.name) await updateProjectCommand(ctx, { root: repo.root, method: settings().get('updateMethod') === 'rebase' ? 'rebase' : 'merge' });
}

export async function compareWithCurrent(ctx: Ctx, arg: BranchArg) {
  const repo = await repoFor(ctx, arg);
  await vscode.commands.executeCommand('ideagittool.compareRefs', { root: repo.root, ref: arg.name, with: repo.info.branch ?? 'HEAD' });
}

export async function showDiffWithWorkingTree(ctx: Ctx, arg: BranchArg) {
  const repo = await repoFor(ctx, arg);
  const changes = await diffChanges(repo, arg.name);
  if (changes.length === 0) {
    void vscode.window.showInformationMessage(translate('There are no changes between {0} and the working tree', arg.name));
    return;
  }
  // Left = ref, right = local file.
  await openMultiDiff(translate('{0} ↔ Working Tree', arg.name), changes, () => arg.name, () => 'WORKTREE');
}

export async function rebaseCurrentOnto(ctx: Ctx, arg: BranchArg) {
  await rebaseCurrentOntoIn(await repoFor(ctx, arg), arg);
}

export async function rebaseCurrentOntoIn(repo: Repository, arg: BranchArg) {
  if (!repo.info.branch) throw new Error(translate('Rebase is not possible in the detached HEAD state'));
  await rebase(repo, [arg.name], repo.info.branch, arg.name);
}

export async function mergeIntoCurrent(ctx: Ctx, arg: BranchArg) {
  await mergeIn(await repoFor(ctx, arg), arg.name);
}

export async function mergeIn(repo: Repository, name: string) {
  // merge() reports conflicts itself; its success notification ("Merged …", Delete) stays per repository.
  await merge(repo, name);
}

export async function pullInto(ctx: Ctx, arg: BranchArg, useRebase: boolean) {
  await pullIntoIn(await repoFor(ctx, arg), arg.name, useRebase);
}

export async function pullIntoIn(repo: Repository, name: string, useRebase: boolean) {
  const remote = remoteOf(repo, name);
  if (!remote) throw new Error(translate('{0} is not a remote branch', name));
  await pull(repo, remote, name.slice(remote.length + 1), useRebase ? ['rebase'] : []);
}

export async function pushBranch(ctx: Ctx, arg: BranchArg) {
  await pushCommand(ctx, { root: arg.root, branch: arg.name });
}

/** Update a branch: the current one with Update Project, others by fetching `remote branch:local` (fast-forward). */
export async function updateBranch(ctx: Ctx, arg: BranchArg) {
  await updateBranchIn(ctx, await repoFor(ctx, arg), arg);
}

export async function updateBranchIn(ctx: Ctx, repo: Repository, arg: BranchArg, opts: RunOpts = {}) {
  if (arg.name === repo.info.branch) return updateProjectCommand(ctx, { root: repo.root, method: settings().get('updateMethod') === 'rebase' ? 'rebase' : 'merge' });
  const ref = findRef(repo, { ...arg, type: 'local' });
  if (!ref?.upstream) throw new Error(translate('Tracked branch is not configured for {0}', arg.name));
  const remote = remoteOf(repo, ref.upstream)!;
  const remoteBranch = ref.upstream.slice(remote.length + 1);
  const r = await withProgress(translate('Updating branches…'), (progress, token) =>
    repo.exec(['fetch', '--progress', remote, `refs/heads/${remoteBranch}:refs/heads/${arg.name}`], { allowFailure: true, token, onStderrLine: progress }),
  );
  await repo.refresh();
  if (r.exitCode === 0) {
    if (!opts.quiet) void vscode.window.showInformationMessage(translate('Updated {0}', arg.name));
  } else if (/non-fast-forward|rejected/.test(r.stderr)) void vscode.window.showWarningMessage(translate('Update failed: {0} has diverged from {1} and cannot be fast-forwarded. Check it out and update it.', arg.name, ref.upstream));
  else showError(r.stderr, translate('Update failed'));
}

export async function renameBranch(ctx: Ctx, arg: BranchArg) {
  const repo = await repoFor(ctx, arg);
  const locals = repo.refs.filter(r => r.type === 'local').map(r => r.name);
  const title = translate('Rename Branch {0}', arg.name);
  const res = await showDialog<{ name: string }>(
    'ops.newBranch',
    { title, okLabel: translate('Rename'), initial: arg.name, mode: 'rename', renaming: arg.name, locals, remotes: repo.refs.filter(r => r.type === 'remote').map(r => r.name) },
    { title, validate: (v: { name: string }) => (v.name === arg.name ? true : (validateNewBranch(repo, v.name, false) ?? true)) },
  );
  if (!res || res.name === arg.name) return;
  await repo.batch(() => repo.exec(['branch', '-m', arg.name, res.name]));
}

export async function deleteBranch(ctx: Ctx, arg: BranchArg) {
  const repo = await repoFor(ctx, arg);
  const ref = findRef(repo, arg);
  if (!ref || (ref.type !== 'local' && ref.type !== 'remote')) throw new Error(translate('Branch {0} not found', arg.name));
  return deleteBranches(ctx, [{ root: repo.root, name: ref.name, type: ref.type, hash: ref.hash }]);
}

export async function trackRemote(ctx: Ctx, arg: BranchArg) {
  const repo = await repoFor(ctx, arg);
  const ref = findRef(repo, { ...arg, type: 'local' });
  const items: (vscode.QuickPickItem & { remote?: string })[] = repo.refs
    .filter(r => r.type === 'remote')
    .map(r => ({ label: r.name, iconPath: ijIcon('general/vcs'), picked: r.name === ref?.upstream, remote: r.name, description: r.name === ref?.upstream ? translate('tracked') : undefined }));
  if (ref?.upstream) items.unshift({ label: translate('Unset Tracked Branch'), description: ref.upstream });
  const pick = await vscode.window.showQuickPick(items, { title: translate("Tracked Branch for '{0}'", arg.name), placeHolder: translate('Select a remote branch to track') });
  if (!pick) return;
  if (!pick.remote) await repo.exec(['branch', '--unset-upstream', arg.name]);
  else await repo.exec(['branch', '-u', pick.remote, arg.name]);
  await repo.refresh();
}

export async function toggleFavorite(ctx: Ctx, arg: BranchArg) {
  const repo = await repoFor(ctx, arg);
  const ref = findRef(repo, arg);
  if (ref) await ctx.repos.toggleFavorite(repo, ref.fullName);
}

// ------------------------------------------------------------------ tag commands

export async function checkoutTag(ctx: Ctx, arg: BranchArg) {
  await vscode.commands.executeCommand('ideagittool.checkoutRevision', { root: arg.root, hash: `refs/tags/${arg.name}` });
}

export async function mergeTag(ctx: Ctx, arg: BranchArg) {
  await mergeIn(await repoFor(ctx, arg), `refs/tags/${arg.name}`);
}

export async function pushTag(ctx: Ctx, arg: BranchArg & { remote?: string }) {
  const repo = await repoFor(ctx, arg);
  let remote = arg.remote;
  if (!remote) {
    if (repo.remotes.length === 0) throw new Error(translate('No remotes defined'));
    remote = repo.remotes.length === 1 ? repo.remotes[0].name : (await vscode.window.showQuickPick(repo.remotes.map(r => r.name), { title: translate('Push Tag {0} to', arg.name) }));
  }
  if (!remote) return;
  const r = await withProgress(translate('Pushing tag {0}…', arg.name), (progress, token) => repo.exec(['push', '--progress', remote!, `refs/tags/${arg.name}`], { allowFailure: true, token }));
  if (r.exitCode === 0) void vscode.window.showInformationMessage(translate('Push successful: Pushed tag {0} to {1}', arg.name, remote));
  else showError(r.stderr, translate('Push failed'));
}

export async function deleteTag(ctx: Ctx, arg: BranchArg) {
  const repo = await repoFor(ctx, arg);
  const ref = findRef(repo, { ...arg, type: 'tag' });
  if (!ref) throw new Error(translate('Tag {0} not found', arg.name));
  const target = (await repo.execText(['rev-parse', `refs/tags/${arg.name}`], { quiet: true })).trim();
  await repo.batch(() => repo.exec(['tag', '-d', arg.name]));
  const remotes = repo.remotes.map(r => r.name);
  const restore = translate('Restore');
  const deleteOnRemote = remotes.length === 1 ? translate('Delete on Remote') : translate('Delete on Remotes');
  const a = await vscode.window.showInformationMessage(translate('Deleted Tag: {0}', arg.name), restore, ...(remotes.length ? [deleteOnRemote] : []));
  if (a === restore) {
    await repo.exec(['update-ref', `refs/tags/${arg.name}`, target]);
    await repo.refresh();
  } else if (a === deleteOnRemote) {
    for (const remote of remotes) {
      const r = await withProgress(translate('Deleting tag {0} on remote…', arg.name), () => repo.exec(['push', remote, '--delete', `refs/tags/${arg.name}`], { allowFailure: true }));
      if (r.exitCode !== 0 && !/remote ref does not exist/.test(r.stderr)) showError(r.stderr, translate('Failed to delete tag {0} on {1}', arg.name, remote));
    }
  }
}

