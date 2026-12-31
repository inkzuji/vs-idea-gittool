import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Repository } from '../src/git/repository';
import { Shelf } from '../src/features/commit/shelf';
import { ChangeLists } from '../src/features/commit/changelists';
import { changeKey } from '../src/shared/commitProtocol';

function makeRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ideagittool-shelf-test-')));
  execSync('git init -q -b master && git config user.name t && git config user.email t@e.st', { cwd: dir });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
  execSync('git add -A && git commit -qm init', { cwd: dir });
  return { dir, repo: new Repository(dir, path.join(dir, '.git'), path.join(dir, '.git')) };
}

test('shelve, partially unshelve, applied files go to Recently Deleted', async () => {
  const { dir, repo } = makeRepo();
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'ideagittool-shelf-storage-'));
  const shelf = new Shelf({ fsPath: storage } as never);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'A\n');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'B\n');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'new\n');
  await repo.refresh();
  const item = await shelf.shelve(repo, [...repo.status.changes, ...repo.status.unversioned], 'my shelf');
  await repo.refresh();
  assert.equal(repo.status.changes.length + repo.status.unversioned.length, 0, 'work tree reverted');
  assert.deepEqual(item.files.map(f => f.path).sort(), ['a.txt', 'b.txt', 'new.txt']);

  await shelf.unshelve(repo, item.id, ['a.txt', 'new.txt'], true);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'A\n');
  assert.equal(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8'), 'b\n');
  assert.ok(fs.existsSync(path.join(dir, 'new.txt')));
  const list = shelf.list();
  const remaining = list.find(s => s.id === item.id)!;
  assert.deepEqual(remaining.files.map(f => f.path), ['b.txt']);
  assert.ok(list.some(s => s.deleted && s.files.length === 2), 'applied part is in Recently Deleted');

  // Reload from disk keeps the state.
  const again = new Shelf({ fsPath: storage } as never);
  assert.equal(again.list().length, 2);
  await again.unshelve(repo, item.id, undefined, true);
  assert.equal(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8'), 'B\n');
  assert.ok(again.list().every(s => s.deleted));
  again.cleanDeleted();
  assert.equal(again.list().length, 0);
  repo.dispose();
});

test('changelists keep files when the active list changes', () => {
  const store = new Map<string, unknown>();
  const memento = { get: (k: string) => store.get(k), update: async (k: string, v: unknown) => void store.set(k, v), keys: () => [...store.keys()] };
  const lists = new ChangeLists(memento as never);
  const c1 = { root: '/r', path: 'a', status: 'M' as const };
  const c2 = { root: '/r', path: 'b', status: 'M' as const };
  lists.sync([c1], []);
  const id = lists.add('Feature', '', true);
  const res = lists.sync([c1, c2], []);
  assert.deepEqual(res.find(l => l.name === 'Changes')!.files, [changeKey(c1)]);
  assert.deepEqual(res.find(l => l.name === 'Feature')!.files, [changeKey(c2)]);
  lists.remove(id);
  const after = lists.sync([c1, c2], []);
  assert.equal(after.length, 1);
  assert.equal(after[0].files.length, 2);
});

test('shelf uses stable patch prefixes even with diff.noprefix', async t => {
  const { dir, repo } = makeRepo();
  t.after(() => repo.dispose());
  execSync('git config diff.noprefix true', { cwd: dir });
  const shelf = new Shelf({ fsPath: fs.mkdtempSync(path.join(os.tmpdir(), 'igt-storage-')) } as never);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'edited');
  await repo.refresh();
  const item = await shelf.shelve(repo, repo.status.changes, 'routes');
  assert.match(shelf.readPatch(item.id), /^diff --git a\/a.txt b\/a.txt/m);
  await shelf.unshelve(repo, item.id, undefined, true);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'edited');
});

