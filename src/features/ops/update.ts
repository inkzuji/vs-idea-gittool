import { pushChanges, PushChange, showPushChange } from './changes';
import * as vscode from 'vscode';
import { translate } from '../../shared/l10n';
import { Ctx } from '../../context';
import { Repository } from '../../git/repository';
import { showDialog } from '../../host/dialog';
import { withProgress } from '../../host/ui';
import { currentName, fetchPrune, makeSaver, putLocalHistoryLabel, repoFor, reportOutcome, reportRestore, RootArg, settings, withSmartOperation } from './common';
import {
  ChangesSaver,
  ForcePushedInfo,
  OperationOutcome,
  resetToRemoteBranch,
  updateForcePushedBranch,
  updateRepository,
  UpdateMethod,
  UpdateOptions,
  UpdateResult,
  updateSummary,
} from './engine';

export type { ForcePushedInfo };

/** Skip reason of updateRepository when the force-pushed branch is recovered instead of being updated. */
const FORCE_PUSHED_SKIP = 'force-pushed branch';

/** Text of a skip reason of updateRepository ('detached HEAD', 'no tracked branch', …). */
function skipReason(reason: string): string {
  switch (reason) {
    case 'detached HEAD':
      return translate('detached HEAD');
    case 'no tracked branch':
      return translate('no tracked branch');
    case 'branch changed':
      return translate('the current branch changed');
    default:
      return reason;
  }
}

type UpdateDialogResult = { method: UpdateMethod; saveChanges: string; dontShow: boolean; button?: 'reset' };

/** Update method of one repository: the chosen one, or the per-branch git config for "Branch Default". */
async function methodFor(repo: Repository, method: UpdateMethod): Promise<UpdateMethod> {
  if (settings().get<string>('updateMethod') !== 'branchDefault') return method;
  const cfg = (await repo.getConfig(`branch.${repo.info.branch}.rebase`)) ?? (await repo.getConfig('pull.rebase'));
  return cfg === 'true' || cfg === 'merges' || cfg === 'interactive' ? 'rebase' : 'merge';
}

/**
 * Runs Update Project for one repository with the configured "Clean working tree using Stash / Shelve"
 * policy and reports problems with restoring local changes. Used by Update Project and by the push-rejected flow.
 * `opts.expected` limits the update to that branch tracking that upstream: the push-rejected flow must
 * never update another branch than the one it pushed.
 */
export async function updateWithSavedChanges(
  repo: Repository,
  method: UpdateMethod,
  opts: Omit<UpdateOptions, 'prune'> = {},
): Promise<UpdateResult & { saver: ChangesSaver }> {
  const saver = opts.saver ?? makeSaver();
  await putLocalHistoryLabel(repo, translate('Before Update'));
  const res = await repo.batch(() => updateRepository(repo, method, { ...opts, saver, prune: fetchPrune() }));
  return { ...res, saver };
}

/** Force-pushed tracked branches detected by the last Update Project of a repository, per root. */
const forcePushedDetected = new Map<string, ForcePushedInfo>();

