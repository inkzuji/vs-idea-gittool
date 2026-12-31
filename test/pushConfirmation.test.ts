import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Repository } from '../src/git/repository';
import { Ctx } from '../src/context';
import { fetch } from '../src/features/ops/engine';
import { abortCommand, checkoutRevisionCommand, cherryPickCommand, continueCommand, fixupCommand, rewordCommand, skipCommand } from '../src/features/ops/history';
import { updateProjectCommand } from '../src/features/ops/update';
import { pushChanges } from '../src/features/ops/changes';
import { doPush, pushCommand, initialPushRoots, outgoingCommits } from '../src/features/ops/remote';
import { setCommitCheckApi } from '../src/features/commit/commitChecks';
import { initWebviewHost } from '../src/host/webviewHost';
import { setTranslationBundle } from '../src/shared/l10n';
import { openConfigDocument } from '../src/host/configDocument';
import { LogTab } from '../src/features/log/logTab';
import { EMPTY_FILTERS } from '../src/features/log/filters';
import { diffPreviewKey } from '../src/webview/commit/diffPreview';
import { CommitView } from '../src/features/commit/view';
import { register as registerCommit } from '../src/features/commit';

// ------------------------------------------------------------------ vscode stand-ins (the stub has no progress, messages or panels)

const config: Record<string, unknown> = {};
const messages: string[] = [];

/** Thrown by the panel stand-in: a dialog was opened and not answered. */
class UnansweredDialog extends Error {
  constructor() {
    super('dialog opened');
  }
}
/**
 * How many times a dialog was opened. The stub cannot show one, so opening it stops the command right there.
 * That is what an unanswered dialog amounts to for these tests: nothing is pushed.
 */
let dialogs = 0;

function installVscode() {
  const w = vscode.window as unknown as Record<string, unknown>;
  w.withProgress = async (_o: unknown, fn: (p: { report: (x: unknown) => void }, t: unknown) => Promise<unknown>) => fn({ report: () => undefined }, { onCancellationRequested: () => ({ dispose() {} }) });
  w.showInformationMessage = async (text: string) => {
    messages.push(text);
    return undefined;
  };
  w.showWarningMessage = async () => undefined;
  w.showQuickPick = async () => undefined;
  w.showErrorMessage = async (text: string) => {
    messages.push(text);
    return undefined;
  };
  w.createWebviewPanel = () => {
    dialogs++;
    throw new UnansweredDialog();
  };
  const ws = vscode.workspace as unknown as Record<string, unknown>;
  ws.getConfiguration = () => ({ get: (k: string, d: unknown) => (k in config ? config[k] : d) });
  // What the commit view subscribes to when it is constructed.
  (vscode.window as unknown as { onDidChangeTabs: unknown }).onDidChangeTabs = () => ({ dispose() {} });
  w.onDidChangeActiveTextEditor = () => ({ dispose() {} });
  w.onDidChangeVisibleTextEditors = () => ({ dispose() {} });
  w.onDidChangeActiveColorTheme = () => ({ dispose() {} });
  w.tabGroups = { all: [], onDidChangeTabs: () => ({ dispose() {} }), onDidChangeTabGroups: () => ({ dispose() {} }) };
  ws.onDidChangeTextDocument = () => ({ dispose() {} });
  ws.onDidCloseTextDocument = () => ({ dispose() {} });
  ws.onDidChangeConfiguration = () => ({ dispose() {} });
  ws.textDocuments = [];
  ws.fs = { delete: async () => undefined, readFile: async () => new Uint8Array(), stat: async () => ({ type: 1 }) };
  ws.registerFileSystemProvider = () => ({ dispose() {} });
}
installVscode();

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const sh = (cwd: string, cmd: string) => execSync(cmd, { cwd, env, stdio: 'pipe' }).toString();
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ideagittool-push-confirm-')));

function fakeCtx(repo: Repository): Ctx {
  const state = new Map<string, unknown>();
  return {
    extension: { subscriptions: [], workspaceState: {
      get: (key: string, fallback?: unknown) => state.has(key) ? state.get(key) : fallback,
      update: async (key: string, value: unknown) => { if (value === undefined) state.delete(key); else state.set(key, value); },
      keys: () => [...state.keys()],
    } },
    repos: { ready: async () => undefined, repositories: [repo], get: () => repo, pick: async () => repo },
    command: () => undefined,
  } as unknown as Ctx;
}

/**
 * A bare remote, and a clone of it with one commit ahead of `origin/master`, so that there is something to push.
 * The remote has to be bare: git refuses to update a branch that is checked out in the remote.
 */
async function setup() {
  reset();
  const base = tmp();
  const remote = path.join(base, 'remote.git');
  const dir = path.join(base, 'clone');
  sh(base, `git init -q --bare -b master "${remote}"`);
  sh(base, `git clone -q "${remote}" "${dir}"`);
  sh(dir, 'git config user.name t && git config user.email t@t && git config commit.gpgsign false');
  sh(dir, 'echo base > f.txt && git add -A && git commit -qm base && git push -q -u origin master');
  sh(dir, 'echo change > f.txt && git add -A && git commit -qm change');
  const gitDir = sh(dir, 'git rev-parse --absolute-git-dir').trim();
  const common = path.resolve(dir, sh(dir, 'git rev-parse --git-common-dir').trim());
  const repo = new Repository(dir, gitDir, common);
  await repo.refresh();
  const remoteHead = () => sh(remote, 'git rev-parse refs/heads/master').trim();
  return { base, remote, dir, repo, ctx: fakeCtx(repo), remoteHead, localHead: sh(dir, 'git rev-parse HEAD').trim() };
}

function reset() {
  messages.length = 0;
  dialogs = 0;
  for (const k of Object.keys(config)) delete config[k];
}

// ------------------------------------------------------------------ Commit and Push and `push.showDialogForCommitAndPush`

test('Commit and Push skips the Push dialog when the setting is "never" and pushes to the own upstream', async () => {
  const { repo, ctx, remoteHead, localHead } = await setup();
  config['push.showDialogForCommitAndPush'] = 'never';
  const before = remoteHead();
  await pushCommand(ctx, { root: repo.root, commitAndPush: true });
  assert.equal(dialogs, 0, 'no dialog');
  assert.equal(remoteHead(), localHead, 'the commit was pushed');
  assert.notEqual(remoteHead(), before);
  assert.ok(messages.some(m => /push successful/i.test(m)), 'the result is reported: ' + JSON.stringify(messages));
  repo.dispose();
});

test('Commit and Push shows the Push dialog when the setting is "always", even for the own upstream', async () => {
  const { repo, ctx, remoteHead, localHead } = await setup();
  config['push.showDialogForCommitAndPush'] = 'always';
  await assert.rejects(pushCommand(ctx, { root: repo.root, commitAndPush: true }), UnansweredDialog);
  assert.equal(dialogs, 1, 'the dialog is shown');
  assert.notEqual(remoteHead(), localHead, 'nothing is pushed before the dialog is answered');
  repo.dispose();
});

