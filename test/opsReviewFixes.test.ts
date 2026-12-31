import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Repository } from '../src/git/repository';
import { Ctx } from '../src/context';
import { autoFetch, registerAutoFetch } from '../src/features/ops/autoFetch';
import { reportOutcome } from '../src/features/ops/common';
import { interactiveRebase, rebaseMergePlan, rebasePlanProblem, resetToRemoteBranch, squashCommits, updateForcePushedBranch, updateRepository, dropCommits, rewordCommit } from '../src/features/ops/engine';
import { addRemoteAndFetch, doPush, matchesCurrentUpstream, pull } from '../src/features/ops/remote';
import { addCommitsToRemoteBranch } from '../src/features/log/inMemory';
import { pushChanges } from '../src/features/ops/changes';
import { incomingCommits, clearUpdateRecords, updateForcePushedBranchCommand, updateInfoCommand, updateInfoRecords, updateProjectCommand, updateRecordText } from '../src/features/ops/update';

// ------------------------------------------------------------------ vscode stand-ins (the stub has no progress / messages / quick pick)

const config: Record<string, unknown> = {};
const messages: { kind: string; text: string; actions?: string[] }[] = [];
const commands: { id: string; args?: unknown }[] = [];
let quickPickAnswer: unknown = undefined;
let warningAnswer: string | undefined = undefined;
const timers: { every: number; fn: () => void }[] = [];

function installVscode() {
  const w = vscode.window as unknown as Record<string, unknown>;
  w.withProgress = async (_o: unknown, fn: (p: { report: (x: unknown) => void }, t: unknown) => Promise<unknown>) => fn({ report: () => undefined }, { onCancellationRequested: () => ({ dispose() {} }) });
  w.showInformationMessage = async (text: string, ...actions: string[]) => {
    messages.push({ kind: 'info', text, actions });
    return undefined;
  };
  w.showWarningMessage = async (text: string, ...actions: string[]) => {
    messages.push({ kind: 'warn', text, actions });
    return warningAnswer && actions.includes(warningAnswer) ? warningAnswer : undefined;
  };
  w.showErrorMessage = async (text: string, ...actions: string[]) => {
    messages.push({ kind: 'error', text, actions });
    return undefined;
  };
  w.showQuickPick = async (items: unknown) => {
    messages.push({ kind: 'pick', text: 'quickPick' });
    return typeof quickPickAnswer === 'function' ? quickPickAnswer(items) : quickPickAnswer;
  };
  const ws = vscode.workspace as unknown as { getConfiguration: unknown; onDidChangeConfiguration: unknown };
  ws.getConfiguration = () => ({ get: (k: string, d: unknown) => (k in config ? config[k] : d) });
  ws.onDidChangeConfiguration = () => ({ dispose() {} });
  (vscode.commands as unknown as { executeCommand: unknown }).executeCommand = async (id: string, ...args: unknown[]) => {
    commands.push({ id, args: args[0] });
    return undefined;
  };
}
installVscode();

function fakeCtx(repo: Repository): Ctx {
  const subscriptions: { dispose(): void }[] = [];
  return {
    extension: { subscriptions },
    repos: { ready: async () => undefined, repositories: [repo], get: () => repo, pick: async () => repo },
    command: () => undefined,
  } as unknown as Ctx;
}

// ------------------------------------------------------------------ git helpers

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const sh = (cwd: string, cmd: string) => execSync(cmd, { cwd, env, stdio: 'pipe' }).toString();
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ideagittool-ops-review-'));
const subjects = (dir: string) => sh(dir, 'git log --format=%s').trim().split('\n');

async function open(dir: string) {
  const gitDir = sh(dir, 'git rev-parse --absolute-git-dir').trim();
  const common = path.resolve(dir, sh(dir, 'git rev-parse --git-common-dir').trim());
  const repo = new Repository(dir, gitDir, common);
  await repo.refresh();
  return repo;
}

/** A bare remote, clone `a` (tracking origin/master) and clone `b` to make remote changes. */
function remoteSetup() {
  const bare = tmp();
  sh(bare, 'git init -q --bare -b master');
  const a = tmp();
  sh(a, 'git init -q -b master && git config user.name t && git config user.email t@t && git config commit.gpgsign false');
  sh(a, `echo base > base.txt && git add -A && git commit -qm base && git remote add origin ${bare} && git push -q -u origin master`);
  const b = tmp();
  sh(b, `git clone -q ${bare} . && git config user.name t && git config user.email t@t && git config commit.gpgsign false`);
  return { bare, a, b };
}

function resetMessages() {
  messages.length = 0;
  commands.length = 0;
  quickPickAnswer = undefined;
  warningAnswer = undefined;
  for (const k of Object.keys(config)) delete config[k];
  clearUpdateRecords();
}

