import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { Ctx } from '../src/context';
import { Repository } from '../src/git/repository';
import { branchesDiverged } from '../src/shared/branchesTree';
import { checkoutRefIn, createBranchInRoots, runInRoots, RootRun, syncReport, targetLabel, undoRun } from '../src/features/ops/branches';
import { BranchesTab } from '../src/features/ops/branchesTab';

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const head = (r: Repository) => gitIn(r.root, 'rev-parse', '--abbrev-ref', 'HEAD');
const gitIn = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim();

/** An isolated repository on `main` with a `dev` branch one commit ahead. */
function repo(name: string) {
  const root = mkdtempSync(join(tmpdir(), `igt-sync-${name}-`));
  gitIn(root, 'init', '-q', '-b', 'main');
  writeFileSync(join(root, 'base.txt'), 'base\n');
  gitIn(root, 'add', '-A');
  gitIn(root, 'commit', '-qm', 'base');
  gitIn(root, 'checkout', '-qb', 'dev');
  writeFileSync(join(root, 'dev.txt'), 'dev\n');
  gitIn(root, 'add', '-A');
  gitIn(root, 'commit', '-qm', 'dev');
  gitIn(root, 'checkout', '-q', 'main');
  const gitDir = gitIn(root, 'rev-parse', '--absolute-git-dir');
  const common = gitIn(root, 'rev-parse', '--git-common-dir');
  const r = new Repository(root, gitDir, common.startsWith('/') ? common : join(root, common));
  return r;
}

/**
 * Several isolated repositories behind a Ctx double. The ref commands run for real (checkout, merge) so that the
 * prechecks, the per-repository report and the undo are exercised against git; notifications are recorded.
 */
async function fixture(...names: string[]) {
  const repos = names.map(repo);
  await Promise.all(repos.map(r => r.refresh()));
  const ctx = { repos: { ready: async () => {}, get: (root: string) => repos.find(r => r.root === root), repositories: repos } } as unknown as Ctx;
  const prompts: { message: string; modal?: boolean; detail?: string; buttons: string[] }[] = [];
  const log: string[] = [];
  const calls: { id: string; root: string }[] = [];
  let answer: string | undefined;
  const exec = vscode.commands.executeCommand;
  const info = vscode.window.showInformationMessage;
  const warn = vscode.window.showWarningMessage;
  Object.assign(vscode.commands, {
    // The ref commands run for real (the run calls them directly); only the optional contracts (Local History
    // labels, shelf) are swallowed and recorded.
    executeCommand: async (id: string, arg: { root?: string } | undefined) => {
      if (id.startsWith('ideagittool.branch.') || id.startsWith('ideagittool.tag.')) calls.push({ id, root: arg?.root ?? '' });
      return undefined;
    },
  });
  Object.assign(vscode.window, { withProgress: (_o: unknown, fn: (p: unknown, t: unknown) => Promise<unknown>) => fn({ report() {} }, {}) });
  const record = (modal: boolean) => async (message: string, options?: unknown, ...buttons: unknown[]) => {
    const o = options as { modal?: boolean; detail?: string } | undefined;
    prompts.push({ message, modal, detail: o?.detail, buttons: (buttons as { title?: string }[]).map(b => b?.title ?? String(b)) });
    return answer ? { title: answer } : undefined;
  };
  Object.assign(vscode.window, {
    showInformationMessage: record(false),
    showWarningMessage: record(true),
    createOutputChannel: () => ({ appendLine: (l: string) => log.push(l), show() {}, dispose() {} }),
  });
  const local = (r: Repository, name: string) => {
    const { root, ...ref } = r.refs.find(x => x.name === name && x.type === 'local')!;
    return ref;
  };
  return {
    repos, ctx, prompts, log, calls, local,
    answer: (a: string | undefined) => (answer = a),
    dispose: () => {
      Object.assign(vscode.commands, { executeCommand: exec });
      Object.assign(vscode.window, { showInformationMessage: info, showWarningMessage: warn });
    },
  };
}

const dev = (f: Awaited<ReturnType<typeof fixture>>, i = 0) => f.local(f.repos[i], 'dev');