test('"protected" shows the dialog for a protected branch and skips it otherwise', async () => {
  const protectedBranch = await setup();
  config['push.showDialogForCommitAndPush'] = 'protected';
  config['protectedBranches'] = 'master;main';
  await assert.rejects(pushCommand(protectedBranch.ctx, { root: protectedBranch.repo.root, commitAndPush: true }), UnansweredDialog);
  assert.equal(dialogs, 1, 'master is protected: the dialog is shown');
  assert.notEqual(protectedBranch.remoteHead(), protectedBranch.localHead, 'nothing is pushed before the dialog is answered');
  protectedBranch.repo.dispose();

  const other = await setup();
  // A branch that is pushed to an unprotected target: `feature` tracking `origin/feature`. The target is what
  // protection is about, not the name of the local branch.
  sh(other.dir, 'git push -q -u origin master:refs/heads/feature && git branch -q -m feature');
  await other.repo.refresh();
  config['push.showDialogForCommitAndPush'] = 'protected';
  config['protectedBranches'] = 'master;main';
  await pushCommand(other.ctx, { root: other.repo.root, commitAndPush: true });
  assert.equal(dialogs, 0, 'the target is not protected: no dialog');
  assert.equal(sh(other.remote, 'git rev-parse refs/heads/feature').trim(), other.localHead, 'pushed to feature');
  assert.notEqual(sh(other.remote, 'git rev-parse refs/heads/master').trim(), other.localHead, 'and not to the protected master');
  other.repo.dispose();
});

test('the dialog is never skipped outside Commit and Push, nor without an upstream or for a new branch', async () => {
  config['push.showDialogForCommitAndPush'] = 'never';
  // A plain push from the Git menu keeps its dialog.
  const plain = await setup();
  await assert.rejects(pushCommand(plain.ctx, { root: plain.repo.root }), UnansweredDialog);
  assert.equal(dialogs, 1, 'a plain push shows the dialog');
  assert.notEqual(plain.remoteHead(), plain.localHead, 'nothing is pushed before the dialog is answered');
  plain.repo.dispose();

  // A branch without a tracking branch has nothing to push to without asking.
  const noUpstream = await setup();
  sh(noUpstream.dir, 'git branch -q --unset-upstream');
  await noUpstream.repo.refresh();
  config['push.showDialogForCommitAndPush'] = 'never';
  await assert.rejects(pushCommand(noUpstream.ctx, { root: noUpstream.repo.root, commitAndPush: true }), UnansweredDialog);
  assert.equal(dialogs, 1, 'no upstream: the dialog is shown');
  noUpstream.repo.dispose();
});

/** A context with in-memory storage, enough for the commit view to be constructed. */
function viewCtx(repo: Repository, executed: { id: string; args?: unknown }[]): Ctx {
  const store = new Map<string, unknown>();
  const memento = {
    get: (k: string, d?: unknown) => store.has(k) ? store.get(k) : d,
    update: async (k: string, v: unknown) => { if (v === undefined) store.delete(k); else store.set(k, v); },
    keys: () => [...store.keys()],
  };
  const uri = { fsPath: tmp(), scheme: 'file', toString: () => '' };
  return {
    extension: { subscriptions: [], workspaceState: memento, globalState: memento, storageUri: uri, globalStorageUri: uri, secrets: { get: async () => undefined, store: async () => undefined, delete: async () => undefined } },
    repos: { ready: async () => undefined, repositories: [repo], get: () => repo, pick: async () => repo, onDidChangeRepository: () => ({ dispose() {} }), onDidChangeRepositories: () => ({ dispose() {} }), open: async () => repo },
    command: () => undefined,
  } as unknown as Ctx;
}

test('Commit and Push tells the push command that it is Commit and Push; a plain commit does not push', async () => {
  const executed: { id: string; args?: unknown }[] = [];
  (vscode.commands as unknown as { executeCommand: unknown }).executeCommand = async (id: string, ...args: unknown[]) => {
    executed.push({ id, args: args[0] });
    return undefined;
  };
  // One more change, so that the commit view has something to commit besides what the set-up committed.
  const { repo } = await setup();
  sh(repo.root, 'echo more > g.txt && git add g.txt');
  await repo.refresh();
  const view = new CommitView(viewCtx(repo, executed));
  const state = view.buildState();
  const keys = [...state.changelists.flatMap(l => l.changes.map(c => c.root + '\0' + c.path))];
  assert.equal(keys.length, 1, 'the staged new file is the one change: ' + JSON.stringify(keys));
  const result = await view.commit({ message: 'from the commit view', amend: false, push: true, keys });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(sh(repo.root, 'git log -1 --format=%s').trim(), 'from the commit view', 'the commit was made');
  const pushes = executed.filter(e => e.id === 'ideagittool.push');
  assert.equal(pushes.length, 1, 'Commit and Push pushes exactly once');
  assert.deepEqual(pushes[0].args, { root: repo.root, commitAndPush: true }, 'and the push command is told that this is Commit and Push');
  repo.dispose();
});

test('independent push selects only the current root, with a deterministic fallback', () => {
  const roots = [{ root: 'a', commits: ['A'] }, { root: 'b', commits: ['B'] }];
  assert.deepEqual([...initialPushRoots(roots, 'b', false)], ['b']);
  assert.deepEqual([...initialPushRoots(roots, undefined, false)], ['a']);
  assert.deepEqual([...initialPushRoots(roots, 'b', true)], ['a', 'b']);
  assert.deepEqual([...initialPushRoots([roots[0]], 'b', false)], ['a']);
});

test('push preview joins revisions across edits and renames and cancels transient files', async () => {
  const { dir, repo, localHead } = await setup();
  sh(dir, 'git mv f.txt renamed.txt');
  fs.writeFileSync(path.join(dir, 'temporary'), 'temporary');
  sh(dir, 'git add -A');
  sh(dir, 'git commit -qm rename');
  const rename = sh(dir, 'git rev-parse HEAD').trim();
  fs.appendFileSync(path.join(dir, 'renamed.txt'), 'last');
  sh(dir, 'git update-index --force-remove temporary');
  sh(dir, 'git add renamed.txt');
  sh(dir, 'git commit -qm last');
  const last = sh(dir, 'git rev-parse HEAD').trim();
  const changes = await pushChanges(repo, [last, rename, localHead, last]);
  assert.deepEqual(changes, [{ root: dir, path: 'renamed.txt', oldPath: 'f.txt', status: 'R', hash: last, before: localHead + '^' }]);
  const first = sh(dir, 'git rev-parse HEAD~3').trim();
  assert.equal((await pushChanges(repo, [first]))[0].status, 'A');
});