// ------------------------------------------------------------------ auto fetch

test('auto fetch: off by default, on when enabled, refreshes repositories with remotes only', async () => {
  resetMessages();
  const { a, b } = remoteSetup();
  const local = tmp();
  sh(local, 'git init -q -b master && git config user.name t && git config user.email t@t && echo x > x.txt && git add -A && git commit -qm x');
  const repoA = await open(a);
  const repoL = await open(local);
  const ctx = fakeCtx(repoA);
  (ctx.repos as unknown as { repositories: Repository[] }).repositories = [repoA, repoL];
  let refreshed = 0;
  const origRefreshA = repoA.refresh.bind(repoA);
  repoA.refresh = async () => {
    refreshed++;
    await origRefreshA();
  };
  const origRefreshL = repoL.refresh.bind(repoL);
  let refreshedL = 0;
  repoL.refresh = async () => {
    refreshedL++;
    await origRefreshL();
  };
  // A new commit on the remote: the background fetch must bring it to origin/master without touching the working tree.
  sh(b, 'echo remote > remote.txt && git add -A && git commit -qm remote && git push -q');
  const headBefore = sh(a, 'git rev-parse HEAD').trim();
  const r = await autoFetch(ctx);
  assert.deepEqual(r.fetched, [a]);
  assert.deepEqual(r.failed, []);
  assert.equal(sh(a, 'git rev-parse origin/master').trim(), sh(b, 'git rev-parse HEAD').trim(), 'the remote branch is fetched');
  assert.equal(sh(a, 'git rev-parse HEAD').trim(), headBefore, 'HEAD is not moved');
  assert.equal(sh(a, 'git status --porcelain').trim(), '', 'the working tree is untouched');
  assert.equal(refreshed, 1);
  assert.equal(refreshedL, 0, 'repositories without remotes are skipped');

  // registerAutoFetch reads the settings; disabled means no timer.
  const realSetInterval = globalThis.setInterval;
  let scheduled = 0;
  globalThis.setInterval = ((fn: () => void, ms: number) => {
    scheduled++;
    timers.push({ every: ms, fn });
    return { unref() {} } as unknown as NodeJS.Timeout;
  }) as typeof setInterval;
  try {
    registerAutoFetch(ctx);
    assert.equal(scheduled, 0, 'off by default');
    config['fetch.autoFetch'] = true;
    config['fetch.intervalMinutes'] = 5;
    ctx.extension.subscriptions.forEach(d => d.dispose());
    registerAutoFetch(ctx);
    assert.equal(scheduled, 1);
    assert.equal(timers[0].every, 5 * 60_000);
  } finally {
    globalThis.setInterval = realSetInterval;
  }
});

// ------------------------------------------------------------------ F2: push rejected must not update another branch

test('matchesCurrentUpstream: only the current branch pushed to its own upstream', async () => {
  const { a, b } = remoteSetup();
  sh(a, 'git checkout -qb feature && echo f > f.txt && git add -A && git commit -qm f && git push -q -u origin feature && git checkout -q master');
  const repo = await open(a);
  assert.equal(await matchesCurrentUpstream(repo, { remote: 'origin', source: 'master', target: 'master' }), true);
  assert.equal(await matchesCurrentUpstream(repo, { remote: 'origin', source: 'feature', target: 'feature' }), false, 'not the current branch');
  assert.equal(await matchesCurrentUpstream(repo, { remote: 'origin', source: 'master', target: 'feature' }), false, 'not its upstream');
  assert.equal(await matchesCurrentUpstream(repo, { remote: 'origin', source: 'master', target: 'master', upTo: true }), false, 'push up to a commit');
  sh(a, 'git checkout -q feature');
  await repo.refresh();
  assert.equal(await matchesCurrentUpstream(repo, { remote: 'origin', source: 'feature', target: 'feature' }), true);
});

