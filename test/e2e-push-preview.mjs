import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

export async function run({ window, workspace, command, sleep, shot }) {
  const remote = mkdtempSync(join(tmpdir(), 'igt-push-preview-'));
  execFileSync('git', ['init', '--bare', '-q', '-b', 'master', remote]);
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', cwd: workspace }).trim();
  const find = async selector => {
    for (let i = 0; i < 60; i++) {
      for (const f of window.frames()) if (await f.$(selector).catch(() => null)) return f;
      await sleep(250);
    }
    throw new Error('Missing ' + selector);
  };
  await find('.log-row');
  await command('IdeaGitTool: Branches…');
  const branches = await find('.branches-search-input');
  await branches.click('.branches-row.action:has-text("Push…")');
  const frame = await find('.push-body');
  assert.ok(frame);
  await frame.click('button:has-text("Define remote")');
  const input = window.locator('.quick-input-widget .quick-input-box input:visible');
  await input.waitFor();
  await input.fill('origin');
  await input.press('Enter');
  await sleep(500);
  await input.fill(remote);
  await input.press('Enter');
  await frame.waitForSelector('.push-row:has-text("readme")');
  assert.equal(git('remote', 'get-url', 'origin'), remote);
  await shot('define-remote');
  await frame.click('.dialog-buttons button:has-text("Cancel")');
  assert.equal(git('-C', remote, 'branch', '--list'), '');
  console.log('OK: defined local test remote, reviewed outgoing commits, cancelled push');
}