for (const squash of [false, true]) {
  test('log ' + (squash ? 'squash' : 'fixup') + ' commits only checked files and restores unrelated staged work', async () => {
    const { repo, dir, localHead } = await setup();
    fs.appendFileSync(path.join(dir, 'f.txt'), 'selected');
    fs.writeFileSync(path.join(dir, 'other.txt'), 'staged');
    sh(dir, 'git add other.txt');
    fs.appendFileSync(path.join(dir, 'other.txt'), 'local');
    await repo.refresh();
    const ctx = viewCtx(repo, []);
    const view = new CommitView(ctx);
    ctx.commitView = view;
    Object.assign(vscode.commands, { executeCommand: async () => undefined });
    view.buildState();
    await fixupCommand(ctx, { root: dir, hash: localHead, squash });
    assert.equal(view.buildState().fixup?.hash, localHead);
    assert.equal(sh(dir, 'git rev-parse HEAD').trim(), localHead);
    const result = await view.commit({ message: 'details', fixupHash: localHead, amend: false, push: false, keys: [dir + '\0f.txt'] });
    assert.equal(result.ok, true, JSON.stringify(messages));
    assert.equal(sh(dir, 'git rev-list --count HEAD').trim(), '2');
    assert.equal(sh(dir, 'git show HEAD:f.txt'), 'change\nselected');
    assert.equal(sh(dir, 'git log -1 --format=%B').includes('details'), squash);
    assert.equal(sh(dir, 'git show :other.txt'), 'staged');
    assert.equal(fs.readFileSync(path.join(dir, 'other.txt'), 'utf8'), 'stagedlocal');
    assert.equal(sh(dir, 'git status --porcelain').trim(), 'AM other.txt');
    repo.dispose();
  });
}

test('stage all tracked excludes untracked paths and empty-index commits keep them untracked', async () => {
  const { repo, dir } = await setup();
  config.stagingArea = true;
  fs.appendFileSync(path.join(dir, 'f.txt'), 'edited');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'new');
  await repo.refresh();
  const view = new CommitView(viewCtx(repo, []));
  await view.stageAll(true);
  assert.equal(sh(dir, 'git diff --cached --name-only').trim(), 'f.txt');
  const request = { staging: true, commitAll: true, amend: false, push: false, message: 'tracked', keys: [dir + '\0f.txt'] };
  assert.equal((await view.commit(request)).ok, false);
  await view.unstageFiles([dir + '\0f.txt']);
  assert.equal(view.buildState().commitAllWhenEmpty, false);
  assert.equal((await view.commit(request)).ok, false);
  config.allWhenEmpty = true;
  assert.equal(view.buildState().commitAllWhenEmpty, true);
  assert.equal((await view.commit({ ...request, keys: [dir + '\0new.txt'] })).ok, false);
  assert.equal((await view.commit(request)).ok, true);
  assert.equal(sh(dir, 'git status --porcelain').trim(), '?? new.txt');
  await view.stageAll(false);
  assert.equal(sh(dir, 'git diff --cached --name-only').trim(), 'new.txt');
  repo.dispose();
});

test('Amend preflights every repository before commit checks and rejects stale or missing targets', async t => {
  const a = await setup(), b = await setup();
  const repos = [a.repo, b.repo];
  for (const r of repos) {
    t.after(() => r.dispose());
    fs.appendFileSync(path.join(r.root, 'f.txt'), 'local');
    sh(r.root, 'git add f.txt');
    await r.refresh();
  }
  sh(b.dir, 'git update-ref refs/remotes/origin/main HEAD');
  const ctx = viewCtx(a.repo, []);
  Object.assign(ctx.repos, { repositories: repos, get: (root: string) => repos.find(r => r.root === root) });
  const view = new CommitView(ctx);
  view.buildState();
  let checks = 0;
  setCommitCheckApi({ workspace: { getConfiguration: () => { checks++; throw new Error('checks ran'); } } } as unknown as typeof vscode);
  t.after(() => setCommitCheckApi(vscode));
  const request = { amend: true, push: false, message: 'rewrite', keys: repos.map(r => r.root + '\0f.txt') };
  const protectedBranch = /Cannot rewrite commits published to protected branch origin\/main/;
  await assert.rejects(view.commit(request), protectedBranch);
  await assert.rejects(rewordCommand(ctx, { root: b.dir, hash: b.localHead }), protectedBranch);
  await assert.rejects(view.commit({ ...request, expectedHeads: { [a.dir]: a.localHead, [b.dir]: 'stale' } }), /Branch changed/);
  await assert.rejects(view.commit({ ...request, keys: [], amendRoot: b.dir }), protectedBranch);
  await assert.rejects(view.commit({ ...request, keys: [], amendHash: b.localHead, amendRoot: b.dir }), protectedBranch);
  await assert.rejects(view.commit({ ...request, keys: [], amendRoot: a.dir, expectedHead: 'stale' }), /Branch changed/);
  await assert.rejects(view.commit({ ...request, keys: [], amendRoot: a.dir, amendHash: 'badbad' }), /not found/);
  assert.equal((await view.commit({ ...request, keys: [], amendRoot: 'missing' })).ok, false);
  assert.equal((await view.commit({ ...request, keys: [...request.keys, 'missing'] })).ok, false);
  config.stagingArea = true;
  await assert.rejects(view.commit({ ...request, staging: true, keys: view.buildState().staged.map(c => c.inclusionKey) }), protectedBranch);
  assert.equal(checks, 0);
  for (const f of [a, b]) {
    assert.equal(sh(f.dir, 'git rev-parse HEAD').trim(), f.localHead);
    assert.equal(sh(f.dir, 'git show :f.txt'), 'change\nlocal');
  }
});

function registerLineCommand(repo: Repository) {
  const ctx = viewCtx(repo, []);
  Object.assign(ctx.repos, { getForFile: () => repo });
  let handler: Parameters<Ctx['command']>[1] | undefined;
  ctx.command = (id, fn) => { if (id === 'ideagittool.editLineChange') handler = fn; };
  registerCommit(ctx);
  assert.ok(handler);
  assert.ok(ctx.commitView instanceof CommitView);
  const edit = async (args: { uri: vscode.Uri; lineNumber: number }) => handler!(args);
  return { view: ctx.commitView, edit };
}

test('line Amend protects implicit HEAD before saving a dirty editor or committing a chunk', async t => {
  const { repo, dir, localHead } = await setup();
  t.after(() => repo.dispose());
  const file = path.join(dir, 'f.txt');
  sh(dir, 'git update-ref refs/remotes/origin/main HEAD');
  fs.writeFileSync(file, 'local\n');
  const { edit } = registerLineCommand(repo);
  Object.assign(vscode.window, { showQuickPick: async () => 'Amend', showInputBox: async () => 'line' });
  const uri = vscode.Uri.file(file);
  const documents = vscode.workspace.textDocuments;
  t.after(() => Object.assign(vscode.workspace, { textDocuments: documents }));
  for (const isDirty of [false, true]) {
    Object.assign(vscode.workspace, { textDocuments: [{ uri, isDirty, lineCount: 2, save: () => assert.fail('editor was saved') }] });
    await assert.rejects(edit({ uri, lineNumber: 1 }), /Cannot rewrite commits/);
    assert.equal(sh(dir, 'git rev-parse HEAD').trim(), localHead);
    assert.equal(sh(dir, 'git show :f.txt'), 'change\n');
    assert.equal(fs.readFileSync(file, 'utf8'), 'local\n');
  }
});