test('push rejected: pushing another branch than the current one does not update the current branch', async () => {
  resetMessages();
  const { a, b } = remoteSetup();
  sh(a, 'git checkout -qb feature && echo f > f.txt && git add -A && git commit -qm f && git push -q -u origin feature && git checkout -q master');
  // feature and master both get remote commits; the current branch (master) is behind, feature is behind too.
  sh(b, 'git fetch -q && git checkout -q -b feature origin/feature && echo fr > fr.txt && git add -A && git commit -qm "remote feature" && git push -q origin feature && git checkout -q master && echo mr > mr.txt && git add -A && git commit -qm "remote master" && git push -q origin master');
  sh(a, 'git checkout -q feature && echo local > local.txt && git add -A && git commit -qm "local on feature" && git checkout -q master');
  const repo = await open(a);
  const headBefore = sh(a, 'git rev-parse HEAD').trim();
  config['push.autoUpdateOnRejected'] = 'merge'; // even with a remembered update method
  const ctx = fakeCtx(repo);
  const ok = await doPush(ctx, repo, { remote: 'origin', source: 'feature', target: 'feature', expectedTip: sh(a, 'git rev-parse origin/feature').trim() }, false);
  assert.equal(ok, false);
  assert.equal(sh(a, 'git rev-parse --abbrev-ref HEAD').trim(), 'master', 'still on master');
  assert.equal(sh(a, 'git rev-parse HEAD').trim(), headBefore, 'master was not merged / rebased');
  assert.deepEqual(sh(a, 'git log --format=%s master').trim().split('\n'), ['base'], 'master history unchanged');
  assert.equal(sh(a, 'git status --porcelain').trim(), '', 'no rebase or merge left anything behind');
  assert.ok(messages.some(m => m.kind === 'error' && /Push rejected: Push to origin\/feature was rejected/.test(m.text)), JSON.stringify(messages));
  assert.ok(!commands.some(c => c.id === 'ideagittool.compareRefs'), 'no update ran');
});

test('push rejected: the current branch pushed to its own upstream is updated and pushed again', async () => {
  resetMessages();
  const { a, b } = remoteSetup();
  sh(b, 'echo remote > remote.txt && git add -A && git commit -qm remote && git push -q');
  sh(a, 'echo local > local.txt && git add -A && git commit -qm local');
  const repo = await open(a);
  config['push.autoUpdateOnRejected'] = 'rebase';
  const ctx = fakeCtx(repo);
  const before = repo.info.headHash;
  const upstreamTip = sh(b, 'git rev-parse HEAD').trim();
  const ok = await doPush(ctx, repo, { remote: 'origin', source: 'master', target: 'master', expectedTip: sh(a, 'git rev-parse origin/master').trim() }, false);
  assert.equal(ok, true, JSON.stringify(messages));
  assert.deepEqual(subjects(a), ['local', 'remote', 'base']);
  assert.equal(sh(a, 'git rev-parse origin/master').trim(), sh(a, 'git rev-parse HEAD').trim(), 'the retry pushed master');
  const [record] = updateInfoRecords();
  assert.equal(record?.result, 'updated');
  assert.equal(record.before, before);
  assert.equal(record.upstreamTip, upstreamTip);
  assert.equal(record.after, sh(a, 'git rev-parse HEAD').trim());
  assert.equal(record.commits, 1);
  assert.deepEqual((await incomingCommits(repo, record)).map(c => c.subject), ['remote']);
  repo.dispose();
});

test('Update Info replaces the previous Pull when the second Pull introduces no commits', async t => {
  resetMessages();
  const { a, b } = remoteSetup();
  const repo = await open(a);
  t.after(() => repo.dispose());
  config['update.showInfo'] = false;
  sh(b, 'echo remote > remote.txt && git add -A && git commit -qm incoming && git push -q');
  await pull(repo, 'origin', 'master', []);
  const [first] = updateInfoRecords();
  assert.deepEqual((await incomingCommits(repo, first)).map(c => c.subject), ['incoming']);
  await pull(repo, 'origin', 'master', []);
  const [second] = updateInfoRecords();
  assert.equal(second.result, 'updated');
  assert.equal(second.commits, 0);
  assert.equal(second.before, first.after);
  assert.equal(second.upstreamTip, first.after);
  assert.equal(second.after, first.after);
  assert.deepEqual(await incomingCommits(repo, second), []);
});

test('push rejected: "push up to here" is never auto-updated', async () => {
  resetMessages();
  const { a, b } = remoteSetup();
  sh(b, 'echo remote > remote.txt && git add -A && git commit -qm remote && git push -q');
  sh(a, 'echo local > local.txt && git add -A && git commit -qm local');
  const repo = await open(a);
  config['push.autoUpdateOnRejected'] = 'merge';
  const ctx = fakeCtx(repo);
  const headBefore = sh(a, 'git rev-parse HEAD').trim();
  const ok = await doPush(ctx, repo, { remote: 'origin', source: sh(a, 'git rev-parse HEAD').trim(), target: 'master', upTo: true }, false);
  assert.equal(ok, false);
  assert.equal(sh(a, 'git rev-parse HEAD').trim(), headBefore, 'HEAD unchanged');
  assert.deepEqual(subjects(a), ['local', 'base']);
});

// ------------------------------------------------------------------ F3: force-pushed upstream recovery

