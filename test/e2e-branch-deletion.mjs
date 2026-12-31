import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

export const settings = { 'window.dialogStyle': 'custom' };

export async function run({ window, workspace, command, sleep, shot }) {
  const git = (...args) => execFileSync('git', args, { cwd: workspace, encoding: 'utf8' }).trim();
  const original = git('rev-parse', 'feature/shelf');
  const frame = async selector => {
    for (let n = 0; n < 60; n++) {
      for (const f of window.frames()) if (await f.$(selector).catch(() => null)) return f;
      await sleep(250);
    }
    throw new Error('Missing ' + selector);
  };
  await frame('.log-row');
  await command('IdeaGitTool: Branches…');
  const tab = await frame('.branches-search-input');
  await tab.fill('.branches-search-input', 'shelf');
  await tab.locator('.branches-row.branch:has-text("shelf")').first().click();
  await tab.click('.popup .menu-item:has-text("Delete")');
  const force = window.getByRole('button', { name: 'Force Delete', exact: true });
  await force.waitFor();
  assert.equal(git('rev-parse', 'feature/shelf'), original);
  await force.click();
  const review = window.locator('.notification-list-item .monaco-button:has-text("View Commits")').first();
  await review.waitFor();
  assert.equal(git('branch', '--list', 'feature/shelf'), '');
  await shot('local-deleted');
  await review.click();
  const dialog = await frame('.dialog-title:has-text("Branch Was Not Fully Merged")');
  assert.match(await dialog.textContent('.dialog-content'), /shelve changes/);
  await shot('review-commits');
  await dialog.click('.dialog-buttons button:has-text("Restore")');
  for (let i = 0; i < 40 && !git('branch', '--list', 'feature/shelf'); i++) await sleep(150);
  assert.equal(git('rev-parse', 'feature/shelf'), original);
  console.log('OK: local deletion, unmerged commit review and restore');
}