test('Amend checks an older protected target even when HEAD is unpublished', async () => {
  const { repo, dir, localHead } = await setup();
  sh(dir, 'git update-ref refs/remotes/origin/main HEAD && echo newer >> f.txt && git commit -qam newer');
  await repo.refresh();
  const view = new CommitView(viewCtx(repo, []));
  await assert.rejects(view.commit({ amend: true, amendHash: localHead, amendRoot: dir, push: false, message: 'rewrite', keys: [] }), /Cannot rewrite commits/);
  assert.equal(sh(dir, 'git log -1 --format=%s').trim(), 'newer');
  assert.equal((await view.commit({ amend: true, push: false, message: 'allowed', keys: [] })).ok, true, JSON.stringify(messages));
  assert.equal(sh(dir, 'git log -1 --format=%s').trim(), 'allowed');
  repo.dispose();
});

test('editor line commit includes only the chosen change block', async () => {
  const { repo, dir } = await setup();
  const file = path.join(dir, 'f.txt');
  fs.writeFileSync(file, 'one\ntwo\nthree\nfour\nfive\n');
  sh(dir, 'git commit -qam more');
  fs.writeFileSync(file, 'ONE\ntwo\nthree\nfour\nFIVE\n');
  const ctx = viewCtx(repo, []);
  Object.assign(ctx.repos, { getForFile: () => repo });
  Object.assign(vscode.window, { showQuickPick: async () => 'Commit This Change', showInputBox: async () => 'first line' });
  await new CommitView(ctx).editLineChange(vscode.Uri.file(file), 0);
  assert.equal(sh(dir, 'git show HEAD:f.txt'), 'ONE\ntwo\nthree\nfour\nfive\n');
  assert.equal(fs.readFileSync(file, 'utf8'), 'ONE\ntwo\nthree\nfour\nFIVE\n');
  repo.dispose();
});

test('the staging commit-all option refuses newly staged work and a changed file selection', async () => {
  const { repo, dir, localHead } = await setup();
  config.allWhenEmpty = true;
  config.stagingArea = true;
  const view = new CommitView(viewCtx(repo, []));
  fs.appendFileSync(path.join(dir, 'f.txt'), 'changed');
  const request = { message: 'tracked', push: false, amend: false, staging: true, commitAll: true, keys: [] };
  assert.equal((await view.commit(request)).ok, false);
  sh(dir, 'git add f.txt');
  assert.equal((await view.commit({ ...request, keys: [dir + '\0f.txt'] })).ok, false);
  assert.equal(sh(dir, 'git rev-parse HEAD').trim(), localHead);
  repo.dispose();
});

test('Fetch honors all tag policies and only sync prunes locally absent remote tags', async () => {
  const { repo, dir, remote } = await setup();
  sh(remote, 'git tag upstream');
  sh(dir, 'git tag private-tag');
  config['fetch.tags'] = 'never';
  assert.ok((await fetch(repo, 'origin')).ok);
  assert.equal(sh(dir, 'git tag -l upstream'), '');
  config['fetch.tags'] = 'always';
  assert.ok((await fetch(repo, 'origin')).ok);
  assert.equal(sh(dir, 'git tag -l').trim(), 'private-tag\nupstream');
  config['fetch.tags'] = 'auto';
  assert.ok((await fetch(repo, 'origin')).ok);
  assert.ok(sh(dir, 'git tag -l private-tag'));
  config['fetch.tags'] = 'sync';
  assert.ok((await fetch(repo, 'origin')).ok);
  assert.equal(sh(dir, 'git tag -l').trim(), 'upstream');
  repo.dispose();
});

test('Cherry-pick adds a source trailer only for a protected remote source', async () => {
  const { repo, dir, localHead, ctx } = await setup();
  sh(dir, 'git push -q origin HEAD:refs/heads/main');
  fs.writeFileSync(path.join(dir, 'unpublished'), 'another change');
  sh(dir, 'git add unpublished');
  sh(dir, 'git commit -qm unpublished');
  const unpublished = sh(dir, 'git rev-parse HEAD').trim();
  sh(dir, 'git checkout -qb destination HEAD~2');
  await repo.refresh();
  await cherryPickCommand(ctx, { root: dir, hashes: [localHead, unpublished] });
  assert.ok(sh(dir, 'git log -1 --format=%B HEAD~1').includes('cherry picked from commit ' + localHead));
  assert.equal(sh(dir, 'git log -1 --format=%B').trim(), 'unpublished');
  repo.dispose();
});

// Independent branches make it possible to select published, unpublished, then published commits.
async function groupedPicks(conflictFirst: boolean) {
  const { repo, dir, ctx, localHead } = await setup();
  const git = (cmd: string) => sh(dir, 'git ' + cmd).trim();
  git('checkout -qb middle HEAD~1');
  const middle = ['g', 'h'].map(name => {
    fs.writeFileSync(path.join(dir, name), 'incoming\n');
    git('add ' + name);
    git('commit -qm middle-' + name);
    return git('rev-parse HEAD');
  });
  git('checkout -qb published master');
  fs.writeFileSync(path.join(dir, 'last'), 'published\n');
  git('add last');
  git('commit -qm last');
  git('update-ref refs/remotes/origin/main HEAD');
  const last = git('rev-parse HEAD');
  git('checkout -qb destination master~1');
  for (const name of conflictFirst ? ['f.txt', 'g', 'h'] : ['g', 'h']) fs.writeFileSync(path.join(dir, name), 'destination\n');
  git('add -A');
  git('commit -qm destination');
  const start = git('rev-parse HEAD');
  await repo.refresh();
  const arg = { root: dir };
  const subjects = () => git(`log --reverse --format=%s ${start}..HEAD`).split('\n').filter(Boolean);
  const successes = () => messages.filter(text => /successful/.test(text)).length;
  const resolve = async (name: string) => {
    fs.writeFileSync(path.join(dir, name), 'resolved\n');
    git('add ' + name);
    await repo.refresh();
    await continueCommand(ctx, arg);
  };
  await cherryPickCommand(ctx, { ...arg, hashes: [localHead, ...middle, last] });
  assert.equal(repo.detectOperation(), 'cherry-pick');
  assert.equal(successes(), 0);
  assert.equal(git('rev-parse CHERRY_PICK_HEAD'), conflictFirst ? localHead : middle[0]);
  return { repo, ctx, arg, git, subjects, successes, resolve, middle, last, localHead };
}