test('force-pushed upstream: detection and recovery in the same clone only replay the commits after the old upstream', async () => {
  resetMessages();
  const { a, b } = remoteSetup();
  // a: base, one (pulled). Then the remote force-pushes "one" back to base (withdrawn), a adds "mine".
  sh(b, 'echo one > one.txt && git add -A && git commit -qm one && git push -q');
  sh(a, 'git pull -q --no-rebase');
  sh(b, 'git reset -q --hard HEAD~1 && git push -q --force');
  sh(a, 'echo mine > mine.txt && git add -A && git commit -qm mine');
  assert.deepEqual(subjects(a), ['mine', 'one', 'base']);
  const repo = await open(a);
  // Detection in the same clone (the Update Project path).
  const detected: unknown[] = [];
  const up = await updateRepository(repo, 'merge', { onForcePushed: async info => {
    detected.push(info);
    return false; // regular update: nothing to merge since the remote went back
  } });
  assert.equal(up.outcome.kind, 'success');
  assert.ok(up.forcePushed, 'force push detected');
  const one = sh(a, 'git rev-parse HEAD~1').trim();
  assert.equal(up.forcePushed!.oldHash, one, 'the old upstream position is recorded');
  assert.equal(up.forcePushed!.newHash, sh(a, 'git rev-parse origin/master').trim());
  assert.equal(up.forcePushed!.branch, 'master');
  assert.deepEqual(subjects(a), ['mine', 'one', 'base'], 'nothing was updated');
  const r = await updateForcePushedBranch(repo, { forcePushed: up.forcePushed });
  assert.equal(r.result, 'success', JSON.stringify(r));
  assert.deepEqual(subjects(a), ['mine', 'base'], 'only "mine" is replayed; "one" was withdrawn by the remote');
  assert.equal(fs.existsSync(path.join(a, 'one.txt')), false, 'the withdrawn commit is not applied again');
  assert.equal(sh(a, 'git rev-parse HEAD~1').trim(), sh(a, 'git rev-parse origin/master').trim(), 'on top of the fetched tip');
  assert.equal(r.localCommits, 1);
});

test('force-pushed upstream: the notification path passes the detection and stops when the branch changed', async () => {
  resetMessages();
  const { a, b } = remoteSetup();
  sh(b, 'echo one > one.txt && git add -A && git commit -qm one && git push -q');
  sh(a, 'git pull -q --no-rebase');
  sh(b, 'git reset -q --hard HEAD~1 && git push -q --force');
  sh(a, 'echo mine > mine.txt && git add -A && git commit -qm mine');
  const repo = await open(a);
  const up = await updateRepository(repo, 'merge');
  assert.ok(up.forcePushed);
  // The user switched to another branch (tracking the same upstream) before answering the notification.
  sh(a, 'git checkout -qb other && git branch --set-upstream-to=origin/master other');
  await repo.refresh();
  const r = await updateForcePushedBranch(repo, { forcePushed: up.forcePushed });
  assert.equal(r.result, 'error');
  assert.match(r.error!.message, /changed since/);
  assert.equal(sh(a, 'git rev-parse --abbrev-ref HEAD').trim(), 'other', 'nothing was done');
  assert.deepEqual(subjects(a), ['mine', 'one', 'base']);
});

test('Update Project decides the recovery before updating and runs it with the detection', async () => {
  resetMessages();
  const { a, b } = remoteSetup();
  sh(b, 'echo one > one.txt && git add -A && git commit -qm one && git push -q');
  sh(a, 'git pull -q --no-rebase');
  sh(b, 'echo one-amended > one.txt && git commit -qa --amend -m "one (amended)" && git push -q --force');
  sh(a, 'echo mine > mine.txt && git add -A && git commit -qm mine');
  const repo = await open(a);
  config['update.showDialog'] = false;
  config['update.showInfo'] = false;
  config['update.saveChangesPolicy'] = 'stash';
  warningAnswer = 'Update Force-Pushed Branch';
  const ctx = fakeCtx(repo);
  await updateProjectCommand(ctx, {});
  const recover = commands.find(c => c.id === 'ideagittool.updateForcePushedBranch');
  assert.ok(recover, 'the recovery is requested: ' + JSON.stringify(commands));
  assert.equal((recover.args as { forcePushed: { branch: string; oldHash: string } }).forcePushed.branch, 'master');
  // Run the requested recovery with its argument: the rewritten "one (amended)" is kept, "mine" replayed, no merge commit.
  await updateForcePushedBranchCommand(ctx, recover.args as { root: string; forcePushed: never });
  assert.ok(!sh(a, 'git log --merges --format=%s master').trim(), 'no merge commit: ' + sh(a, 'git log --format=%s'));
  assert.deepEqual(subjects(a), ['mine', 'one (amended)', 'base']);
  assert.ok(messages.some(m => m.kind === 'info' && /force-pushed branch was successful/.test(m.text)), JSON.stringify(messages));
});