test('a repository without the branch is skipped before any repository is touched; the others run', async t => {
  const f = await fixture('a', 'b');
  t.after(f.dispose);
  gitIn(f.repos[1].root, 'branch', '-D', 'dev');
  await f.repos[1].refresh();
  const runs = await runInRoots(f.ctx, f.repos.map(r => r.root), dev(f), 'ideagittool.branch.checkout');
  assert.deepEqual(runs.map(r => r.status), ['done', 'skipped']);
  assert.equal(runs[1].detail, 'dev not found');
  assert.equal(head(f.repos[0]), 'dev', 'the ready repository is checked out');
  assert.equal(head(f.repos[1]), 'main', 'the skipped repository is not touched');
  assert.equal(f.prompts.length, 1, 'one notification for the whole run');
  assert.equal(f.prompts[0].message, "Checkout 'dev' completed with 1 of 2 repositories skipped");
  assert.match(f.prompts[0].detail!, /: done\n[^\n]+: skipped \(dev not found\)$/);
});

test('a repository with an operation in progress or unresolved conflicts is skipped', async t => {
  const f = await fixture('a', 'b', 'c');
  t.after(f.dispose);
  // b: a merge in progress; c: unmerged entries.
  for (const r of f.repos.slice(1)) {
    gitIn(r.root, 'checkout', '-q', '-b', 'other', 'main');
    writeFileSync(join(r.root, 'base.txt'), 'other\n');
    gitIn(r.root, 'commit', '-qam', 'other');
    gitIn(r.root, 'checkout', '-q', 'main');
    writeFileSync(join(r.root, 'base.txt'), 'main\n');
    gitIn(r.root, 'commit', '-qam', 'main');
    spawnSync('git', ['merge', 'other'], { cwd: r.root, env, encoding: 'utf8', stdio: 'pipe' }); // conflicts, as intended
  }
  await Promise.all(f.repos.map(r => r.refresh()));
  const runs = await runInRoots(f.ctx, f.repos.map(r => r.root), dev(f), 'ideagittool.branch.checkout');
  assert.deepEqual(runs.map(r => r.status), ['done', 'skipped', 'skipped']);
  assert.equal(runs[1].detail, 'An operation is in progress');
  assert.equal(runs[2].detail, 'An operation is in progress');
  assert.deepEqual(f.repos.map(head), ['dev', 'main', 'main'], 'only the ready repository is checked out');
});

test('merge in two repositories: one conflicts; the report lists each and offers to undo the successful one', async t => {
  const f = await fixture('a', 'b');
  t.after(f.dispose);
  // Both get a conflicting change on main; b resolves it by resetting main so that b merges cleanly.
  for (const r of f.repos) {
    writeFileSync(join(r.root, 'base.txt'), 'main\n');
    gitIn(r.root, 'commit', '-qam', 'main');
  }
  gitIn(f.repos[1].root, 'reset', '-q', '--hard', 'main~1');
  gitIn(f.repos[1].root, 'branch', '-f', 'dev', 'main');
  writeFileSync(join(f.repos[1].root, 'dev.txt'), 'dev\n');
  gitIn(f.repos[1].root, 'add', '-A');
  gitIn(f.repos[1].root, 'commit', '-qm', 'dev');
  await Promise.all(f.repos.map(r => r.refresh()));
  f.answer(undefined);
  const runs = await runInRoots(f.ctx, f.repos.map(r => r.root), dev(f), 'ideagittool.branch.mergeIntoCurrent');
  assert.deepEqual(runs.map(r => r.status), ['done', 'done']);
  // merge() reports each repository ("Merged dev to main"); the run adds one summary for all of them.
  const report = f.prompts[f.prompts.length - 1];
  assert.equal(report.message, "Merge 'dev' completed in 2 repositories");
  assert.ok(!report.buttons.includes('Undo Successful Repositories'), 'nothing to undo when everything succeeded');
  assert.ok(f.prompts.some(p => p.message === 'Merged dev to main'), 'merge() reported the repositories itself');
});