for (const first of [true, false]) {
  test(`commit panel cannot consume a grouped Cherry-pick at the ${first ? 'first' : 'middle'} conflict`, async t => {
    const f = await groupedPicks(first);
    t.after(() => f.repo.dispose());
    const ctx = viewCtx(f.repo, []);
    Object.assign(ctx.extension, { workspaceState: f.ctx.extension.workspaceState });
    const view = new CommitView(ctx);
    const name = first ? 'f.txt' : 'g';
    fs.writeFileSync(path.join(f.repo.root, name), 'resolved\n');
    f.git('add ' + name);
    await f.repo.refresh();
    const before = f.git('rev-parse HEAD CHERRY_PICK_HEAD :' + name);
    const commands: string[] = [];
    t.mock.method(vscode.commands, 'executeCommand', async (id: string) => { commands.push(id); });
    let checks = 0;
    setCommitCheckApi({ workspace: { getConfiguration: () => { checks++; return { get: () => false }; } } } as unknown as typeof vscode);
    t.after(() => setCommitCheckApi(vscode));
    for (const staging of [false, true]) {
      config.stagingArea = staging;
      const state = view.buildState();
      const key = staging ? state.staged.find(c => c.path === name)!.inclusionKey : f.repo.root + '\0' + name;
      for (const push of [false, true]) {
        const result = await view.commit({ message: 'resolved', keys: [key], push, amend: false, staging });
        assert.equal(result.ok, false);
        assert.match(result.error ?? '', /Continue Cherry-Pick/);
        assert.equal(f.git('rev-parse HEAD CHERRY_PICK_HEAD :' + name), before);
      }
    }
    assert.equal(checks, 0);
    assert.ok(!commands.includes('ideagittool.push'));
    assert.equal(await doPush(ctx, f.repo, { remote: 'origin', source: 'destination', target: 'pending' }, true), false);
    assert.equal(f.git('ls-remote origin refs/heads/pending'), '');
    await continueCommand(ctx, f.arg);
    if (first) await f.resolve('g');
    await f.resolve('h');
    assert.deepEqual(f.subjects(), ['change', 'middle-g', 'middle-h', 'last']);
    assert.equal(f.successes(), 1);
  });
}

test('grouped Cherry-pick continues the first conflict, skips in the middle and resumes after the Git sequencer', async t => {
  const f = await groupedPicks(true);
  t.after(() => f.repo.dispose());
  await f.resolve('f.txt');
  assert.deepEqual(f.subjects(), ['change']);
  assert.equal(f.git('rev-parse CHERRY_PICK_HEAD'), f.middle[0]);
  assert.equal(f.successes(), 0);
  await skipCommand(f.ctx, f.arg);
  assert.equal(f.git('rev-parse CHERRY_PICK_HEAD'), f.middle[1]);
  assert.equal(f.successes(), 0);
  await f.resolve('h');
  assert.deepEqual(f.subjects(), ['change', 'middle-h', 'last']);
  assert.ok(f.git('log -1 --format=%B HEAD~2').includes('cherry picked from commit ' + f.localHead));
  assert.equal(f.git('log -1 --format=%B HEAD~1'), 'middle-h');
  assert.ok(f.git('log -1 --format=%B').includes('cherry picked from commit ' + f.last));
  assert.equal(f.successes(), 1);
  assert.equal(f.repo.detectOperation(), 'none');
  assert.deepEqual(f.ctx.extension.workspaceState.keys(), []);
});

test('grouped Cherry-pick skips the first conflict and the end of the middle group without replay', async t => {
  const f = await groupedPicks(true);
  t.after(() => f.repo.dispose());
  await skipCommand(f.ctx, f.arg);
  assert.equal(f.git('rev-parse CHERRY_PICK_HEAD'), f.middle[0]);
  await f.resolve('g');
  assert.equal(f.git('rev-parse CHERRY_PICK_HEAD'), f.middle[1]);
  assert.equal(f.successes(), 0);
  await skipCommand(f.ctx, f.arg);
  assert.deepEqual(f.subjects(), ['middle-g', 'last']);
  assert.equal(f.successes(), 1);
});

for (const first of [true, false]) {
  test(`grouped Cherry-pick abort clears the queue at the ${first ? 'first' : 'middle'} group`, async t => {
    const f = await groupedPicks(first);
    t.after(() => f.repo.dispose());
    t.mock.method(vscode.window, 'showWarningMessage', async () => 'Abort');
    await abortCommand(f.ctx, f.arg);
    assert.deepEqual(f.subjects(), first ? [] : ['change']);
    assert.equal(f.repo.detectOperation(), 'none');
    assert.equal(f.successes(), 0);
    assert.deepEqual(f.ctx.extension.workspaceState.keys(), []);
  });
}

test('an unrelated cherry-pick cannot inherit a queue after an external abort', async t => {
  const f = await groupedPicks(true);
  t.after(() => f.repo.dispose());
  f.git('cherry-pick --abort');
  assert.throws(() => f.git('cherry-pick ' + f.middle[0]));
  await f.resolve('g');
  assert.deepEqual(f.subjects(), ['middle-g']);
  assert.deepEqual(f.ctx.extension.workspaceState.keys(), []);
});

test('a gap in selected commits exposes separate ranges for the same file', async () => {
  const { repo, dir, localHead } = await setup();
  for (const text of ['unselected', 'selected']) {
    fs.appendFileSync(path.join(dir, 'f.txt'), text + '\n');
    sh(dir, 'git commit -qam ' + text);
  }
  const tip = sh(dir, 'git rev-parse HEAD').trim();
  const result = await pushChanges(repo, [tip, localHead]);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].ranges?.map(c => [c.before, c.hash]), [[localHead + '^', localHead], [tip + '^', tip]]);
  repo.dispose();
});

test('global commit selects the active changelist while file commands retain their explicit selection', async () => {
  const { repo, dir } = await setup();
  fs.appendFileSync(path.join(dir, 'f.txt'), 'active');
  fs.writeFileSync(path.join(dir, 'g.txt'), 'other');
  sh(dir, 'git add g.txt');
  await repo.refresh();
  const view = new CommitView(viewCtx(repo, []));
  const other = view.changelists.add('Other', '', false);
  view.buildState();
  view.changelists.move([dir + '\0g.txt'], other);
  await view.openCommit();
  assert.deepEqual(view.buildState().included, [dir + '\0f.txt']);
  await view.commitFiles([dir + '\0g.txt']);
  await view.openCommit();
  assert.deepEqual(view.buildState().included, [dir + '\0g.txt']);
  config.stagingArea = true;
  view.buildState();
  config.stagingArea = false;
  assert.deepEqual(view.buildState().changelists.find(l => l.id === other)?.files, [dir + '\0g.txt']);
  repo.dispose();
});

test('detached HEAD warning cancellation stops the commit before Git is changed', async () => {
  const { repo, dir, localHead } = await setup();
  sh(dir, 'git checkout -q --detach HEAD');
  fs.appendFileSync(path.join(dir, 'f.txt'), 'pending');
  await repo.refresh();
  const view = new CommitView(viewCtx(repo, []));
  view.buildState();
  const request = { amend: false, push: false, message: 'detached', keys: [dir + '\0f.txt'] };
  assert.equal((await view.commit(request)).ok, false);
  assert.equal(sh(dir, 'git rev-parse HEAD').trim(), localHead);
  config.warnDetached = false;
  assert.equal((await view.commit(request)).ok, true);
  assert.equal(sh(dir, 'git log -1 --format=%s').trim(), 'detached');
  repo.dispose();
});

test('push preview distinguishes the configured identity from other contributors', async () => {
  const { repo, dir } = await setup();
  sh(dir, 'git commit --allow-empty -qm author --author="Other <other@example.invalid>"');
  const result = await outgoingCommits(repo, 'master', 'origin', 'master');
  assert.deepEqual(result.commits.map(c => c.otherAuthor), [true, false]);
  repo.dispose();
});