test('Update Project with a regular update after a force push keeps the merge (user declined the recovery)', async () => {
  resetMessages();
  const { a, b } = remoteSetup();
  sh(b, 'echo one > one.txt && git add -A && git commit -qm one && git push -q');
  sh(a, 'git pull -q --no-rebase');
  // Same content, new message: the regular merge of the rewritten commit is clean.
  sh(b, 'git commit -q --amend -m "one (renamed)" && git push -q --force');
  sh(a, 'echo mine > mine.txt && git add -A && git commit -qm mine');
  const repo = await open(a);
  config['update.showDialog'] = false;
  config['update.showInfo'] = false;
  warningAnswer = undefined;
  const ctx = fakeCtx(repo);
  await updateProjectCommand(ctx, {});
  assert.ok(sh(a, 'git log --merges --format=%s master').trim(), 'regular merge update: ' + sh(a, 'git log --format=%s --all').trim().split('\n').join(' | ') + ' ' + JSON.stringify(messages));
  assert.ok(!commands.some(c => c.id === 'ideagittool.updateForcePushedBranch'), 'no recovery requested');
});

// ------------------------------------------------------------------ F4: interactive rebase with merge commits

function mergeRepo() {
  const dir = tmp();
  sh(dir, 'git init -q -b master && git config user.name t && git config user.email t@t && git config commit.gpgsign false');
  for (const c of ['a', 'b', 'c', 'd']) sh(dir, `echo ${c} > ${c}.txt && git add -A && git commit -qm "commit ${c}"`);
  sh(dir, 'git checkout -qb side && echo s > s.txt && git add -A && git commit -qm "commit s" && git checkout -q master');
  sh(dir, 'echo e > e.txt && git add -A && git commit -qm "commit e" && git merge -q --no-ff side -m "merge side"');
  return dir;
}
const hashOf = (dir: string, subject: string, rev = 'HEAD') => sh(dir, `git log -n 1 --format=%H --grep="^${subject}$" ${rev}`).trim();

test('rebase plan: reordering and non-adjacent squash are refused with merge commits in the history', async () => {
  const dir = mergeRepo();
  const repo = await open(dir);
  const { commits, todoOrder } = await rebaseMergePlan(repo, hashOf(dir, 'commit a'));
  assert.equal(todoOrder, true, "git's todo order is read");
  assert.deepEqual(commits.map(c => c.subject), ['commit b', 'commit c', 'commit d', 'commit s', 'commit e'], "git replays the side branch before 'commit e'");
  const plan = commits.map(c => ({ hash: c.hash, action: 'pick' as const }));
  assert.equal(rebasePlanProblem(plan, plan, true), undefined);
  // Reword / drop keep the order.
  assert.equal(rebasePlanProblem(plan.map((e, i) => (i === 1 ? { ...e, action: 'drop' as const } : e)), plan, true), undefined);
  assert.equal(rebasePlanProblem(plan.map((e, i) => (i === 2 ? { ...e, action: 'reword' as const, message: 'x' } : e)), plan, true), undefined);
  // Squash / fixup of a commit next to the one before it is fine, also when commits in between are dropped.
  assert.equal(rebasePlanProblem(plan.map((e, i) => (i === 1 ? { ...e, action: 'fixup' as const } : e)), plan, true), undefined);
  assert.equal(rebasePlanProblem(plan.map((e, i) => (i === 1 ? { ...e, action: 'drop' as const } : i === 2 ? { ...e, action: 'fixup' as const } : e)), plan, true), undefined);
  // But not as the first kept commit.
  assert.match(rebasePlanProblem(plan.map((e, i) => (i === 0 ? { ...e, action: 'fixup' as const } : e)), plan, true)!, /first commit/);
  // Reordered plan (the dialog moved c next to b): refused.
  const reordered = [plan[0], plan[2], plan[1], ...plan.slice(3)];
  assert.match(rebasePlanProblem(reordered, plan, true)!, /Cannot reorder commits/);
  assert.equal(rebasePlanProblem(reordered, plan, false), undefined, 'without merges reordering is supported');
  // The order of git's todo is unknown: squash / fixup are refused (a fixup folds into the commit before it in git's order).
  assert.match(rebasePlanProblem(plan.map((e, i) => (i === 1 ? { ...e, action: 'fixup' as const } : e)), plan, true, false)!, /could not be read/);
  assert.equal(rebasePlanProblem(plan.map((e, i) => (i === 1 ? { ...e, action: 'reword' as const, message: 'x' } : e)), plan, true, false), undefined, 'reword is still possible');
});

test('rebase todo order: unknown with local changes (git refuses to rebase), nothing is left behind', async () => {
  const dir = mergeRepo();
  const repo = await open(dir);
  sh(dir, 'echo dirty >> e.txt');
  const { todoOrder, commits } = await rebaseMergePlan(repo, hashOf(dir, 'commit a'));
  assert.equal(todoOrder, false);
  assert.equal(commits.length, 5, 'falls back to the log order');
  assert.equal(repo.detectOperation(), 'none');
  assert.equal(sh(dir, 'git rev-parse --abbrev-ref HEAD').trim(), 'master');
});