/** `ideagittool.updateProject {root?, method?}`: VcsUpdateDialog + GitUpdateProcess. */
export async function updateProjectCommand(ctx: Ctx, arg?: RootArg & { method?: UpdateMethod }) {
  await ctx.repos.ready();
  const repos = arg?.root ? [await repoFor(ctx, arg)] : ctx.repos.repositories;
  if (repos.length === 0) throw new Error(translate('No Git repository found in the workspace.'));
  let method: UpdateMethod = arg?.method ?? (settings().get<string>('updateMethod', 'merge') === 'rebase' ? 'rebase' : 'merge');
  if (!arg?.method && settings().get<boolean>('update.showDialog', true)) {
    const r = await showDialog<UpdateDialogResult>(
      'ops.update',
      { method, saveChanges: settings().get('update.saveChangesPolicy', 'shelve'), repos: repos.map(r => r.name), canReset: repos.length === 1 },
      { title: translate('Update Project') },
    );
    if (!r) return;
    if (r.button === 'reset') return resetToRemoteCommand(ctx, { root: repos[0].root });
    method = r.method;
    await settings().update('updateMethod', r.method, vscode.ConfigurationTarget.Global);
    await settings().update('update.saveChangesPolicy', r.saveChanges, vscode.ConfigurationTarget.Global);
    if (r.dontShow) await settings().update('update.showDialog', false, vscode.ConfigurationTarget.Global);
  }
  for (const repo of repos) {
    if (repo.detectOperation() !== 'none' || repo.status.conflicts.length) {
      void vscode.window.showErrorMessage(
        repo.detectOperation() === 'rebase'
          ? translate("Can't update: You have unfinished rebase process. These conflicts must be resolved before update.")
          : translate("Can't update: Unmerged files detected. These conflicts must be resolved before update."),
      );
      return;
    }
  }
  const results: { repo: Repository; res: UpdateResult & { saver: ChangesSaver } }[] = [];
  await withProgress(
    translate('Updating…'),
    async (progress, token) => {
      for (const repo of repos) {
        const m = await methodFor(repo, method);
        // Like IntelliJ, a force-pushed tracked branch is decided before the repository is merged / rebased.
        const res = await updateWithSavedChanges(repo, m, {
          progress: t => progress(repos.length > 1 ? `${repo.name}: ${t}` : t),
          token,
          onForcePushed: info => askForcePushed(info),
        });
        if (recoverRequested(res)) forcePushedDetected.set(repo.root, res.forcePushed!);
        else forcePushedDetected.delete(repo.root);
        results.push({ repo, res });
        if (res.outcome.kind === 'success' || res.outcome.kind === 'skipped') {
          recordUpdate(repo, res.outcome.kind === 'skipped' ? 'skipped' : 'updated', res.commits, res.before, res.after, res.outcome.kind === 'skipped' ? skipReason(res.outcome.reason) : undefined, { upstreamTip: res.upstreamTip });
        }
      }
    },
    { cancellable: true },
  );
  const recovered = results.filter(r => recoverRequested(r.res));
  const skipped = results.filter(r => r.res.outcome.kind === 'skipped' && !recoverRequested(r.res));
  const failed = results.filter(r => r.res.outcome.kind !== 'success' && r.res.outcome.kind !== 'skipped');
  // Conflicts of the update are resolved first, then the restored local changes are reported (GitUpdateProcess).
  for (const f of failed) {
    recordUpdate(f.repo, 'failed', 0, f.res.before, f.res.after, f.res.outcome.kind === 'error' ? f.res.outcome.error.message : translate('Update stopped with conflicts'));
    await reportOutcome(f.repo, f.res.outcome as OperationOutcome, { operation: 'update', failedTitle: translate('Update failed') });
  }
  for (const { repo, res } of results) {
    if (res.outcome.kind !== 'skipped') await reportRestore(repo, res.saver, 'update', res.restore, res.savedChangesKept ?? false);
  }
  // IntelliJ's "Update Force-Pushed Branch" (reset to the fetched tip and cherry-pick the local commits) runs
  // with the detection of this update, once the other repositories are done.
  for (const { repo, res } of recovered) {
    if (!repo.info.branch) continue;
    void vscode.commands.executeCommand('ideagittool.updateForcePushedBranch', { root: repo.root, forcePushed: res.forcePushed });
  }
  if (failed.length) return;
  if (skipped.length === results.length) {
    const reason = (skipped[0].res.outcome as { reason: string }).reason;
    const name = currentName(skipped[0].repo);
    void vscode.window.showWarningMessage(
      reason === 'detached HEAD'
        ? translate("Can't update: no current branch. You are in 'detached HEAD' state, which means that you're not on any branch. Checkout a branch to make update possible.")
        : translate("Can't update: no tracked branch. No tracked branch configured for branch {0} or the branch doesn't exist. To make your branch track a remote branch call, for example, git branch --set-upstream-to=origin/{0} {0}", name),
    );
    return;
  }
  const commits = results.reduce((s, r) => s + r.res.commits, 0);
  const files = results.reduce((s, r) => s + r.res.files, 0);
  const title = skipped.length ? translate('Project Partially Updated') : translate('Project updated');
  const skippedList = skipped.map(s => translate('{0} was skipped ({1})', s.repo.name, skipReason((s.res.outcome as { reason: string }).reason))).join(', ');
  const skippedText = skipped.length
    ? ' ' + (skipped.length === 1 ? translate('Skipped {0} repository: {1}', skipped.length, skippedList) : translate('Skipped {0} repositories: {1}', skipped.length, skippedList))
    : '';
  const updated = results.filter(r => r.res.outcome.kind === 'success');
  if (updated.length === 0) {
    if (recovered.length < results.length) void vscode.window.showInformationMessage(translate('All files are up-to-date') + skippedText);
    return;
  }
  if (settings().get('update.showInfo', true)) {
    // IntelliJ opens Update Info after the update: one entry per repository with its commits and result.
    if (skippedText) void vscode.window.showInformationMessage(`${title}${skippedText}`);
    void updateInfoCommand(ctx);
    return;
  }
  const first = updated.find(r => r.res.commits > 0);
  if (!first) {
    void vscode.window.showInformationMessage(translate('All files are up-to-date') + skippedText);
    return;
  }
  const a = await vscode.window.showInformationMessage(`${translate('{0}: {1}', title, updateSummary(files, commits))}${skippedText}`, translate('View Commits'));
  if (a) void vscode.commands.executeCommand('ideagittool.compareRefs', { root: first.repo.root, ref: first.res.upstreamTip ?? first.res.after, with: first.res.before });
}