test('gutter stages only the clicked chunk and unstage leaves the work tree intact', async t => {
  const { repo, dir } = await setup();
  t.after(() => repo.dispose());
  config.stagingArea = true;
  const file = path.join(dir, 'f.txt');
  const { view, edit } = registerLineCommand(repo);
  const base = 'one\n2\n3\n4\n5\n6\n7\n8\n9\nten\n';
  fs.writeFileSync(file, base);
  sh(dir, 'git commit -qam lines');
  const local = base.replace('one', 'first').replace('ten', 'last');
  fs.writeFileSync(file, local);
  await edit({ uri: vscode.Uri.file(file), lineNumber: 1 });
  assert.equal(sh(dir, 'git show :f.txt'), base.replace('one', 'first'));
  const key = dir + '\0f.txt';
  const state = await view.chunkEditor(key);
  await view.stageChunk(key, state.chunks[0].id);
  assert.equal(sh(dir, 'git show :f.txt'), local);
  await view.unstageChunk(key, (await view.chunkEditor(key)).staged[0].id);
  assert.equal(sh(dir, 'git show :f.txt'), base.replace('ten', 'last'));
  assert.equal(fs.readFileSync(file, 'utf8'), local);
});

test('MM rows preview different sides and only an explicit index key can commit B', async t => {
  const { repo, dir } = await setup();
  t.after(() => repo.dispose());
  config.stagingArea = true;
  const file = path.join(dir, 'f.txt');
  fs.writeFileSync(file, 'B');
  fs.writeFileSync(path.join(dir, 'other'), 'unselected');
  sh(dir, 'git add f.txt other');
  fs.writeFileSync(file, 'C');
  await repo.refresh();
  const view = new CommitView(viewCtx(repo, []));
  const state = view.buildState();
  const index = state.staged.find(f => f.path === 'f.txt')!;
  const local = state.changelists.flatMap(l => l.changes).find(f => f.path === 'f.txt')!;
  const key = index.inclusionKey;
  const localKey = dir + '\0f.txt';
  assert.equal(diffPreviewKey([{ data: { kind: 'file', change: index } }]), key);
  assert.equal(diffPreviewKey([{ data: { kind: 'file', change: local } }]), localKey);
  view.changelists.setIncludedExactly([localKey, key]);
  assert.deepEqual(view.buildState().included, [key]);
  const diffs: string[][] = [];
  t.mock.method(vscode.Uri, 'file', (p: string) => ({ fsPath: p, with: (o: unknown) => o }));
  t.mock.method(vscode.commands, 'executeCommand', (id: string, ...uris: vscode.Uri[]) => {
    if (id === 'vscode.diff') diffs.push(uris.slice(0, 2).map(u => u.query ? JSON.parse(u.query).ref : 'WORKTREE'));
  });
  await view.previewDiff(key);
  await view.showDiff([localKey]);
  assert.deepEqual(diffs, [['HEAD', ':0'], [':0', 'WORKTREE']]);
  const request = { message: 'index', staging: true, amend: false, push: false };
  assert.equal((await view.commit({ ...request, keys: [localKey] })).ok, false);
  assert.equal((await view.commit({ ...request, keys: [key] })).ok, true);
  assert.equal(sh(dir, 'git show HEAD:f.txt'), 'B');
  assert.equal(fs.readFileSync(file, 'utf8'), 'C');
  assert.equal(sh(dir, 'git diff --cached --name-only').trim(), 'other');
});

for (const messageOnly of [false, true]) {
  test(`staging Amend of an older commit preserves both versions of unselected changes (${messageOnly ? 'message only' : 'selected index'})`, async t => {
    const { repo, dir, localHead } = await setup();
    t.after(() => repo.dispose());
    config.stagingArea = true;
    sh(dir, 'echo later > another.txt && git add another.txt && git commit -qm later');
    const file = path.join(dir, 'f.txt');
    fs.writeFileSync(file, 'B');
    fs.writeFileSync(path.join(dir, 'another.txt'), 'also staged');
    sh(dir, 'git add f.txt another.txt');
    fs.writeFileSync(file, 'C');
    fs.writeFileSync(path.join(dir, 'another.txt'), 'also local');
    await repo.refresh();
    const view = new CommitView(viewCtx(repo, []));
    const key = view.buildState().staged.find(c => c.path === 'f.txt')!.inclusionKey;
    const result = await view.commit({
      message: 'revised', staging: true, amend: true, amendHash: localHead, amendRoot: dir,
      expectedHeads: { [dir]: repo.info.headHash }, push: false, keys: messageOnly ? [] : [key],
    });
    assert.equal(result.ok, true, JSON.stringify(messages));
    assert.equal(sh(dir, 'git log -2 --format=%s'), 'later\nrevised\n');
    assert.equal(sh(dir, 'git show HEAD~:f.txt'), messageOnly ? 'change\n' : 'B');
    assert.equal(sh(dir, 'git show :f.txt'), 'B');
    assert.equal(fs.readFileSync(file, 'utf8'), 'C');
    assert.equal(sh(dir, 'git show HEAD:another.txt'), 'later\n');
    assert.equal(sh(dir, 'git show :another.txt'), 'also staged');
    assert.equal(fs.readFileSync(path.join(dir, 'another.txt'), 'utf8'), 'also local');
    assert.equal(sh(dir, 'git stash list'), '');
  });
}

for (const action of ['continue', 'skip', 'abort']) {
  test(`older Amend conflict offers indexed recovery after ${action}`, async t => {
    const { repo, dir, localHead } = await setup();
    t.after(() => repo.dispose());
    config.stagingArea = true;
    sh(dir, 'echo later > f.txt && echo original > other && git add -A && git commit -qm later');
    const extra = action === 'skip' ? sh(dir, 'echo unrelated > other && git stash create').trim() : undefined;
    sh(dir, 'echo revised > f.txt && echo staged > other && git add f.txt other && echo local > other');
    await repo.refresh();
    const ctx = viewCtx(repo, []);
    const view = new CommitView(ctx);
    const key = view.buildState().staged.find(c => c.path === 'f.txt')!.inclusionKey;
    const warnings: string[] = [], commands: string[] = [];
    t.mock.method(vscode.commands, 'executeCommand', async (id: string) => { commands.push(id); });
    t.mock.method(vscode.window, 'showWarningMessage', async (message: string, ...choices: unknown[]) => {
      warnings.push(message);
      if (choices.includes('Restore with Index')) return 'Restore with Index';
      if (choices.includes('View saved changes…')) return 'View saved changes…';
      if (choices.includes('Abort')) return 'Abort';
    });
    const result = await view.commit({ message: 'revised', staging: true, amend: true, amendHash: localHead,
      amendRoot: dir, expectedHeads: { [dir]: repo.info.headHash }, push: true, keys: [key] });
    assert.equal(result.ok, false);
    assert.equal(repo.detectOperation(), 'rebase');
    assert.ok(commands.includes('ideagittool.resolveConflicts'));
    assert.ok(commands.includes('ideagittool.showStashes'));
    assert.ok(!commands.includes('ideagittool.push'));
    const stash = sh(dir, 'git rev-parse refs/stash').trim();
    assert.ok(warnings.some(m => m.includes(stash.slice(0, 8)) && m.includes('--index')), JSON.stringify(warnings));
    assert.equal(sh(dir, 'git show stash^2:other'), 'staged\n');
    assert.equal(sh(dir, 'git show stash:other'), 'local\n');
    if (action === 'abort') await abortCommand(ctx, { root: dir });
    else if (action === 'skip') {
      // A newer stash must not change which saved index is offered for recovery.
      assert.ok(extra);
      sh(dir, `git stash store -m newer ${extra}`);
      assert.equal(sh(dir, 'git rev-parse refs/stash').trim(), extra);
      await skipCommand(ctx, { root: dir });
    } else {
      for (let i = 0; i < 2 && repo.detectOperation() === 'rebase'; i++) {
        sh(dir, `echo resolved-${i} > f.txt && git add f.txt`);
        await repo.refresh();
        await continueCommand(ctx, { root: dir });
      }
    }
    assert.equal(repo.detectOperation(), 'none');
    assert.equal(sh(dir, 'git show :other'), 'staged\n');
    assert.equal(fs.readFileSync(path.join(dir, 'other'), 'utf8'), 'local\n');
    assert.equal(sh(dir, 'git rev-parse refs/stash').trim(), extra ?? stash);
    assert.ok(sh(dir, 'git stash list --format=%H').trim().split('\n').includes(stash), 'apply keeps the recovery copy');
    assert.ok(!commands.includes('ideagittool.push'));
  });
}

