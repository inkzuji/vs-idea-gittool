import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseStatusV2, Repository } from '../src/git/repository';
import { commitChanges, createPatch, resolveSelectedFiles } from '../src/features/commit/gitOps';
import { Shelf } from '../src/features/commit/shelf';
import { fileDiff } from '../src/features/log/fileDiff';
import { LogStream } from '../src/git/logStream';

const opts = { amend: false, signOff: false, gpgSign: false, runHooks: false };
function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'igt-scope-')));
  const root = join(dir, 'repo');
  mkdirSync(root);
  const write = (file: string, text: string) => writeFileSync(join(root, file), text);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.org');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  write('.gitignore', '*.ignored\n');
  write('keep.txt', 'base\n');
  git('add', '.gitignore', 'keep.txt');
  git('commit', '-qm', 'base');
  write('keep.txt', 'staged\n');
  git('add', 'keep.txt');
  mkdirSync(join(root, '[id]', 'nested'), { recursive: true });
  write('[id]/nested/a file.ts', 'new\n');
  write('[id]/test.ignored', 'FAKE_MARKER\n');
  mkdirSync(join(root, 'i'));
  write('i/other.ts', 'outside\n');
  const repo = new Repository(root, join(root, '.git'), join(root, '.git'));
  t.after(() => repo.dispose());
  const status = parseStatusV2(root, git('status', '-z', '--porcelain=v2', '--untracked-files=normal'));
  const folder = status.unversioned.find(c => c.path === '[id]/')!;
  assert.ok(folder);
  return { dir, repo, root, git, write, folder };
}

test('normal mode isolates commit and AI patch from ignored files, matching directories and unrelated staged edits', async t => {
  const { repo, git, folder } = fixture(t);
  const staged = git('diff', '--cached');
  const result = await createPatch(repo, [folder], { binary: false });
  assert.deepEqual(result.files.map(c => c.path), ['[id]/nested/a file.ts']);
  assert.doesNotMatch(result.patch, /FAKE_MARKER|test\.ignored|outside|keep\.txt/);
  assert.equal(git('diff', '--cached'), staged);
  await commitChanges(repo, [folder], 'only selected', opts);
  assert.equal(git('diff-tree', '--no-commit-id', '-r', '--name-only', 'HEAD').trim(), '[id]/nested/a file.ts');
  assert.equal(git('diff', '--cached'), staged);
});

test('shelf moves only patched leaves and leaves ignored, late and unselected files in place', async t => {
  const { dir, repo, root, git, write, folder } = fixture(t);
  const staged = git('diff', '--cached');
  const shelf = new Shelf({ fsPath: dir } as never);
  const batch = repo.batch.bind(repo);
  t.mock.method(repo, 'batch', async fn => {
    write('[id]/late.ts', 'new after patch');
    return batch(fn);
  });
  const item = await shelf.shelve(repo, [folder], 'folder');
  assert.deepEqual(item.files.map(c => c.path), ['[id]/nested/a file.ts']);
  assert.doesNotMatch(shelf.readPatch(item.id), /FAKE_MARKER|late\.ts/);
  assert.equal(existsSync(join(root, '[id]/nested/a file.ts')), false);
  assert.equal(readFileSync(join(root, '[id]/test.ignored'), 'utf8'), 'FAKE_MARKER\n');
  assert.equal(readFileSync(join(root, '[id]/late.ts'), 'utf8'), 'new after patch');
  assert.equal(readFileSync(join(root, 'i/other.ts'), 'utf8'), 'outside\n');
  assert.equal(git('diff', '--cached'), staged);
});

test('explicit untracked files stay narrow and newly ignored or missing selections stop before staging', async t => {
  const { root, repo, git, write, folder } = fixture(t);
  const leaf = { ...folder, path: '[id]/nested/a file.ts' };
  write('[id]/extra.ts', 'extra');
  assert.deepEqual(await resolveSelectedFiles(repo, [leaf]), [leaf]);
  assert.equal((await resolveSelectedFiles(repo, [folder, leaf])).length, 2);
  const staged = git('diff', '--cached');
  write('.gitignore', '*.ignored\n*.ts\n');
  await assert.rejects(commitChanges(repo, [folder], 'stale', opts), /Refresh/);
  await assert.rejects(createPatch(repo, [leaf]), /Refresh/);
  await assert.rejects(createPatch(repo, [{ root, path: '[id]/test.ignored', status: '!' }]), /Refresh/);
  assert.equal(git('diff', '--cached'), staged);
  assert.equal(git('log', '-1', '--format=%s').trim(), 'base');
});

test('a stale tracked path that now names a directory cannot export any of its children', async t => {
  const { repo, root } = fixture(t);
  await assert.rejects(createPatch(repo, [{ root, path: '[id]', status: 'M' }], { binary: false }), /Refresh/);
});

test('history filters and diff preview do not include matching sibling names', async t => {
  const { root, repo, write, git } = fixture(t);
  for (const file of ['[id].ts', 'i.ts', 'd.ts']) write(file, `initial ${file}\n`);
  git('add', '-A');
  git('commit', '-qm', 'routes');
  write('[id].ts', 'selected\n');
  git('--literal-pathspecs', 'commit', '-qm', 'wanted', '--', '[id].ts');
  write('i.ts', 'sibling\n');
  git('commit', '-qam', 'sibling');
  const diff = await fileDiff(repo, { root, path: '[id].ts', status: 'M' }, 'HEAD~2', 'HEAD', 3);
  assert.equal(diff.hunks.length, 1);
  assert.doesNotMatch(JSON.stringify(diff.hunks), /sibling/);
  const stream = new LogStream(root, ['HEAD', '--', '[id].ts']);
  t.after(() => stream.dispose());
  assert.deepEqual((await stream.next(10)).commits.map(c => c.subject), ['wanted', 'routes']);
});