/** updateRepository stopped because the user chose to recover the force-pushed branch. */
function recoverRequested(res: UpdateResult): boolean {
  return !!res.forcePushed && res.outcome.kind === 'skipped' && res.outcome.reason === FORCE_PUSHED_SKIP;
}

/** IntelliJ's "Update Force-Pushed Branch" question (GitForcePushedBranchUpdateDialog). */
async function askForcePushed(info: ForcePushedInfo): Promise<boolean> {
  const action = translate('Update Force-Pushed Branch');
  const a = await vscode.window.showWarningMessage(
    translate(
      '{0} was force-pushed: the tracked branch was rewritten on the remote. Update the current branch by resetting it to {0} and cherry-picking the local commits?',
      info.upstream,
    ),
    action,
  );
  return a === action;
}

/** "Reset to the Remote Branch" (left button of the Update dialog). */
export async function resetToRemoteCommand(ctx: Ctx, arg?: RootArg) {
  const repo = await repoFor(ctx, arg);
  const branch = repo.info.branch;
  if (!branch) {
    void vscode.window.showErrorMessage(translate("Can't update: no current branch. You are in 'detached HEAD' state, which means that you're not on any branch. Checkout a branch to make update possible."));
    return;
  }
  const upstream = repo.currentBranchRef?.upstream;
  if (!upstream) {
    void vscode.window.showErrorMessage(
      translate("Can't update: no tracked branch. No tracked branch configured for branch {0} or the branch doesn't exist. To make your branch track a remote branch call, for example, git branch --set-upstream-to=origin/{0} {0}", branch),
    );
    return;
  }
  const okLabel = translate('OK');
  const ok = await vscode.window.showWarningMessage(
    translate('Reset to the Remote Branch'),
    { modal: true, detail: translate('Do you want to reset local branch {0} to {1}? Local commits will be dropped', branch, upstream) },
    okLabel,
  );
  if (ok !== okLabel) return;
  await putLocalHistoryLabel(repo, translate('Before Update'));
  let res: Awaited<ReturnType<typeof resetToRemoteBranch>> | undefined;
  const outcome = await withSmartOperation(
    repo,
    'checkout',
    async force => {
      res = await withProgress(translate('Updating…'), (progress, token) => repo.batch(() => resetToRemoteBranch(repo, { progress, token, force, prune: fetchPrune() })));
      return res.outcome.kind === 'skipped' ? { kind: 'success', output: '' } : res.outcome;
    },
    { destination: upstream },
  );
  if (!outcome || !res) return;
  if (outcome.kind !== 'success') {
    recordUpdate(repo, 'failed', 0, res.before, res.after, outcome.kind === 'error' ? outcome.error.message : translate('Update stopped with conflicts'));
    await reportOutcome(repo, outcome, { operation: 'update', failedTitle: translate('Update failed') });
    return;
  }
  forcePushedDetected.delete(repo.root);
  const dropped = res.before && res.after ? await countCommits(repo, res.after, res.before) : 0;
  recordUpdate(repo, 'reset', 0, res.before, res.after, upstream, { dropped });
  void vscode.window.showInformationMessage(res.before === res.after ? translate('All files are up-to-date') : translate('Project updated: {0} was reset to {1}', branch, upstream));
}