test('missing shelf sections block full and partial restore before any writes', async t => {
  const { dir, repo } = makeRepo();
  t.after(() => repo.dispose());
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'igt-storage-'));
  const shelf = new Shelf({ fsPath: storage } as never);
  for (const file of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(dir, file), 'edited');
  await repo.refresh();
  const item = await shelf.shelve(repo, repo.status.changes, 'both');
  const before = shelf.list();
  const onlyA = shelf.patchFor(item.id, ['a.txt']);
  fs.writeFileSync(path.join(storage, 'shelf', `${item.id}.patch`), onlyA);
  for (const paths of [undefined, ['a.txt'], ['b.txt']]) await assert.rejects(shelf.unshelve(repo, item.id, paths, true), /b\.txt/);
  assert.throws(() => shelf.deleteFiles(item.id, ['a.txt']), /b\.txt/);
  assert.equal(shelf.readPatch(item.id), onlyA);
  assert.deepEqual(shelf.list(), before);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'a\n');
});

test('relocating preserves legacy untracked patch entries, and refuses unrelated destination data', async () => {
  const { dir, repo } = makeRepo();
  const folder = () => ({ fsPath: fs.mkdtempSync(path.join(os.tmpdir(), 'igt-shelf-')) });
  const source = folder();
  const target = folder();
  const store = new Shelf(source as never);
  fs.writeFileSync(path.join(dir, 'legacy.txt'), 'legacy');
  await repo.refresh();
  const item = await store.shelve(repo, repo.status.unversioned, 'legacy');
  let saved = '';
  await store.relocate(target as never, async path => { saved = path; });
  assert.equal(saved, target.fsPath);
  const reloaded = new Shelf(target as never);
  assert.equal(reloaded.readPatch(item.id), new Shelf(source as never).readPatch(item.id));
  await reloaded.unshelve(repo, item.id, undefined, true);
  assert.equal(fs.readFileSync(path.join(dir, 'legacy.txt'), 'utf8'), 'legacy');
  await assert.rejects(reloaded.relocate(source as never, async () => {}), /different shelf/);
  repo.dispose();
});

for (const broken of ['not a directory', 'invalid JSON', 'invalid record', 'missing index']) {
  test(`shelf activation isolates ${broken} and reconnects without overwriting either location`, async () => {
    const storage = { fsPath: fs.mkdtempSync(path.join(os.tmpdir(), 'igt-inaccessible-')) };
    const target = { fsPath: fs.mkdtempSync(path.join(os.tmpdir(), 'igt-recover-')) };
    const dir = path.join(storage.fsPath, 'shelf');
    if (broken !== 'not a directory') fs.mkdirSync(dir);
    const original = broken === 'invalid record' ? '[{"id":"bad"}]' : 'unreadable';
    const file = broken === 'not a directory' ? dir : path.join(dir, broken === 'missing index' ? 'orphan.patch' : 'shelf.json');
    fs.writeFileSync(file, original);
    const shelf = new Shelf(storage as never, true);
    assert.match(shelf.error!.message, /Shelf unavailable/);
    assert.deepEqual(shelf.list(), []);
    assert.throws(() => shelf.importPatch('/r', 'unsafe', 'patch'), /Shelf unavailable/);
    assert.throws(() => shelf.cleanDeleted(), /Shelf unavailable/);
    const other = new Shelf(target as never);
    other.importPatch('/r', 'kept', 'diff --git a/a b/a\nnew file mode 100644\n');
    await assert.rejects(shelf.relocate(target as never, async () => { throw new Error('persist failed'); }), /persist failed/);
    assert.ok(shelf.error);
    await shelf.relocate(target as never, async () => {});
    assert.equal(shelf.error, undefined);
    assert.deepEqual(shelf.list(), other.list());
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  });
}

test('an external index change blocks stale shelf writes', () => {
  const storage = { fsPath: fs.mkdtempSync(path.join(os.tmpdir(), 'igt-changed-')) };
  const first = new Shelf(storage as never);
  const second = new Shelf(storage as never);
  first.importPatch('/r', 'kept', 'diff --git a/a b/a\nnew file mode 100644\n');
  assert.throws(() => second.cleanDeleted(), /index changed/);
  assert.deepEqual(new Shelf(storage as never).list(), first.list());
});