test('interactive rebase with merge commits: a reordered plan is rejected by the host instead of ignored', async () => {
  const dir = mergeRepo();
  const repo = await open(dir);
  const base = hashOf(dir, 'commit a');
  const plan = await rebaseMergePlan(repo, base);
  const before = sh(dir, 'git rev-parse HEAD').trim();
  // "Squash c into b" as the dialog would plan it when moving is allowed: b, c(fixup), d, s, e.
  const moved = [plan.commits[0], { ...plan.commits[2], action: 'fixup' as const }, plan.commits[1], ...plan.commits.slice(3)];
  await assert.rejects(interactiveRebase(repo, base, moved, { rebaseMerges: true }), /Cannot reorder commits/);
  assert.equal(sh(dir, 'git rev-parse HEAD').trim(), before, 'nothing happened');
  assert.equal(repo.detectOperation(), 'none');
});

test('interactive rebase with merge commits: adjacent squash folds into the right commit and keeps the merge', async () => {
  const dir = mergeRepo();
  const repo = await open(dir);
  const base = hashOf(dir, 'commit a');
  const plan = await rebaseMergePlan(repo, base);
  assert.deepEqual(plan.commits.map(c => c.subject), ['commit b', 'commit c', 'commit d', 'commit s', 'commit e']);
  // fixup d into c (adjacent in git's order): d.txt ends up in "commit c".
  const r = await interactiveRebase(repo, base, plan.commits.map((e, i) => ({ hash: e.hash, subject: e.subject, action: i === 2 ? ('fixup' as const) : ('pick' as const) })), { rebaseMerges: true });
  assert.equal(r.kind, 'success', r.output);
  // s comes after d in git's order although it is on the side branch: fixup s folds into d, not e.
  const dir2 = mergeRepo();
  const repo2 = await open(dir2);
  const plan2 = await rebaseMergePlan(repo2, hashOf(dir2, 'commit a'));
  const base2 = hashOf(dir2, 'commit a');
  const idxS = plan2.commits.findIndex(c => c.subject === 'commit s');
  const idxD = plan2.commits.findIndex(c => c.subject === 'commit d');
  assert.equal(idxS, idxD + 1, 's directly follows d in git todo order');
  const r2 = await interactiveRebase(repo2, base2, plan2.commits.map((c, i) => ({ hash: c.hash, subject: c.subject, action: i === idxS ? ('fixup' as const) : ('pick' as const) })), { rebaseMerges: true });
  assert.equal(r2.kind, 'success', r2.output);
  assert.equal(sh(dir2, 'git show --stat --format= ' + hashOf(dir2, 'commit d')).includes('s.txt'), true, 's.txt was folded into "commit d", as git replays it');
  const log = sh(dir, 'git log --format=%s').trim().split('\n');
  assert.ok(log.includes('merge side'), log.join(','));
  assert.ok(!log.includes('commit d'), log.join(','));
  assert.equal(sh(dir, 'git show --stat --format= ' + hashOf(dir, 'commit c')).includes('d.txt'), true, 'd.txt was folded into "commit c"');
});

test('log squash of non-adjacent commits is refused when the history contains merge commits', async () => {
  const dir = mergeRepo();
  const repo = await open(dir);
  const before = sh(dir, 'git rev-parse HEAD').trim();
  await assert.rejects(squashCommits(repo, [hashOf(dir, 'commit b'), hashOf(dir, 'commit e')], 'b and e'), /Cannot squash non-adjacent commits/);
  assert.equal(sh(dir, 'git rev-parse HEAD').trim(), before);
  // Adjacent commits still squash correctly.
  const r = await squashCommits(repo, [hashOf(dir, 'commit b'), hashOf(dir, 'commit c')], 'b and c');
  assert.equal(r.kind, 'success', r.output);
  assert.deepEqual(
    subjects(dir).slice(0, 3),
    ['merge side', 'commit e', 'commit s'],
  );
  assert.ok(subjects(dir).includes('b and c'));
  assert.equal(sh(dir, 'git show --stat --format= ' + hashOf(dir, 'b and c')).includes('c.txt'), true);
});

test('merge commits cannot be squashed, dropped or reworded through the plan', async () => {
  const dir = mergeRepo();
  sh(dir, 'echo f > f.txt && git add -A && git commit -qm "commit f"');
  const repo = await open(dir);
  const before = sh(dir, 'git rev-parse HEAD').trim();
  await assert.rejects(squashCommits(repo, [hashOf(dir, 'commit e'), hashOf(dir, 'merge side')], 'x'), /Cannot squash the merge commit/);
  await assert.rejects(dropCommits(repo, [hashOf(dir, 'merge side')]), /Cannot drop the merge commit/);
  await assert.rejects(rewordCommit(repo, hashOf(dir, 'merge side'), 'x'), /Cannot reword the merge commit/);
  assert.equal(sh(dir, 'git rev-parse HEAD').trim(), before);
  assert.equal(repo.detectOperation(), 'none');
});