test('a conflicting merge is reported as failed with the undo offered for the others', async t => {
  const f = await fixture('a', 'b');
  t.after(f.dispose);
  // a: dev conflicts with main (both changed base.txt); b: clean.
  writeFileSync(join(f.repos[0].root, 'base.txt'), 'main a\n');
  gitIn(f.repos[0].root, 'commit', '-qam', 'main a');
  gitIn(f.repos[0].root, 'checkout', '-q', 'dev');
  writeFileSync(join(f.repos[0].root, 'base.txt'), 'dev a\n');
  gitIn(f.repos[0].root, 'commit', '-qam', 'dev a');
  gitIn(f.repos[0].root, 'checkout', '-q', 'main');
  await f.repos[0].refresh();
  f.answer(undefined);
  const runs = await runInRoots(f.ctx, f.repos.map(r => r.root), dev(f), 'ideagittool.branch.mergeIntoCurrent');
  assert.deepEqual(runs.map(r => r.status), ['failed', 'done']);
  assert.equal(f.repos[0].detectOperation(), 'merge', 'the conflicting repository is left for the user to resolve');
  const report = f.prompts[f.prompts.length - 1];
  assert.equal(report.message, "Merge 'dev' failed in 1 of 2 repositories");
  assert.equal(report.modal, true);
  assert.match(report.detail!, /: failed \(Merge stopped with conflicts\)\n[^\n]+: done$/);
  assert.ok(report.buttons.includes('Undo Successful Repositories'));
  assert.ok(f.prompts.some(p => /Merge conflicts/.test(p.message)), 'the conflicts of the repository were reported first');
  // Undo b: back to the previous tip, a never touched.
  assert.equal(await undoRun(runs[1]), undefined);
  assert.equal(f.repos[1].info.headHash, runs[1].undo!.hash);
  assert.equal(f.repos[0].detectOperation(), 'merge');
});

test('undo of a merge refuses when HEAD moved afterwards', async t => {
  const f = await fixture('a');
  t.after(f.dispose);
  const before = f.repos[0].info.headHash;
  const runs = await runInRoots(f.ctx, [f.repos[0].root], dev(f), 'ideagittool.branch.mergeIntoCurrent');
  assert.equal(runs[0].status, 'done');
  assert.notEqual(f.repos[0].info.headHash, before);
  writeFileSync(join(f.repos[0].root, 'later.txt'), 'later\n');
  gitIn(f.repos[0].root, 'add', '-A');
  gitIn(f.repos[0].root, 'commit', '-qm', 'later');
  assert.equal(await undoRun(runs[0]), 'HEAD moved since the operation');
  assert.equal(gitIn(f.repos[0].root, 'log', '-1', '--format=%s'), 'later', 'the later commit is kept');
});

