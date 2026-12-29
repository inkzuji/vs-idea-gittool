import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { parseBlamePorcelain } from '../src/features/log/annotate';
import { parseNameStatus } from '../src/features/log/details';
import * as vscode from 'vscode';
import type { Ctx } from '../src/context';
import type { Repository } from '../src/git/repository';
import { EMPTY_FILTERS } from '../src/features/log/filters';
import { LogTab, parseDate, remoteWebUrl } from '../src/features/log/logTab';

test('filtered branch heads and commits stay silent until the user changes the filters', async t => {
  const hash = execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim();
  const repo = {
    root: process.cwd(), info: { headHash: hash }, refs: [{ name: 'topic', hash }],
    exec: async () => ({ exitCode: 0, stdout: hash }),
  } as unknown as Repository;
  const ctx = { repos: { onDidChangeRepository() {}, onDidChangeRepositories() {} } } as unknown as Ctx;
  const filters = { ...EMPTY_FILTERS, paths: ['nonexistent-filtered-path'] };
  const tab = new LogTab(ctx, repo, { root: repo.root, mode: 'log', filters, options: { sort: 'date', firstParent: false } });
  t.after(() => tab.dispose());
  const warning = t.mock.method(vscode.window, 'showWarningMessage', async () => undefined);
  const command = t.mock.method(vscode.commands, 'executeCommand', async () => undefined);
  await tab.setFilters(filters, tab.state.options);
  for (const query of [{ hash }, { hash }, 'topic', hash, hash.slice(0, 8)]) {
    assert.equal(await tab['find'](query), undefined);
  }
  assert.equal(warning.mock.callCount(), 0);
  assert.equal(command.mock.callCount(), 0);
  assert.deepEqual(tab.state.filters, filters);

  await tab.setFilters(EMPTY_FILTERS, tab.state.options);
  const result = await tab['find'](hash);
  assert.equal(result?.hash, hash);
  assert.deepEqual(await tab['find']({ hash }), result);
  assert.deepEqual(await tab['find']('topic'), result);
  assert.equal(warning.mock.callCount(), 0);
});

test('remote URLs map to web URLs', () => {
  assert.equal(remoteWebUrl('git@github.com:detachhead/rebased.git'), 'https://github.com/detachhead/rebased');
  assert.equal(remoteWebUrl('https://github.com/detachhead/rebased.git'), 'https://github.com/detachhead/rebased');
  assert.equal(remoteWebUrl('ssh://git@gitlab.com/a/b.git'), 'https://gitlab.com/a/b');
  assert.equal(remoteWebUrl('/local/path'), undefined);
});

test('parses dates for the Date filter', () => {
  assert.equal(parseDate('2026-06-01'), Date.parse('2026-06-01') / 1000);
  const rel = parseDate('3 days ago')!;
  assert.ok(Math.abs(Date.now() / 1000 - 3 * 86400 - rel) < 5);
  assert.equal(parseDate('nonsense'), undefined);
});

test('parses name-status with renames', () => {
  const c = parseNameStatus('/r', 'M\0a.txt\0R100\0old.txt\0new.txt\0D\0gone.txt\0');
  assert.deepEqual(c, [
    { root: '/r', path: 'a.txt', status: 'M' },
    { root: '/r', path: 'new.txt', oldPath: 'old.txt', status: 'R' },
    { root: '/r', path: 'gone.txt', status: 'D' },
  ]);
});

test('parses git blame --porcelain of this repository', () => {
  const out = execSync('git blame --porcelain HEAD -- package.json', { encoding: 'utf8' });
  const r = parseBlamePorcelain(out);
  const lines = execSync('git show HEAD:package.json', { encoding: 'utf8' }).split('\n').length - 1;
  assert.equal(r.lines.length, lines);
  assert.ok(r.lines.every(l => l && l.author && l.authorTime > 0 && l.summary));
});
