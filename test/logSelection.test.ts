import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { changeKey, changeRevisions, hashesForRoot, matchesPaths, selectedFiles } from '../src/webview/log/changeSelection';
import { LogTab } from '../src/features/log/logTab';
import { EMPTY_FILTERS } from '../src/features/log/filters';
import { logKey } from '../src/shared/logIdentity';
import type { Ctx } from '../src/context';
import type { Repository } from '../src/git/repository';
import type { Change } from '../src/shared/types';

const file = (path: string, root = '/repo'): Change => ({ root, path, status: 'M' });
const leaf = (change: Change) => ({ key: changeKey(change), label: change.path, data: { change } });

test('file actions take exactly the selected visible leaves, including overlapping folder selections', () => {
  const a = file('src/a.ts'), b = file('src/b.ts'), c = file('c.ts');
  const tree = [{ key: 'src', label: 'src', children: [leaf(a), leaf(b)] }, leaf(c)];
  assert.deepEqual(selectedFiles(tree, new Set()), []);
  assert.deepEqual(selectedFiles(tree, new Set([changeKey(b)])), [b]);
  assert.deepEqual(selectedFiles(tree, new Set(['src', changeKey(a)])), [a, b]);
  assert.deepEqual(selectedFiles(tree, new Set([changeKey(b), changeKey(c)])), [b, c]);
  assert.deepEqual(selectedFiles([leaf(a)], new Set([changeKey(b)])), []);
});

test('file actions include unindexed single-root rows and only the matching multi-root rows', () => {
  const repos = [{ root: '/a' }, { root: '/b' }];
  assert.deepEqual(hashesForRoot([{ h: 'one' }], repos, '/a', '/a'), ['one']);
  const rows = [{ r: 1, h: 'b' }, { r: 0, h: 'a' }, { r: 7, h: 'unknown' }];
  assert.deepEqual(hashesForRoot(rows, repos, '/a', '/a'), ['a']);
  assert.deepEqual(hashesForRoot(rows, repos, '/a', '/b'), ['b']);
});

test('affected paths respect directory boundaries, renames and the selected repository', () => {
  const renamed = { ...file('dst/a.ts'), oldPath: 'src/a.ts' };
  assert.ok(matchesPaths(renamed, ['src'], '/repo'));
  assert.ok(matchesPaths(renamed, ['/repo/dst'], '/else'));
  assert.ok(!matchesPaths(renamed, ['src'], '/else'));
  assert.ok(!matchesPaths(file('src2/a.ts'), ['src'], '/repo'));
  assert.ok(!matchesPaths(file('dst/a.ts', '/another'), ['/repo/dst'], '/repo'));
});

test('same names across roots or parents stay distinct and stale or mixed actions are rejected', () => {
  const a = file('a.ts'), b = file('a.ts', '/b'), second = file('a.ts');
  const details = { details: [], changes: [a, b], left: 'a0', right: 'a1', revs: { '/repo': { left: 'a0', right: 'a1' }, '/b': { left: 'b0', right: 'b1' } } };
  assert.notEqual(changeKey(a), changeKey(b));
  assert.notEqual(changeKey(a, 'p1'), changeKey(second, 'p2'));
  assert.deepEqual(changeRevisions(details, [b]), details.revs['/b']);
  assert.equal(changeRevisions(details, []), undefined);
  assert.equal(changeRevisions(details, [{ ...a }]), undefined);
  assert.equal(changeRevisions(details, [a, b]), undefined);
  const merge = { ...details, toParents: [{ parent: 'p1', changes: [a] }, { parent: 'p2', changes: [second] }] };
  assert.deepEqual(changeRevisions(merge, [second]), { left: 'p2', right: 'a1' });
  assert.equal(changeRevisions(merge, [a, second]), undefined);
});