async function countCommits(repo: Repository, from: string, to: string): Promise<number> {
  const r = await repo.exec(['rev-list', '--count', `${from}..${to}`], { allowFailure: true, quiet: true });
  return r.exitCode === 0 ? +r.stdout.trim() : 0;
}

/** `ideagittool.updateForcePushedBranch {root?, forcePushed?}`: IntelliJ's "Update Force-Pushed Branch". */
export async function updateForcePushedBranchCommand(ctx: Ctx, arg?: RootArg & { forcePushed?: ForcePushedInfo }) {
  await ctx.repos.ready();
  const repos = arg?.root ? [await repoFor(ctx, arg)] : ctx.repos.repositories;
  const method: UpdateMethod = settings().get<string>('updateMethod', 'merge') === 'rebase' ? 'rebase' : 'merge';
  let anyError = false;
  let anyRun = false;
  await withProgress(translate('Performing force-pushed branch update…'), async (progress, token) => {
    for (const repo of repos) {
      if (repo.detectOperation() !== 'none' || repo.status.conflicts.length) {
        void vscode.window.showErrorMessage(translate("Can't update: Unmerged files detected. These conflicts must be resolved before update."));
        anyError = true;
        continue;
      }
      // The detection (the notification, or the last Update Project) knows the upstream position before the
      // force push; run on its own the command only has the fetched tip.
      const forcePushed = arg?.forcePushed ?? forcePushedDetected.get(repo.root);
      const saver = makeSaver();
      await putLocalHistoryLabel(repo, translate('Before Update'));
      const m = await methodFor(repo, method);
      const before = repo.info.headHash;
      const r = await repo.batch(() => updateForcePushedBranch(repo, { progress, token, saver, method: m, prune: fetchPrune(), forcePushed }));
      if (r.result === 'nothing') continue;
      anyRun = true;
      if (r.result === 'regular' && r.update) {
        if (r.update.outcome.kind !== 'success' && r.update.outcome.kind !== 'skipped') {
          anyError = true;
          await reportOutcome(repo, r.update.outcome, { operation: 'update', failedTitle: translate('Update failed') });
        }
        await reportRestore(repo, saver, 'update', r.update.restore, r.update.savedChangesKept ?? false);
        recordUpdate(repo, r.update.outcome.kind === 'success' ? 'updated' : 'failed', r.update.commits, r.update.before, r.update.after, translate('Updated regularly: the local commits include merge commits'), { upstreamTip: r.update.upstreamTip });
      } else if (r.result === 'incomplete') {
        anyError = true;
        void vscode.window.showWarningMessage(translate('Not all local commits were cherry-picked from {0} branch', r.backup ?? ''));
        if (r.cherryPick && r.cherryPick.kind !== 'success') await reportOutcome(repo, r.cherryPick, { operation: 'cherry-pick' });
        recordUpdate(repo, 'incomplete', 0, before, repo.info.headHash, r.backup);
      } else if (r.result === 'error') {
        anyError = true;
        recordUpdate(repo, 'failed', 0, before, repo.info.headHash, r.error?.message);
        await reportOutcome(repo, { kind: 'error', output: '', error: r.error! }, { operation: 'update', failedTitle: translate('Update failed') });
      } else {
        forcePushedDetected.delete(repo.root);
        await reportRestore(repo, saver, 'update', r.restore, r.restore?.kind === 'error');
        recordUpdate(repo, 'recovered', r.localCommits ?? 0, before, repo.info.headHash, forcePushed ? `${forcePushed.oldHash.slice(0, 8)} → ${forcePushed.newHash.slice(0, 8)}` : undefined, { upstreamTip: r.upstreamTip });
      }
    }
  });
  if (!anyError && anyRun) void vscode.window.showInformationMessage(translate('Update of possible force-pushed branch was successful'));
}

// ------------------------------------------------------------------ Update Info

/** Result of the last update of one repository, for "Update Info". */
export interface UpdateRecord {
  root: string;
  name: string;
  result: 'updated' | 'skipped' | 'failed' | 'incomplete' | 'recovered' | 'reset';
  commits: number;
  /** HEAD before and after the update. */
  before?: string;
  after?: string;
  upstreamTip?: string;
  /** Skip reason, error, backup branch, the upstream of a reset… */
  detail?: string;
  /** Commits dropped by a reset to the remote branch. */
  dropped?: number;
  time: number;
}

