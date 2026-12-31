import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const settings = { 'ideagittool.commit.stagingArea': true };

export async function run({ window, command, sleep, workspace, shot }) {
  const frame = async selector => {
    for (let attempt = 0; attempt < 60; attempt++) {
      for (const f of window.frames()) if (await f.$(selector).catch(() => null)) return f;
      await sleep(250);
    }
    throw new Error('Missing ' + selector);
  };
  await frame('.log-row');
  await command('IdeaGitTool: Commit…');
  const view = await frame('.tw-tabs');
  const readLocal = () => readFileSync(join(workspace, 'README.md'), 'utf8');
  const local = readLocal();
  await view.click('.tree-row:visible:has-text("README.md") .label', { button: 'right' });
  await view.click('.menu-item:has-text("Compare HEAD, Staged and Local Versions")');
  const diff = await frame('.version-grid');
  assert.equal(await diff.locator('.version-pane .cm-editor').count(), 3);
  await diff.click('button:has-text("Stage File"):not(:has-text("Unstage"))');
  await shot('stage-comparison');
  await diff.click('button:has-text("Save Staged Version")');
  const index = () => execFileSync('git', ['show', ':README.md'], { cwd: workspace, encoding: 'utf8' });
  for (let attempt = 0; attempt < 40 && index() !== local; attempt++) await sleep(200);
  assert.equal(index(), local);
  assert.equal(readLocal(), local);
  await command('IdeaGitTool: Clean Up Branches…');
  const cleanup = await frame('.dialog-title:has-text("Branches Cleanup")');
  await cleanup.click('button:has-text("Calculate Merge Status")');
  await cleanup.waitForSelector('td:has-text("Merged")');
  await shot('cleanup');
  await cleanup.click('button:has-text("Cancel")');
  console.log('OK: three-way staging and cleanup preview');
}