/** Inspect the host payload and simulate closing the panel or submitting a dialog response. */
function captureDialogs(t: import('node:test').TestContext, response?: unknown) {
  initWebviewHost({ extensionUri: vscode.Uri.file('/extension') } as vscode.ExtensionContext);
  const payloads: { kind: string; props: any }[] = [];
  t.mock.method(vscode.window, 'createWebviewPanel', () => {
    let receive: (message: unknown) => void;
    let dispose: () => void;
    const webview = {
      html: '', asWebviewUri: (uri: vscode.Uri) => uri, postMessage() {},
      onDidReceiveMessage(listener: typeof receive) { receive = listener; },
    };
    return {
      webview, dispose() { dispose(); },
      onDidDispose(close: () => void) {
        dispose = close;
        const boot = JSON.parse(/id="boot">(.*?)<\/script>/.exec(webview.html)![1]);
        payloads.push(boot.initial);
        queueMicrotask(response === undefined ? close : () => receive({ type: 'req', id: 1, method: 'submit', params: response }));
      },
    };
  });
  return payloads;
}

test('Update Project and Smart Checkout preserve index and local content with the default policy', async t => {
  const { repo, dir, base, remote, ctx } = await setup();
  t.after(() => repo.dispose());
  const other = path.join(base, 'other');
  sh(base, `git clone -q "${remote}" "${other}"`);
  const lines = '1\n2\n3\n4\n5\n6\n7\n8\n9\n';
  fs.writeFileSync(path.join(other, 'incoming'), lines);
  sh(other, 'git add incoming && git commit -qm incoming && git push -q');
  sh(dir, 'echo staged > f.txt && git add f.txt && echo local > f.txt && echo untracked > keep');
  const verify = () => {
    assert.equal(sh(dir, 'git show HEAD:f.txt'), 'change\n');
    assert.equal(sh(dir, 'git show :f.txt'), 'staged\n');
    assert.equal(fs.readFileSync(path.join(dir, 'f.txt'), 'utf8'), 'local\n');
    assert.equal(fs.readFileSync(path.join(dir, 'keep'), 'utf8'), 'untracked\n');
    assert.equal(sh(dir, 'git stash list'), '');
  };
  config['update.showInfo'] = false;
  await updateProjectCommand(ctx, { root: dir, method: 'rebase' });
  assert.equal(sh(dir, 'git show HEAD:incoming'), lines);
  verify();

  // Checkout would overwrite the unstaged edit. The dialog must offer an index-preserving retry.
  sh(dir, 'git checkout -qb destination');
  const file = path.join(dir, 'incoming');
  fs.writeFileSync(file, lines.replace('9', 'remote'));
  sh(dir, 'git commit -qm destination --only incoming && git checkout -q master');
  fs.writeFileSync(file, lines.replace('1', 'mine'));
  const dialogs = captureDialogs(t, { button: 'smart' });
  const hash = sh(dir, 'git rev-parse destination').trim();
  await checkoutRevisionCommand(ctx, { root: dir, hash });
  assert.deepEqual(dialogs.map(d => [d.kind, d.props.method]), [['ops.smartOperation', 'stash']]);
  assert.equal(sh(dir, 'git rev-parse HEAD').trim(), hash);
  assert.equal(fs.readFileSync(file, 'utf8'), lines.replace('1', 'mine').replace('9', 'remote'));
  verify();
});

test('Define remote is a stable state independent of the translated problem text', async t => {
  const { repo, dir, ctx } = await setup();
  t.after(() => { repo.dispose(); setTranslationBundle(undefined); });
  setTranslationBundle({ 'Define remote': 'Same', 'Cannot push (detached HEAD)': 'Same' });
  const dialogs = captureDialogs(t);
  // Represent a workspace without remotes without changing the repository on disk.
  repo.remotes = [];
  repo.refs = repo.refs.filter(r => r.type !== 'remote');
  repo.info.upstream = undefined;
  for (const r of repo.refs) r.upstream = undefined;
  await pushCommand(ctx, { root: dir });
  assert.equal(dialogs[0].props.repos[0].needsRemote, true);
  repo.info.branch = undefined;
  await pushCommand(ctx, { root: dir });
  assert.equal(dialogs[1].props.repos[0].needsRemote, false);
  assert.equal(dialogs[1].props.repos[0].problem, 'Same');
});

test('manual shelf includes untracked and mixed selections but automatic shelf remains tracked only', async t => {
  const { repo, dir } = await setup();
  t.after(() => repo.dispose());
  const ctx = viewCtx(repo, []);
  const view = new CommitView(ctx);
  fs.writeFileSync(path.join(dir, 'f.txt'), 'tracked');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'new');
  fs.writeFileSync(path.join(dir, '.gitignore'), '*.ignored\n');
  fs.writeFileSync(path.join(dir, 'private.ignored'), 'excluded');
  await repo.refresh();
  const state = view.buildState();
  const key = (name: string) => dir + '\0' + name;
  assert.ok(state.unversioned.some(c => c.path === 'new.txt'));
  const selections: string[][] = [];
  t.mock.method(view.shelf, 'shelve', async (_repo: Repository, files: { path: string }[]) => {
    selections.push(files.map(c => c.path).sort());
    return { id: 'item' };
  });
  const dialogs = captureDialogs(t);
  await view.shelveDialog([key('new.txt'), key('f.txt'), key('private.ignored')]);
  assert.deepEqual(dialogs[0].props.selected.sort(), [key('f.txt'), key('new.txt')]);
  assert.deepEqual(dialogs[0].props.files.map((c: { path: string }) => c.path).sort(), ['.gitignore', 'f.txt', 'new.txt']);
  await view.shelveSilently([key('new.txt')]);
  await view.shelveSilently([key('new.txt'), key('f.txt'), key('private.ignored')]);
  await view.shelveAll(dir, 'automatic');
  assert.deepEqual(selections, [['new.txt'], ['f.txt', 'new.txt'], ['f.txt']]);
});

