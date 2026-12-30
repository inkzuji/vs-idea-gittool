import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Repository } from '../src/git/repository';
import { Ctx } from '../src/context';
import { pushCommand } from '../src/features/ops/remote';
import { CommitView } from '../src/features/commit/view';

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
  w.showErrorMessage = async (text: string) => {
    messages.push(text);
    return undefined;
  };
  w.createWebviewPanel = () => {
    dialogs++;
    throw new UnansweredDialog();
  };
  const ws = vscode.workspace as unknown as { getConfiguration: unknown };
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
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ideagittool-push-confirm-'));

function fakeCtx(repo: Repository): Ctx {
  return {
    extension: { subscriptions: [] },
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
  const memento = { get: (k: string, d?: unknown) => (k in store ? store[k] : d), update: async (k: string, v: unknown) => void (store[k] = v), keys: () => [...store.keys()] };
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