test('log host rejects stale roots and keeps Get, remove and patch paths literal', async t => {
  const calls: string[][] = [];
  const repo = { root: '/repo', refresh: async () => {}, exec: async (args: string[]) => { calls.push(args); return { stdout: '' }; } } as unknown as Repository;
  const ctx = { repos: { onDidChangeRepository() {}, onDidChangeRepositories() {} } } as unknown as Ctx;
  const tab = new LogTab(ctx, repo, { root: repo.root, mode: 'log', filters: EMPTY_FILTERS, options: { sort: 'date', firstParent: false } });
  t.after(() => tab.dispose());
  t.mock.method(vscode.window, 'showWarningMessage', async () => 'Get');
  const act = (id: string, files: Change[]) => tab['changeAction'](id, files, 'left', 'right', ['right']);
  const a = file('[id].ts'), b = file('i.ts', '/other');
  await act('revertSelected', []);
  await assert.rejects(act('get', [a, b]), /one repository/);
  await assert.rejects(act('applySelected', [b]), /one repository/);
  assert.deepEqual(calls, []);
  await act('get', [a, { ...file('*.txt'), status: 'D' }]);
  await act('revertSelected', [a]);
  await act('applySelected', [a]);
  assert.deepEqual(calls.map(args => [args[0], args[1], args.at(-1)]), [
    ['--literal-pathspecs', 'checkout', '[id].ts'], ['--literal-pathspecs', 'rm', '*.txt'],
    ['--literal-pathspecs', 'diff', '[id].ts'], ['--literal-pathspecs', 'diff', '[id].ts'],
  ]);
});

test('two repositories that share a history keep separate rows, selections and targets', async t => {
  const { execFileSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { Repository } = await import('../src/git/repository');
  const { LogModel } = await import('../src/features/log/model');
  // One repository and its clone: both contain exactly the same commit hash.
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'igt-roots-')));
  const env = { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };
  const gitIn = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' }).trim();
  const origin = path.join(base, 'origin'), clone = path.join(base, 'clone');
  fs.mkdirSync(origin);
  gitIn(origin, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(origin, 'f.txt'), 'one\n');
  gitIn(origin, 'add', '-A');
  gitIn(origin, 'commit', '-qm', 'one');
  gitIn(origin, 'clone', '-q', origin, clone);
  const head = gitIn(origin, 'rev-parse', 'HEAD');
  assert.equal(gitIn(clone, 'rev-parse', 'HEAD'), head, 'the clones share the commit hash');

  const a = new Repository(origin, path.join(origin, '.git'), path.join(origin, '.git'));
  const b = new Repository(clone, path.join(clone, '.git'), path.join(clone, '.git'));
  t.after(() => { a.dispose(); b.dispose(); });
  await Promise.all([a.refresh(), b.refresh()]);

  // A tab owns one model, and its commands act on what that model has loaded.
  const ctx = { repos: { repositories: [a, b], get: (root: string) => [a, b].find(r => r.root === root), onDidChangeRepository() {}, onDidChangeRepositories() {} } } as unknown as Ctx;
  const tab = new LogTab(ctx, a, { root: origin, mode: 'log', multi: true, filters: EMPTY_FILTERS, options: { sort: 'date', firstParent: false } });
  t.after(() => tab.dispose());
  const model = (tab as unknown as { model: LogModel }).model;
  await model.reset(EMPTY_FILTERS, { sort: 'date', firstParent: false });

  assert.equal(model.rows.length, 2, 'the same commit in two repositories is two rows');
  assert.deepEqual(model.rows.map(r => r.commit.root), [origin, clone]);
  // Rows keep the raw hash for display and git; the repository is part of the key the log is indexed by.
  assert.deepEqual(model.rows.map(r => r.commit.hash), [head, head]);
  const inOrigin = logKey(head, origin), inClone = logKey(head, clone);
  assert.equal(model.indexOf(inOrigin), 0, 'the key of the first repository selects its row');
  assert.equal(model.indexOf(inClone), 1, 'the same hash with the other repository selects the other row');
  assert.equal(model.indexOf(head), -1, 'a bare hash matches neither row: no repository, no target');
  assert.equal(model.rootOf(inOrigin), origin);
  assert.equal(model.rootOf(inClone), clone);
  // Nothing falls back to a default repository: an unknown key has no target.
  assert.equal(model.rootOf(head), undefined);
  assert.equal(model.rootOf(logKey('f'.repeat(40), origin)), undefined);

  // A write command that mixes both repositories is refused before anything runs.
  const commands: unknown[] = [];
  t.mock.method(vscode.commands, 'executeCommand', async (...args: unknown[]) => { commands.push(args); });
  await assert.rejects(tab['commitAction']('cherryPick', [inOrigin, inClone]), /one repository/);
  await assert.rejects(tab['commitAction']('revert', [inClone, inOrigin]), /one repository/);
  await assert.rejects(tab['commitAction']('cherryPick', [head]), /not available/);
  assert.deepEqual(commands, [], 'no git command reached either repository');
  // The same action for one repository addresses exactly that repository, with its raw hash.
  await tab['commitAction']('cherryPick', [inClone]);
  assert.deepEqual(commands, [['ideagittool.cherryPick', { root: clone, hashes: [head] }]]);
});