const updateRecords = new Map<string, UpdateRecord>();

/** Remembers the result of an update of one repository so that "Update Info" can show it. */
export function recordUpdate(
  repo: Repository,
  result: UpdateRecord['result'],
  commits: number,
  before?: string,
  after?: string,
  detail?: string,
  extra: Pick<UpdateRecord, 'dropped' | 'upstreamTip'> = {},
) {
  updateRecords.set(repo.root, { root: repo.root, name: repo.name, result, commits, before, after, detail, ...extra, time: Date.now() });
}

/** The records of the current session. */
export function updateInfoRecords(): UpdateRecord[] {
  return [...updateRecords.values()];
}

/** Forgets the records and the force-push detections (tests). */
export function clearUpdateRecords() {
  updateRecords.clear();
  forcePushedDetected.clear();
}

/** "<result> in N commits" of one record for the Update Info list. */
export function updateRecordText(r: UpdateRecord): string {
  switch (r.result) {
    case 'updated':
      return r.commits > 0 ? translate('Updated: {0}', commitCount(r.commits)) : translate('All files are up-to-date');
    case 'skipped':
      return translate('Skipped ({0})', r.detail ?? '');
    case 'failed':
      return translate('Update failed: {0}', r.detail ?? '');
    case 'incomplete':
      return translate('Not all local commits were cherry-picked. Backup branch: {0}', r.detail ?? '');
    case 'recovered':
      return translate('Force-pushed branch updated: {0} cherry-picked', commitCount(r.commits));
    case 'reset':
      return translate('Reset to {0}: {1} dropped', r.detail ?? '', commitCount(r.dropped ?? 0));
  }
}

function commitCount(n: number): string {
  return n === 1 ? translate('1 commit') : translate('{0} commits', n);
}

/** Rebased local commits and the merge commit itself are not incoming changes. */
export async function incomingCommits(repo: Repository, record: UpdateRecord) {
  const tip = record.upstreamTip ?? record.after;
  if (!record.before || !tip || record.before === tip || !['updated', 'reset', 'recovered'].includes(record.result)) return [];
  const out = await repo.execText(['log', '--topo-order', '--format=%H%x00%an%x00%s', record.before + '..' + tip, '--'], { quiet: true });
  return out.split('\n').filter(Boolean).map(line => {
    const [hash, author, subject] = line.split('\0');
    return { hash, author, subject };
  });
}

export async function updateInfoCommand(ctx?: Ctx) {
  await ctx?.repos.ready();
  const records = updateInfoRecords();
  if (records.length === 0) {
    void vscode.window.showInformationMessage(translate('No updates have been performed in this session yet'));
    return;
  }
  if (ctx && typeof vscode.window.createWebviewPanel === 'function') {
    const roots = records.map(r => ({ ...r, summary: updateRecordText(r) }));
    const repository = (root: string) => {
      const repo = ctx.repos.get(root);
      if (!repo || !records.some(r => r.root === root)) throw new Error(translate('The repository is not available any more'));
      return repo;
    };
    await showDialog('ops.updateInfo', { roots }, {
      title: translate('Update Info'),
      handlers: {
        commits: async ({ root }: { root: string }) => {
          const repo = repository(root);
          const r = records.find(record => record.root === root)!;
          return incomingCommits(repo, r);
        },
        files: ({ root, hashes }: { root: string; hashes: string[] }) => pushChanges(repository(root), hashes),
        showDiff: (change: PushChange) => showPushChange(change),
      },
    });
    return;
  }
  const pick = await vscode.window.showQuickPick(
    records.map(r => {
      const tip = r.upstreamTip ?? r.after;
      return {
        label: r.name,
        description: updateRecordText(r),
        detail: r.before && tip && r.before !== tip ? `${r.before.slice(0, 8)} → ${tip.slice(0, 8)}` : undefined,
        record: r,
      };
    }),
    { title: translate('Update Info'), placeHolder: translate('Updates of this session. Select a repository to see the commits of its update.') },
  );
  if (!pick) return;
  const r = pick.record;
  const tip = r.upstreamTip ?? r.after;
  if (r.before && tip && r.before !== tip) {
    void vscode.commands.executeCommand('ideagittool.compareRefs', { root: r.root, ref: tip, with: r.before });
  }
}