// ------------------------------------------------------------------ S3 / S4

test('reportOutcome does not refresh again after a batched operation', async () => {
  const dir = mergeRepo();
  const repo = await open(dir);
  let refreshes = 0;
  const orig = repo.refresh.bind(repo);
  repo.refresh = async () => {
    refreshes++;
    await orig();
  };
  const ok = await repo.batch(async () => {
    const r = await repo.exec(['merge', '--no-edit', 'side']);
    return r.exitCode === 0 ? { kind: 'success' as const, output: '' } : { kind: 'error' as const, output: '', error: null as never };
  });
  assert.equal(ok.kind, 'success');
  assert.equal(refreshes, 1, 'the batch refreshed once');
  assert.equal(await reportOutcome(repo, ok, { operation: 'merge' }), true);
  assert.equal(refreshes, 1, 'reportOutcome did not refresh again');
});

test('reset to the remote branch reports when the tracking branch could not be set', async () => {
  const { a, b } = remoteSetup();
  sh(b, 'echo r > r.txt && git add -A && git commit -qm remote && git push -q');
  sh(a, 'echo l > l.txt && git add -A && git commit -qm local');
  const repo = await open(a);
  const orig = repo.exec.bind(repo);
  const seen: string[][] = [];
  repo.exec = ((args: string[], opts?: Record<string, unknown>) => {
    seen.push(args);
    if (args[0] === 'branch' && args[1] === '--set-upstream-to') return Promise.resolve({ stdout: '', stderr: 'fatal: not a valid object name', exitCode: 128 });
    return orig(args, opts as never);
  }) as typeof repo.exec;
  const r = await resetToRemoteBranch(repo);
  assert.equal(r.outcome.kind, 'error');
  assert.match((r.outcome as { output: string }).output, /Checked out master, but could not set its upstream to origin\/master\. fatal: not a valid object name/);
  assert.ok(seen.some(args => args[0] === 'branch' && args[1] === '--set-upstream-to'), 'the command was run');
  assert.deepEqual(subjects(a), ['remote', 'base'], 'the checkout itself happened');
});

// ------------------------------------------------------------------ Update Info

test('Update Info lists every repository with its result and opens the selected one', async () => {
  resetMessages();
  const { a, b } = remoteSetup();
  const repoA = await open(a);
  const repoB = await open(b);
  const { recordUpdate } = await import('../src/features/ops/update');
  recordUpdate(repoA, 'updated', 3, '1111111111111111111111111111111111111111', '2222222222222222222222222222222222222222');
  recordUpdate(repoB, 'skipped', 0, undefined, undefined, 'no tracked branch');
  const records = updateInfoRecords();
  assert.equal(records.length, 2);
  assert.match(updateRecordText(records.find(r => r.root === a)!), /Updated: 3 commits/);
  assert.match(updateRecordText(records.find(r => r.root === b)!), /Skipped \(no tracked branch\)/);
  assert.match(updateRecordText({ ...records[0], result: 'recovered', commits: 1 }), /1 commit cherry-picked/);
  assert.match(updateRecordText({ ...records[0], result: 'reset', detail: 'origin/master', dropped: 2 }), /Reset to origin\/master: 2 commits dropped/);
  quickPickAnswer = (items: { record: { root: string } }[]) => items.find(i => i.record.root === b);
  await updateInfoCommand();
  assert.equal(messages.at(-1)?.kind, 'pick');
  assert.ok(!commands.some(c => c.id === 'ideagittool.compareRefs'), 'a skipped repository has nothing to compare');
  quickPickAnswer = (items: { record: { root: string } }[]) => items.find(i => i.record.root === a);
  await updateInfoCommand();
  const cmp = commands.find(c => c.id === 'ideagittool.compareRefs');
  assert.deepEqual(cmp?.args, { root: a, ref: '2222222222222222222222222222222222222222', with: '1111111111111111111111111111111111111111' });
});

test('Update Project opens Update Info for every updated repository (setting on) and records skipped ones', async () => {
  resetMessages();
  const { a, b } = remoteSetup();
  sh(b, 'echo remote > remote.txt && git add -A && git commit -qm remote && git push -q');
  const repo = await open(a);
  config['update.showDialog'] = false;
  config['update.showInfo'] = true;
  const ctx = fakeCtx(repo);
  quickPickAnswer = undefined;
  await updateProjectCommand(ctx, {});
  assert.equal(messages.filter(m => m.kind === 'pick').length, 1, 'Update Info opened');
  assert.ok(!messages.some(m => m.kind === 'info' && /View Commits/.test(m.text)), 'the first-repository-only notification is not used');
  const rec = updateInfoRecords().find(r => r.root === a)!;
  assert.equal(rec.result, 'updated');
  assert.equal(rec.commits, 1);
  assert.equal(rec.before, sh(a, 'git rev-parse HEAD~1').trim());
  assert.equal(rec.after, sh(a, 'git rev-parse HEAD').trim());
});

