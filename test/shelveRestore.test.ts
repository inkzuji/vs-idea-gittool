import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { Repository } from '../src/git/repository';
import { StashSaver } from '../src/features/ops/engine';
import { reportRestore, ShelveSaver } from '../src/features/ops/common';

const repo = { root: '/repo', refresh: async () => {}, status: { conflicts: [] } } as unknown as Repository;

test('missing shelf produces a restore warning even with an empty conflict list', async t => {
  t.mock.method(vscode.commands, 'executeCommand', async () => ({ ok: false, conflicts: [] }));
  const warning = t.mock.method(vscode.window, 'showWarningMessage', async () => undefined);
  const saver = new ShelveSaver(true);
  const result = await saver.restore(repo);
  assert.equal(result.kind, 'error');
  await reportRestore(repo, saver, 'update', result, false);
  assert.match(warning.mock.calls[0].arguments[0], /Local changes were not restored/);
});

test('restore preserves success and distinguishes conflict paths and counts', async t => {
  for (const [conflicts, kind] of [[['file'], 'conflicts'], [1, 'conflicts'], [0, 'error'], [[], 'success']] as const) {
    const command = t.mock.method(vscode.commands, 'executeCommand', async () => ({ ok: kind === 'success', conflicts }));
    assert.equal((await new ShelveSaver(true).restore(repo)).kind, kind);
    command.mock.restore();
  }
});

test('failed index restore never retries a plain pop or pops an unrelated stash', async () => {
  const pops: string[][] = [];
  let list = 'stash@{0} other\nstash@{1} saved\n';
  const repo = {
    execText: async () => list,
    detectOperation: () => 'none',
    exec: async (args: string[]) => {
      if (args[1] === 'pop') {
        pops.push(args);
        return { exitCode: 1, stdout: '', stderr: 'index could not be restored' };
      }
      return { exitCode: 0, stdout: args[0] === 'rev-parse' ? 'saved' : '', stderr: '' };
    },
  } as unknown as Repository;
  const saver = new StashSaver();
  assert.equal(await saver.save(repo, 'update'), true);
  assert.equal((await saver.restore(repo)).kind, 'error');
  list = 'stash@{0} other\n';
  assert.equal((await saver.restore(repo)).kind, 'error');
  assert.deepEqual(pops, [['stash', 'pop', '--index', 'stash@{1}']]);
});