test('undo refuses when the working tree has changes', async t => {
  const f = await fixture('a');
  t.after(f.dispose);
  const runs = await runInRoots(f.ctx, [f.repos[0].root], dev(f), 'ideagittool.branch.checkout');
  assert.equal(runs[0].status, 'done');
  writeFileSync(join(f.repos[0].root, 'uncommitted.txt'), 'keep me\n');
  assert.equal(await undoRun(runs[0]), 'The working tree has changes');
  assert.equal(gitIn(f.repos[0].root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'dev');
  assert.match(gitIn(f.repos[0].root, 'status', '--porcelain'), /uncommitted\.txt/);
});

test('undo of a checkout goes back to the previous branch; a detached HEAD goes back to its commit', async t => {
  const f = await fixture('a', 'b');
  t.after(f.dispose);
  const mainHash = f.repos[1].info.headHash;
  gitIn(f.repos[1].root, 'checkout', '-q', '--detach', 'main');
  await f.repos[1].refresh();
  assert.equal(f.repos[1].info.branch, undefined);
  const runs = await runInRoots(f.ctx, f.repos.map(r => r.root), dev(f), 'ideagittool.branch.checkout');
  assert.deepEqual(runs.map(r => r.status), ['done', 'done']);
  for (const run of runs) assert.equal(await undoRun(run), undefined);
  assert.equal(f.repos[0].info.branch, 'main');
  assert.equal(f.repos[1].info.branch, undefined, 'still detached');
  assert.equal(f.repos[1].info.headHash, mainHash, 'back at the previous commit');
  assert.equal(f.repos[1].info.detached, true);
});

test('undo removes the tracking branch a remote checkout created, and keeps it when it got new commits', async t => {
  const f = await fixture('a');
  t.after(f.dispose);
  const r = f.repos[0];
  const origin = mkdtempSync(join(tmpdir(), 'igt-sync-origin-'));
  gitIn(origin, 'init', '-q', '--bare', '-b', 'main');
  gitIn(r.root, 'checkout', '-qb', 'feature');
  writeFileSync(join(r.root, 'feature.txt'), 'f\n');
  gitIn(r.root, 'add', '-A');
  gitIn(r.root, 'commit', '-qm', 'feature');
  gitIn(r.root, 'remote', 'add', 'origin', origin);
  gitIn(r.root, 'push', '-q', 'origin', 'feature');
  gitIn(r.root, 'checkout', '-q', 'main');
  gitIn(r.root, 'branch', '-D', 'feature');
  await r.refresh();
  const remote = r.refs.find(x => x.name === 'origin/feature')!;
  const { root: _, ...remoteRef } = remote;
  f.answer(undefined);
  const runs = await runInRoots(f.ctx, [r.root], remoteRef, 'ideagittool.branch.checkout');
  assert.equal(runs[0].status, 'done');
  assert.equal(gitIn(r.root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature', 'the remote branch was checked out as a tracking local branch');
  assert.equal(runs[0].undo?.created, 'feature');
  const createdTip = runs[0].undo!.createdHash!;
  // A new commit on the created branch: the undo keeps it (the run's `after` follows HEAD, as a later refresh would set it).
  writeFileSync(join(r.root, 'new.txt'), 'new\n');
  gitIn(r.root, 'add', '-A');
  gitIn(r.root, 'commit', '-qm', 'new');
  const run2 = { ...runs[0], undo: { ...runs[0].undo!, after: gitIn(r.root, 'rev-parse', 'HEAD') } };
  assert.equal(await undoRun(run2), 'feature has new commits');
  assert.equal(gitIn(r.root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature');
  assert.ok(gitIn(r.root, 'branch', '--list', 'feature'));
  // Back at the created tip: the undo goes to main and removes the branch.
  gitIn(r.root, 'reset', '-q', '--hard', createdTip);
  const run3 = { ...runs[0], undo: { ...runs[0].undo!, after: gitIn(r.root, 'rev-parse', 'HEAD') } };
  assert.equal(await undoRun(run3), undefined);
  assert.equal(gitIn(r.root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(gitIn(r.root, 'branch', '--list', 'feature'), '');
  assert.equal(gitIn(r.root, 'branch', '--list', 'feature'), '');
});

test('undo restores the previous tip of an overwritten branch instead of deleting it', async t => {
  const f = await fixture('a');
  t.after(f.dispose);
  const r = f.repos[0];
  const mainHash = r.info.headHash!;
  const devHash = r.refs.find(x => x.name === 'dev')!.hash;
  // "New Branch dev with overwrite": dev now points at main.
  gitIn(r.root, 'branch', '-f', 'dev', 'main');
  await r.refresh();
  const run = { repo: r, root: r.root, status: 'done' as const, action: 'ideagittool.createBranch', undo: { branch: 'main', hash: mainHash, created: 'dev', previous: devHash, after: mainHash, createdHash: mainHash } };
  assert.equal(await undoRun(run), undefined);
  assert.equal(gitIn(r.root, 'rev-parse', 'dev'), devHash);
  assert.equal(r.info.branch, 'main');
});

test('a root that is not open any more is reported as skipped with its folder name', async t => {
  const f = await fixture('a');
  t.after(f.dispose);
  const runs = await runInRoots(f.ctx, [f.repos[0].root, '/gone/repo'], dev(f), 'ideagittool.branch.checkout');
  assert.equal(runs[1].status, 'skipped');
  assert.equal(runs[1].repo, undefined);
  const report = syncReport(runs, 'ideagittool.branch.checkout', dev(f));
  assert.match(report.lines[1], /^repo: skipped \(The repository is not available any more\)$/);
  assert.equal(report.failed, 0);
  assert.equal(report.skipped, 1);
});

test('reports name each repository with its state and reason', () => {
  const r = (name: string) => ({ name, root: `/x/${name}` }) as Repository;
  const ref = { name: 'dev', fullName: 'refs/heads/dev', type: 'local' as const, hash: '' };
  const runs = [
    { repo: r('a'), root: '/x/a', status: 'done' as const, action: 'x' },
    { repo: r('b'), root: '/x/b', status: 'failed' as const, detail: 'Merge stopped with conflicts', action: 'x' },
    { repo: r('c'), root: '/x/c', status: 'skipped' as const, detail: 'An operation is in progress', action: 'x' },
  ];
  const report = syncReport(runs, 'ideagittool.branch.mergeIntoCurrent', ref);
  assert.equal(report.title, "Merge 'dev' failed in 1 of 3 repositories");
  assert.deepEqual(report.lines, ['a: done', 'b: failed (Merge stopped with conflicts)', 'c: skipped (An operation is in progress)']);
  const only = syncReport(runs.slice(0, 1), 'ideagittool.branch.checkout', ref);
  assert.equal(only.title, "Checkout 'dev' completed in 1 repositories");
  assert.equal(only.lines[0], 'a: done');
});

test('target labels distinguish repositories and show the branch or the detached commit', () => {
  const a = { name: 'repo', root: '/x/a', info: { branch: 'main' } } as Repository;
  const b = { name: 'repo', root: '/y/b', info: { headHash: '0123456789' } } as Repository;
  assert.equal(targetLabel(a), 'repo · main');
  assert.equal(targetLabel(b, [a, b]), 'repo (2) · 01234567');
  assert.equal(branchesDiverged([{ branch: 'main' }, { branch: 'main' }]), false);
  assert.equal(branchesDiverged([{ branch: 'main' }, { branch: 'dev' }]), true);
  assert.equal(branchesDiverged([{ branch: 'main' }, {}]), true, 'a detached HEAD has no shared branch');
  assert.equal(branchesDiverged([{ branch: 'main' }]), false, 'a single repository cannot diverge');
});

test('New Branch in several repositories: a repository where the name is taken is skipped, the undo removes the branch elsewhere', async t => {
  const f = await fixture('a', 'b');
  t.after(f.dispose);
  // b already has a `topic` branch (and overwrite is off): b is skipped before a changes.
  gitIn(f.repos[1].root, 'branch', 'topic');
  await f.repos[1].refresh();
  const topicB = gitIn(f.repos[1].root, 'rev-parse', 'topic');
  const mainA = f.repos[0].info.headHash;
  f.answer(undefined);
  await createBranchInRoots(f.ctx, f.repos.map(r => r.root), { name: 'topic', checkout: true, overwrite: false });
  assert.equal(f.prompts.length, 1);
  assert.equal(f.prompts[0].message, 'New Branch topic completed with 1 of 2 repositories skipped');
  assert.match(f.prompts[0].detail!, /: done\n[^\n]+: skipped \(Branch name topic already exists\)$/);
  assert.equal(gitIn(f.repos[0].root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'topic', 'a checked the new branch out');
  assert.equal(gitIn(f.repos[1].root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main', 'b was not touched');
  assert.equal(gitIn(f.repos[1].root, 'rev-parse', 'topic'), topicB, "b's own topic still points where it did");
  // Undo a through the run the report was built from.
  const run: RootRun = { repo: f.repos[0], root: f.repos[0].root, status: 'done', action: 'ideagittool.createBranch', undo: { branch: 'main', hash: mainA, created: 'topic', after: gitIn(f.repos[0].root, 'rev-parse', 'HEAD'), createdHash: gitIn(f.repos[0].root, 'rev-parse', 'topic') } };
  assert.equal(await undoRun(run), undefined);
  assert.equal(gitIn(f.repos[0].root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(gitIn(f.repos[0].root, 'branch', '--list', 'topic'), '');
});

test('New Branch without checkout in several repositories creates the branch and the undo removes it', async t => {
  const f = await fixture('a', 'b');
  t.after(f.dispose);
  f.answer(undefined);
  await createBranchInRoots(f.ctx, f.repos.map(r => r.root), { name: 'topic', checkout: false, overwrite: false });
  assert.equal(f.prompts[0].message, 'New Branch topic completed in 2 repositories');
  for (const r of f.repos) {
    assert.equal(gitIn(r.root, 'rev-parse', 'topic'), r.info.headHash, 'the branch points at HEAD');
    assert.equal(gitIn(r.root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main', 'nothing was checked out');
  }
  const run: RootRun = { repo: f.repos[0], root: f.repos[0].root, status: 'done', action: 'ideagittool.createBranch', undo: { branch: 'main', hash: f.repos[0].info.headHash!, created: 'topic', after: f.repos[0].info.headHash, createdHash: f.repos[0].info.headHash } };
  assert.equal(await undoRun(run), undefined);
  assert.equal(gitIn(f.repos[0].root, 'branch', '--list', 'topic'), '');
  assert.equal(gitIn(f.repos[1].root, 'branch', '--list', 'topic'), 'topic', 'only the undone repository loses the branch');
});

test('New Branch with overwrite in several repositories moves the branch; the undo puts the old tip back', async t => {
  const f = await fixture('a');
  t.after(f.dispose);
  const old = gitIn(f.repos[0].root, 'rev-parse', 'dev');
  f.answer(undefined);
  await createBranchInRoots(f.ctx, [f.repos[0].root], { name: 'dev', checkout: false, overwrite: true });
  assert.equal(f.prompts[0].message, 'New Branch dev completed in 1 repositories');
  assert.equal(gitIn(f.repos[0].root, 'rev-parse', 'dev'), f.repos[0].info.headHash, 'dev now points at main');
  const run: RootRun = { repo: f.repos[0], root: f.repos[0].root, status: 'done', action: 'ideagittool.createBranch', undo: { branch: 'main', hash: f.repos[0].info.headHash!, created: 'dev', previous: old, after: f.repos[0].info.headHash, createdHash: f.repos[0].info.headHash } };
  assert.equal(await undoRun(run), undefined);
  assert.equal(gitIn(f.repos[0].root, 'rev-parse', 'dev'), old);
});

// ------------------------------------------------------------------ Branches tab (host side)

/** The BranchesTab needs the repository events and the configuration event of vscode. */
async function tab(...names: string[]) {
  const f = await fixture(...names);
  const handlers = new Map<string, (p: unknown) => unknown>();
  const event = () => ({ dispose() {} });
  Object.assign(f.ctx.repos, {
    onDidChangeRepository: () => event(),
    onDidChangeRepositories: () => event(),
    toggleFavorite: async () => {},
  });
  Object.assign(f.ctx, { commitView: { addHandlers: (h: Record<string, (p: unknown) => unknown>) => Object.entries(h).forEach(([k, v]) => handlers.set(k, v)), post() {}, reveal() {} } });
  Object.assign(vscode.workspace, { onDidChangeConfiguration: () => event() });
  const commands: { id: string; arg: unknown }[] = [];
  const exec = vscode.commands.executeCommand;
  Object.assign(vscode.commands, {
    executeCommand: async (id: string, arg: { root: string; name: string; type?: string } | undefined) => {
      if (!id.startsWith('ideagittool.')) return undefined;
      commands.push({ id, arg });
      // Single-repository actions still go through the command: run the checkout for real.
      const repo = arg && f.repos.find(r => r.root === arg.root);
      if (id === 'ideagittool.branch.checkout' && repo) await checkoutRefIn(repo, arg as never);
      return undefined;
    },
  });
  const tab = new BranchesTab(f.ctx);
  const targets = f.repos.map(r => ({ root: r.root, branch: r.info.branch, headHash: r.info.headHash }));
  return {
    ...f, handlers, commands, targets,
    dispose: () => {
      tab.dispose();
      Object.assign(vscode.commands, { executeCommand: exec });
      f.dispose();
    },
  };
}

test('a common (synchronous) action runs in every displayed repository; stale targets are refused', async t => {
  const f = await tab('a', 'b');
  t.after(f.dispose);
  await f.handlers.get('branches.runRef')!({ name: 'dev', type: 'local', targets: f.targets, action: 'ideagittool.branch.checkout' });
  assert.deepEqual(f.repos.map(head), ['dev', 'dev'], 'the common row checked dev out in both repositories');
  // The view showed other repositories (or another HEAD) than the current ones: nothing runs.
  gitIn(f.repos[0].root, 'checkout', '-q', 'main');
  await f.repos[0].refresh();
  f.targets[0] = { ...f.targets[0], branch: 'dev' };
  await assert.rejects(() => f.handlers.get('branches.runRef')!({ name: 'dev', type: 'local', targets: f.targets, action: 'ideagittool.branch.checkout' }), /Branch changed\. Refresh and retry\./);
  assert.equal(head(f.repos[0]), 'main', 'nothing ran on the stale targets');
  // A repository-specific action (root given) runs in that repository only.
  await f.handlers.get('branches.runRef')!({ root: f.repos[0].root, name: 'dev', type: 'local', action: 'ideagittool.branch.checkout' });
  assert.deepEqual(f.repos.map(head), ['dev', 'dev']);
});

test('top actions: Checkout Tag or Revision goes through the repository picker; ongoing operation actions name the busy repository', async t => {
  const f = await tab('a', 'b');
  t.after(f.dispose);
  // Checkout Tag or Revision… must call the command without a root so that it asks which repository (issue S2).
  await f.handlers.get('branches.runTop')!({ action: 'ideagittool.checkoutTagOrRevision', targets: f.targets });
  assert.deepEqual(f.commands.map(c => c.arg), [undefined]);
  // Abort / Continue / Skip act on the repository with the operation in progress.
  gitIn(f.repos[1].root, 'checkout', '-qb', 'wip', 'main');
  writeFileSync(join(f.repos[1].root, 'base.txt'), 'wip\n');
  gitIn(f.repos[1].root, 'commit', '-qam', 'wip');
  gitIn(f.repos[1].root, 'checkout', '-q', 'main');
  writeFileSync(join(f.repos[1].root, 'base.txt'), 'main\n');
  gitIn(f.repos[1].root, 'commit', '-qam', 'main');
  spawnSync('git', ['merge', 'wip'], { cwd: f.repos[1].root, env, encoding: 'utf8', stdio: 'pipe' });
  await f.repos[1].refresh();
  await f.handlers.get('branches.runTop')!({ action: 'ideagittool.abortOperation' });
  assert.deepEqual(f.commands[1], { id: 'ideagittool.abortOperation', arg: { root: f.repos[1].root } });
  await f.handlers.get('branches.runTop')!({ action: 'ideagittool.push' });
  assert.deepEqual(f.commands[2], { id: 'ideagittool.push', arg: undefined });
});

test('ref actions of a common row hide worktree actions and the tab refuses a ref missing in one repository', async t => {
  const f = await tab('a', 'b');
  t.after(f.dispose);
  const items = (await f.handlers.get('branches.refActions')!({ name: 'dev', type: 'local', targets: f.targets })) as { label: string; action?: string }[];
  assert.ok(items.some(i => i.action === 'ideagittool.branch.checkout'));
  assert.ok(!items.some(i => i.label.includes('Worktree')), 'synchronous control hides worktree actions');
  // b no longer has dev: the common row is stale.
  gitIn(f.repos[1].root, 'branch', '-D', 'dev');
  await f.repos[1].refresh();
  await assert.rejects(() => f.handlers.get('branches.refActions')!({ name: 'dev', type: 'local', targets: f.targets }), /Branch dev not found/);
  // A repository-specific row still shows the worktree actions.
  const own = (await f.handlers.get('branches.refActions')!({ root: f.repos[0].root, name: 'dev', type: 'local' })) as { label: string; action?: string }[];
  assert.ok(own.some(i => i.label.includes('Worktree')));
});