test('selected push fetches a diverged tip and never retries a stale preview by updating HEAD', async t => {
  resetMessages();
  const { a, b, bare } = remoteSetup();
  sh(a, 'echo local > local.txt && git add -A && git commit -qm local');
  const repo = await open(a);
  t.after(() => repo.dispose());
  const head = sh(a, 'git rev-parse HEAD').trim();
  sh(b, 'echo remote > remote.txt && git add -A && git commit -qm remote && git push -q');
  const remote = sh(b, 'git rev-parse HEAD').trim();
  const prepare = () => addCommitsToRemoteBranch(repo, [head], 'origin', 'master');
  const tip = await prepare();
  assert.ok(tip);
  assert.equal(sh(a, `git rev-parse ${tip}^`).trim(), remote);
  assert.equal(sh(a, `git show ${tip}:remote.txt`).trim(), 'remote');
  const send = (source: string) => doPush(fakeCtx(repo), repo, { remote: 'origin', source, target: 'master', upTo: true }, false);
  sh(b, 'echo next >> remote.txt && git commit -qam next && git push -q');
  config['push.autoUpdateOnRejected'] = 'rebase';
  assert.equal(await send(tip), false);
  assert.equal(sh(bare, 'git rev-parse master'), sh(b, 'git rev-parse HEAD'));
  assert.equal(await send((await prepare())!), true);
  assert.deepEqual(subjects(bare), ['local', 'next', 'remote', 'base']);
  assert.equal(sh(a, 'git rev-parse HEAD').trim(), head);
});

for (const method of ['merge', 'rebase'] as const) {
  test(`Update Info uses the fetched snapshot for ${method} after the tracking ref moves`, async t => {
    resetMessages();
    const { a, b } = remoteSetup();
    sh(a, 'echo local > local.txt && git add -A && git commit -qm local');
    sh(b, 'echo remote > remote.txt && git add -A && git commit -qm remote && git push -q');
    const repo = await open(a);
    t.after(() => repo.dispose());
    config['update.showInfo'] = false;
    await updateProjectCommand(fakeCtx(repo), { method });
    const record = updateInfoRecords().find(r => r.root === a)!;
    assert.equal(record.commits, 1);
    assert.equal(record.upstreamTip, sh(b, 'git rev-parse HEAD').trim());
    assert.notEqual(record.after, record.upstreamTip);
    sh(a, 'git update-ref refs/remotes/origin/master HEAD');
    const commits = await incomingCommits(repo, record);
    assert.deepEqual(commits.map(c => c.subject), ['remote']);
    assert.deepEqual((await pushChanges(repo, commits.map(c => c.hash))).map(c => c.path), ['remote.txt']);
    if (method === 'merge') {
      const original = repo.execText.bind(repo);
      t.mock.method(repo, 'execText', (args: string[], opts: object) => {
        assert.ok(!args.some(a => a.startsWith('--diff-merges')));
        return original(args, opts);
      });
      const root = sh(a, 'git rev-list --max-parents=0 HEAD').trim();
      assert.deepEqual((await pushChanges(repo, [record.after!])).map(c => c.path), ['remote.txt']);
      assert.deepEqual((await pushChanges(repo, [root])).map(c => [c.path, c.status]), [['base.txt', 'A']]);
    }
  });
}

test('adding a remote fetches its refs with one full refresh, including after a failed first fetch', async t => {
  resetMessages();
  const { a, bare } = remoteSetup();
  const repo = await open(a);
  t.after(() => repo.dispose());
  const refresh = t.mock.method(repo, 'refresh');
  const exec = repo.exec.bind(repo);
  let fail = true;
  t.mock.method(repo, 'exec', (args: string[], opts: object) => {
    if (args[0] === 'fetch') {
      assert.ok(repo.remotes.some(r => r.name === 'another'));
      if (fail) return Promise.resolve({ exitCode: 1, stdout: '', stderr: 'offline' });
    }
    return exec(args, opts);
  });
  assert.equal((await addRemoteAndFetch(repo, 'another', bare)).ok, false);
  assert.equal(refresh.mock.callCount(), 1);
  fail = false;
  assert.equal((await addRemoteAndFetch(repo, 'another', bare)).ok, true);
  assert.equal(refresh.mock.callCount(), 2);
  assert.ok(repo.refs.some(r => r.name === 'another/master'));
});