test('an unavailable custom shelf does not prevent CommitView activation or reset the configured path', async t => {
  const { repo } = await setup();
  t.after(() => repo.dispose());
  const ctx = viewCtx(repo, []);
  const missing = path.join(tmp(), 'offline-volume');
  await ctx.extension.workspaceState.update('ideagittool.shelfStorage', missing);
  const view = new CommitView(ctx);
  assert.ok(view.shelf.error);
  assert.equal(view.buildState().repos.length, 1);
  assert.equal(ctx.extension.workspaceState.get('ideagittool.shelfStorage'), missing);
  assert.equal(fs.existsSync(missing), false);
  const next = tmp();
  await view.shelf.relocate(vscode.Uri.file(next), folder => ctx.extension.workspaceState.update('ideagittool.shelfStorage', folder));
  assert.equal(ctx.extension.workspaceState.get('ideagittool.shelfStorage'), next);
  assert.equal(view.shelf.error, undefined);
});

test('config documents use untitled only for missing files and propagate access failures', async t => {
  const file = { scheme: 'file', with: (patch: object) => ({ ...file, ...patch }) } as vscode.Uri;
  const shown: string[] = [];
  const original = vscode.window.showTextDocument;
  t.after(() => Object.assign(vscode.window, { showTextDocument: original }));
  Object.assign(vscode.window, { showTextDocument: (uri: vscode.Uri) => shown.push(uri.scheme) });
  let error: Error | undefined;
  t.mock.method(vscode.workspace.fs, 'stat', async () => { if (error) throw error; });
  await openConfigDocument(file);
  error = vscode.FileSystemError.FileNotFound();
  await openConfigDocument(file);
  error = vscode.FileSystemError.NoPermissions();
  await assert.rejects(openConfigDocument(file), error);
  assert.deepEqual(shown, ['file', 'untitled']);
});

for (const [action, reverse] of [['pushSelected', false], ['pushSelected', true], ['addToRemote', true]] as const) {
  const label = action === 'pushSelected' ? 'Push Selected Commits' : 'Add Commits to Remote Branch';
  test(`${label} replays parents first from ${reverse ? 'reverse' : 'normal'} command log`, async t => {
    const { repo, dir, base, remote } = await setup();
    const other = path.join(base, 'other');
    sh(base, `git clone -q "${remote}" "${other}"`);
    sh(other, 'echo remote > remote.txt && git add remote.txt && git commit -qm remote && git push -q');
    const target = action === 'addToRemote' ? 'release' : 'master';
    if (action === 'addToRemote') {
      sh(remote, 'git branch release master');
      sh(dir, 'git fetch -q origin release:refs/remotes/origin/release');
      t.mock.method(vscode.window, 'showQuickPick', async (items: vscode.QuickPickItem[]) => items.find(item => item.label === 'origin/release'));
    }
    sh(dir, 'echo L1 > feature && git add feature && git commit -qm L1');
    const parent = sh(dir, 'git rev-parse HEAD').trim();
    sh(dir, 'echo omit > omit && git add omit && git commit -qm omit');
    sh(dir, 'echo L2 > feature && git commit -qam L2');
    const child = sh(dir, 'git rev-parse HEAD').trim();
    await repo.refresh();
    const command = reverse ? 'git log --reverse -3 HEAD' : 'git log -3 HEAD';
    const tab = new LogTab(viewCtx(repo, []), repo, { root: dir, mode: 'log', filters: { ...EMPTY_FILTERS, command }, options: { sort: 'date', firstParent: false } });
    t.after(() => { tab.dispose(); repo.dispose(); });
    await tab.start();
    assert.equal(tab['model'].indexOf(parent), reverse ? 0 : 2);
    assert.equal(tab['model'].indexOf(child), reverse ? 2 : 0);
    t.mock.method(vscode.window, 'showInformationMessage', async (_msg: string, opts?: { detail?: string }) => opts?.detail ? 'Push' : undefined);
    await tab['commitAction'](action, [child, parent]);
    assert.equal(sh(remote, `git log --format=%s ${target}`), 'L2\nL1\nremote\nbase\n', JSON.stringify(messages));
    assert.equal(sh(remote, `git show ${target}:feature`), 'L2\n');
    assert.equal(sh(remote, `git show ${target}:remote.txt`), 'remote\n');
    assert.equal(sh(remote, `git ls-tree --name-only ${target} omit`), '');
    if (action === 'addToRemote') assert.equal(sh(remote, 'git log -1 --format=%s master').trim(), 'remote');
    assert.equal(sh(dir, 'git rev-parse HEAD').trim(), child);
  });
}

test('Push Selected Commits previews only the selected commits on the fetched remote branch', async t => {
  const { repo, dir, base, remote, localHead } = await setup();
  const other = path.join(base, 'other');
  sh(base, `git clone -q "${remote}" "${other}"`);
  sh(other, 'echo remote > remote.txt && git add remote.txt && git commit -qm remote && git push -q');
  sh(dir, 'echo omit > omit.txt && git add omit.txt && git commit -qm omit');
  sh(dir, 'echo last > last.txt && git add last.txt && git commit -qm last');
  const head = sh(dir, 'git rev-parse HEAD').trim();
  await repo.refresh();
  const tab = new LogTab(viewCtx(repo, []), repo, { root: dir, mode: 'log', filters: EMPTY_FILTERS, options: { sort: 'topo', firstParent: false } });
  t.after(() => { tab.dispose(); repo.dispose(); });
  await tab.start();
  let detail = '';
  t.mock.method(vscode.window, 'showInformationMessage', async (_msg: string, opts?: { detail?: string }) => {
    if (opts?.detail) { detail = opts.detail; return 'Push'; }
  });
  await tab['commitAction']('pushSelected', [head, localHead]);
  assert.match(detail, / last\n.* change/);
  assert.doesNotMatch(detail, / omit/);
  assert.deepEqual(sh(remote, 'git log --format=%s').trim().split('\n'), ['last', 'change', 'remote', 'base']);
  assert.equal(sh(dir, 'git rev-parse HEAD').trim(), head);
});


test('a staged deletion and a recreated untracked file keep separate unstage targets', async t => {
  const { repo, dir } = await setup();
  t.after(() => repo.dispose());
  config.stagingArea = true;
  sh(dir, 'git rm --cached -q f.txt');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'replacement');
  await repo.refresh();
  const view = new CommitView(viewCtx(repo, []));
  const state = view.buildState();
  assert.equal(state.staged[0].status, 'D');
  assert.equal(state.unversioned[0].path, 'f.txt');
  await view.unstageFiles([state.staged[0].inclusionKey]);
  assert.equal(sh(dir, 'git show :f.txt'), 'change\n');
  assert.equal(fs.readFileSync(path.join(dir, 'f.txt'), 'utf8'), 'replacement');
});
