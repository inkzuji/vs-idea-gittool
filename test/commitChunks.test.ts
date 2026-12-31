import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Repository } from '../src/git/repository';
import { ChangeLists } from '../src/features/commit/changelists';
import { applyChunk, chunks, lines, partialContent, readVersions, saveIndex } from '../src/features/commit/chunks';
import { amendSpecificCommit, commitChanges, commitIndex, stashFiles, verifyAmendTarget } from '../src/features/commit/gitOps';
import { Shelf } from '../src/features/commit/shelf';
import { changeKey } from '../src/shared/commitProtocol';

const opts = { amend: false, signOff: false, gpgSign: false, runHooks: true };

const file = (dir: string, name: string) => path.join(dir, name);
const read = (dir: string, name: string) => fs.readFileSync(file(dir, name), 'utf8');
const write = (dir: string, name: string, text: string) => fs.writeFileSync(file(dir, name), text);
const head = (dir: string, name: string) => execSync(`git show HEAD:${name}`, { cwd: dir }).toString();
const staged = (dir: string, name: string) => execSync(`git show :${name}`, { cwd: dir }).toString();
const status = (dir: string) => execSync('git status --porcelain', { cwd: dir }).toString();

function makeRepo(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ideagittool-chunks-test-')));
  const sh = (c: string) => execSync(c, { cwd: dir, stdio: 'pipe' }).toString();
  sh('git init -q -b master && git config user.name tester && git config user.email t@e.st && git config commit.gpgsign false');
  const repo = new Repository(dir, path.join(dir, '.git'), path.join(dir, '.git'));
  t.after(() => repo.dispose());
  return { dir, sh, repo };
}

async function refresh(repo: Repository) {
  await repo.refresh();
  return repo.status;
}

function memento() {
  const store = new Map<string, unknown>();
  return { get: (k: string) => store.get(k), update: async (k: string, v: unknown) => void store.set(k, v), keys: () => [...store.keys()], store };
}

/** Three separate changes in one file: "one" → "ONE", an inserted line after "three", and "five" → "FIVE". */
const BASE = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n';
const LOCAL = 'ONE\ntwo\nthree\nINSERTED\nfour\nFIVE\nsix\nseven\neight\nnine\nten\n';
const ONLY_INSERTED = BASE.replace('three\n', 'three\nINSERTED\n');
const ONLY_ONE = BASE.replace('one', 'ONE');
const ONLY_FIVE = BASE.replace('five', 'FIVE');

async function setup(t: TestContext, base = BASE, local = LOCAL) {
  const r = makeRepo(t);
  write(r.dir, 'f.txt', base);
  write(r.dir, 'other.txt', 'x\n');
  r.sh('git add -A && git commit -qm init');
  write(r.dir, 'f.txt', local);
  const st = await refresh(r.repo);
  const c = st.changes.find(x => x.path === 'f.txt')!;
  const v = await readVersions(r.repo, c);
  const blocks = chunks(v.head, v.local);
  const pick = (which: number[], rows?: number[][]) => ({
    version: v.version,
    selected: blocks.map((_, i) => (which.includes(i) ? (rows?.[i] ?? blocks[i].rows.map((_, k) => k)) : [])),
  });
  return { ...r, c, v, blocks, pick };
}

// ---------------------------------------------------------------- Chunks (pure)

test('chunks: three separate changes with local coordinates; rows keep their terminators', () => {
  const b = chunks(BASE, LOCAL);
  assert.equal(b.length, 3);
  assert.deepEqual(b.map(x => x.rows.length), [1, 1, 1]);
  assert.equal(b[0].rows[0].before, 'one\n');
  assert.equal(b[0].rows[0].after, 'ONE\n');
  assert.equal(b[1].rows[0].before, undefined);
  assert.equal(b[1].rows[0].after, 'INSERTED\n');
  assert.equal(b[2].rows[0].before, 'five\n');
  assert.equal(b[2].rows[0].after, 'FIVE\n');
  assert.deepEqual(b.map(x => x.localStart), [0, 3, 5]);
  assert.equal(lines('a\nb')[1], 'b', 'a missing final newline stays on its own line');
  // Committing one chunk does not move the local coordinates of the others.
  const after = chunks(ONLY_INSERTED, LOCAL);
  assert.deepEqual(after.map(x => x.localStart), [0, 5]);
  assert.equal(after.some(x => x.id === b[0].id), true, 'the surviving chunk keeps its id');
});

test('partialContent: the chosen chunks go into the commit; the index keeps previous staged changes', () => {
  const v = { path: 'f', mode: '100644', head: BASE, index: BASE.replace('two', 'STAGED'), local: LOCAL, version: 'v' };
  const { commit, index: idx } = partialContent(v, { version: 'v', selected: [[], [0], []] });
  assert.equal(commit, ONLY_INSERTED);
  assert.equal(idx, BASE.replace('two', 'STAGED').replace('three\n', 'three\nINSERTED\n'), 'index = staged + selection');
  // Overlapping a different staged change of the same line is refused.
  const vOverlap = { ...v, index: BASE.replace('one', 'OTHER') };
  assert.throws(() => partialContent(vOverlap, { version: 'v', selected: [[0], [], []] }), /overlaps different staged changes/);
  assert.throws(() => partialContent(v, { version: 'old', selected: [[0], [], []] }), /changed/);
  assert.throws(() => partialContent(v, { version: 'v', selected: [[], [], []] }), /changed/);
  assert.throws(() => partialContent(v, { version: 'v', selected: [[0]] }), /changed/, 'a chunk count that no longer matches');
});

test('applyChunk: stage and unstage a chunk only change the index content', () => {
  const b = chunks(BASE, LOCAL);
  const v = { path: 'f', mode: '100644', head: BASE, index: BASE, local: LOCAL, version: 'v' };
  assert.equal(applyChunk(v, false, b[0].id), ONLY_ONE);
  assert.equal(applyChunk(v, false, b[1].id), ONLY_INSERTED);
  // Unstaging from an index that holds all three changes removes exactly one.
  const all = { ...v, index: LOCAL };
  assert.equal(applyChunk(all, true, b[1].id), LOCAL.replace('INSERTED\n', ''));
  // Stage from an index that already has the first chunk: only the asked one is added.
  assert.equal(applyChunk({ ...v, index: ONLY_ONE }, false, b[2].id), ONLY_ONE.replace('five', 'FIVE'));
  assert.throws(() => applyChunk(v, false, 'nope'), /changed/);
});

// ---------------------------------------------------------------- Chunk / line commits

test('chunk commit: only the middle change is committed; the others stay in the work tree', async t => {
  const { dir, sh, repo, c, v, pick } = await setup(t);
  const { commit, index: idx } = partialContent(v, pick([1]));
  await commitChanges(repo, [c], 'middle only', opts, [{ change: c, mode: v.mode, content: commit, index: idx }]);
  assert.equal(head(dir, 'f.txt'), ONLY_INSERTED);
  assert.equal(read(dir, 'f.txt'), LOCAL, 'work tree untouched');
  assert.equal(staged(dir, 'f.txt'), ONLY_INSERTED, 'index equals HEAD for the committed part');
  assert.equal(sh('git log -1 --format=%s').trim(), 'middle only');
  const st = await refresh(repo);
  assert.deepEqual(st.changes.map(x => x.path), ['f.txt']);
  assert.equal(`${st.changes[0].index}${st.changes[0].workTree}`, '.M', 'index unchanged, work tree modified');
});

test('chunk commit keeps previous staged content and the unselected changes', async t => {
  const { dir, sh, repo } = await setup(t);
  // "six" → "SIX" is staged in the same file (index ≠ HEAD); the work tree also reverts "ONE" to "one".
  write(dir, 'f.txt', LOCAL.replace('six', 'SIX'));
  sh('git add f.txt');
  write(dir, 'f.txt', LOCAL.replace('six', 'SIX').replace('ONE', 'one'));
  const fresh = (await refresh(repo)).changes.find(x => x.path === 'f.txt')!;
  const fv = await readVersions(repo, fresh);
  const sel = chunks(fv.head, fv.local).map(b => (b.rows.some(r => r.after === 'INSERTED\n') ? [0] : []));
  const { commit, index: idx } = partialContent(fv, { version: fv.version, selected: sel });
  await commitChanges(repo, [fresh], 'insert + keep staged', opts, [{ change: fresh, mode: fv.mode, content: commit, index: idx }]);
  assert.equal(head(dir, 'f.txt'), ONLY_INSERTED);
  // Staged afterwards: the staged "SIX" and (HEAD has INSERTED, work tree has it too) nothing about INSERTED.
  assert.equal(staged(dir, 'f.txt'), LOCAL.replace('six', 'SIX').replace('one', 'ONE'), 'staged = previous index (ONE, FIVE, SIX) + the selection (INSERTED)');
  assert.equal(/^[+-]INSERTED$/m.test(sh('git diff --cached')), false, 'the committed chunk is no longer a staged change');
  assert.equal(/^[+-]ONE$/m.test(sh('git diff --cached')), true, 'the work tree change of the first line is not staged');
  assert.match(read(dir, 'f.txt'), /^one$/m, 'unselected work tree change kept');
  assert.equal(status(dir), 'MM f.txt\n');
});

test('line commit: selected lines of a multi-line replacement only', async t => {
  const base = 'a\nb\nc\nd\n';
  const local = 'a\nB1\nB2\nc\nd\n';
  const { v, blocks } = await setup(t, base, local);
  const replacement = blocks.find(b => b.rows.length === 2)!;
  const at = blocks.indexOf(replacement);
  const one = partialContent(v, { version: v.version, selected: blocks.map((b, i) => (i === at ? [0] : [])) });
  assert.equal(one.commit, 'a\nB1\nc\nd\n', 'first row only (b → B1)');
  const both = partialContent(v, { version: v.version, selected: blocks.map((b, i) => (i === at ? replacement.rows.map((_, i) => i) : [])) });
  assert.equal(both.commit, local);
});

test('CRLF files keep CRLF in the commit, the index and the work tree', async t => {
  const base = 'one\r\ntwo\r\nthree\r\n';
  const local = 'one\r\nTWO\r\nthree\r\n';
  const { dir, repo, c, v } = await setup(t, base, local);
  assert.equal(v.local, local, 'readVersions keeps CRLF when git stores it as is');
  const { commit, index: idx } = partialContent(v, { version: v.version, selected: [[0]] });
  assert.equal(commit, local);
  await commitChanges(repo, [c], 'crlf', opts, [{ change: c, mode: v.mode, content: commit, index: idx }]);
  assert.equal(head(dir, 'f.txt'), local);
  assert.equal(read(dir, 'f.txt'), local);
  assert.equal(staged(dir, 'f.txt'), local);
  assert.equal(status(dir).trim(), '', 'nothing left');
});

test('chunk commit together with whole, unversioned and deleted files in one commit', async t => {
  const { dir, sh, repo, c, v, pick } = await setup(t);
  write(dir, 'new.txt', 'new\n');
  fs.rmSync(file(dir, 'other.txt'));
  write(dir, 'whole.txt', 'whole\n');
  sh('git add whole.txt && git commit -qm whole');
  write(dir, 'whole.txt', 'WHOLE\n');
  const st = await refresh(repo);
  const sel = [st.changes.find(x => x.path === 'whole.txt')!, st.changes.find(x => x.path === 'other.txt')!, st.unversioned.find(x => x.path === 'new.txt')!];
  const { commit, index: idx } = partialContent(v, pick([0]));
  await commitChanges(repo, [c, ...sel], 'mixed', opts, [{ change: c, mode: v.mode, content: commit, index: idx }]);
  assert.equal(sh('git show --name-status --format= HEAD').trim().split('\n').sort().join(','), 'A\tnew.txt,D\tother.txt,M\tf.txt,M\twhole.txt');
  assert.equal(head(dir, 'f.txt'), ONLY_ONE);
  assert.equal(status(dir), ' M f.txt\n', 'only the rest of f.txt is left; whole files are clean');
  assert.equal(read(dir, 'new.txt'), 'new\n');
  assert.equal(staged(dir, 'whole.txt'), 'WHOLE\n');
});

test('a stale selection is refused before anything is written', async t => {
  const { dir, sh, repo, c, v, pick } = await setup(t);
  const sel = pick([1]);
  const before = sh('git rev-parse HEAD');
  write(dir, 'f.txt', LOCAL + 'more\n');
  // The host validates against the fresh versions: a changed file has another version.
  const now = await readVersions(repo, c);
  assert.notEqual(now.version, v.version);
  assert.throws(() => partialContent(now, sel), /changed/);
  assert.equal(sh('git rev-parse HEAD'), before);
  assert.equal(status(dir), ' M f.txt\n', 'nothing was staged or committed');
});

// ---------------------------------------------------------------- Changelists: chunks in several lists, persisted

test('chunk selections per changelist are persisted, pruned with the file and dropped with the list', () => {
  const m = memento();
  const lists = new ChangeLists(m as never);
  const c = { root: '/r', path: 'f', status: 'M' as const };
  const key = changeKey(c);
  lists.sync([c], []);
  const feature = lists.add('Feature');
  const sel = { version: 'v1', selected: [[0], [], [1]] };
  lists.setChunkSelection(key, feature, sel);
  lists.setChunkSelection(key, 'default', { version: 'v1', selected: [[], [], []] });
  assert.deepEqual([...lists.chunkSelections(key).keys()], [feature], 'an empty selection is not stored');
  // Reload from the memento.
  const again = new ChangeLists(m as never);
  assert.deepEqual(again.chunkSelections(key).get(feature), sel);
  // The file goes away → its selections go away.
  again.sync([], []);
  assert.equal(again.chunkSelections(key).size, 0);
  // The list goes away → its selections go away.
  const m2 = memento();
  const l3 = new ChangeLists(m2 as never);
  l3.sync([c], []);
  const f2 = l3.add('F2');
  l3.setChunkSelection(key, f2, sel);
  l3.remove(f2);
  assert.equal(l3.chunkSelections(key).size, 0);
  // Corrupt storage is ignored.
  m2.store.set('ideagittool.changelists', { lists: [{ id: 'default', name: 'Changes' }], activeId: 'default', assignment: {}, chunks: { [`${key}\0default`]: 'garbage' } });
  assert.equal(new ChangeLists(m2 as never).chunkSelections(key).size, 0);
});

// ---------------------------------------------------------------- Staging area

test('stageChunk writes the index only; commitIndex commits the index, not the work tree', async t => {
  const { dir, repo, c, v, blocks } = await setup(t);
  await saveIndex(repo, c, v.version, applyChunk(v, false, blocks[0].id));
  assert.equal(staged(dir, 'f.txt'), ONLY_ONE);
  assert.equal(read(dir, 'f.txt'), LOCAL, 'work tree untouched');
  const st = await refresh(repo);
  const f = st.changes.find(x => x.path === 'f.txt')!;
  assert.equal(`${f.index}${f.workTree}`, 'MM');
  // The work tree changes further after staging: the commit takes the index content only.
  write(dir, 'f.txt', LOCAL + 'LATE\n');
  await commitIndex(repo, [f], 'staged only', opts);
  assert.equal(head(dir, 'f.txt'), ONLY_ONE);
  assert.match(read(dir, 'f.txt'), /LATE/, 'later work tree changes are not committed');
  assert.equal(status(dir), ' M f.txt\n', 'nothing staged, the rest unstaged');
  // A stale version is refused by saveIndex.
  await assert.rejects(saveIndex(repo, f, v.version, 'x'), /changed/);
});

test('unstageChunk removes one chunk from the index', async t => {
  const { dir, repo } = await setup(t);
  // Everything staged first.
  const c0 = (await refresh(repo)).changes.find(x => x.path === 'f.txt')!;
  const v0 = await readVersions(repo, c0);
  await saveIndex(repo, c0, v0.version, v0.local);
  assert.equal(staged(dir, 'f.txt'), LOCAL);
  const c1 = (await refresh(repo)).changes[0];
  const v1 = await readVersions(repo, c1);
  const stagedBlocks = chunks(v1.head, v1.index);
  assert.equal(stagedBlocks.length, 3);
  await saveIndex(repo, c1, v1.version, applyChunk(v1, true, stagedBlocks[1].id));
  assert.equal(staged(dir, 'f.txt'), LOCAL.replace('INSERTED\n', ''), 'one chunk unstaged');
  assert.equal(read(dir, 'f.txt'), LOCAL);
});

test('commitIndex with a subset of staged files leaves the others staged', async t => {
  const { dir, sh, repo } = await setup(t);
  write(dir, 'g.txt', 'g\n');
  write(dir, 'h.txt', 'h\n');
  sh('git add -A && git commit -qm more');
  write(dir, 'g.txt', 'G\n');
  write(dir, 'h.txt', 'H\n');
  sh('git add g.txt h.txt');
  const st = await refresh(repo);
  const g = st.changes.find(x => x.path === 'g.txt')!;
  await commitIndex(repo, [g], 'g only', opts);
  assert.equal(sh('git show --name-status --format= HEAD').trim(), 'M\tg.txt');
  assert.equal(head(dir, 'g.txt'), 'G\n');
  assert.equal(head(dir, 'h.txt'), 'h\n');
  assert.equal(status(dir), 'M  h.txt\n', 'h.txt is still staged');
});

test('commitIndex with a staged rename and an added file', async t => {
  const { dir, sh, repo } = await setup(t);
  sh('git add f.txt && git commit -qm all');
  sh('git mv other.txt moved.txt');
  write(dir, 'u.txt', 'u\n');
  sh('git add u.txt');
  const st = await refresh(repo);
  await commitIndex(repo, [...st.changes], 'rename + add', opts);
  assert.equal(sh('git show --name-status --format= HEAD').trim().split('\n').sort().join(','), 'A\tu.txt,R100\tother.txt\tmoved.txt');
  assert.equal(status(dir).trim(), '');
});

// ---------------------------------------------------------------- F6: amend an older commit

test('direct Amend of a protected HEAD fails before writing the real or temporary index', async t => {
  const { sh, repo, c } = await setup(t);
  sh('git add f.txt && git update-ref refs/remotes/origin/main HEAD');
  const before = sh('git rev-parse HEAD :f.txt');
  const exec = repo.exec.bind(repo);
  repo.exec = (args, options) => {
    assert.ok(['rev-parse', 'for-each-ref'].includes(args[0]), args.join(' '));
    return exec(args, options);
  };
  for (const commit of [commitIndex, commitChanges]) {
    await assert.rejects(commit(repo, [c], 'protected', { ...opts, amend: true }), /Cannot rewrite commits/);
  }
  assert.equal(sh('git rev-parse HEAD :f.txt'), before);
});

test('verifyAmendTarget: reachable commits pass; the root and foreign hashes are refused', async t => {
  const { sh, repo } = await setup(t);
  sh('git commit -qam second');
  const root = sh('git rev-list --max-parents=0 HEAD').trim();
  const headHash = sh('git rev-parse HEAD').trim();
  assert.equal(await verifyAmendTarget(repo, headHash), headHash);
  assert.equal(await verifyAmendTarget(repo, headHash.slice(0, 7)), headHash, 'short hashes resolve');
  await assert.rejects(verifyAmendTarget(repo, root), /root commit .* cannot be amended/);
  sh('git checkout -qb side && git commit -q --allow-empty -m side && git checkout -q master');
  const side = sh('git rev-parse side').trim();
  await assert.rejects(verifyAmendTarget(repo, side), /not on the current branch/);
  await assert.rejects(verifyAmendTarget(repo, 'deadbeef'), /not found/);
});

test('amendSpecificCommit: a bad target leaves HEAD, index and work tree untouched', async t => {
  const { dir, sh, repo, c } = await setup(t);
  sh('git commit -qam second');
  const before = sh('git rev-parse HEAD');
  const st = status(dir);
  sh('git checkout -qb side && git commit -q --allow-empty -m side && git checkout -q master');
  const side = sh('git rev-parse side').trim();
  await assert.rejects(amendSpecificCommit(repo, side, [c], 'x', opts), /not on the current branch/);
  assert.equal(sh('git rev-parse HEAD'), before, 'no fixup commit left behind');
  assert.equal(status(dir), st);
  assert.equal(read(dir, 'f.txt'), LOCAL);
  // The root commit is refused as well.
  const root = sh('git rev-list --max-parents=0 HEAD').trim();
  await assert.rejects(amendSpecificCommit(repo, root, [c], 'x', opts), /root commit/);
  assert.equal(sh('git rev-parse HEAD'), before);
});

test('amendSpecificCommit: a chunk of an older commit is folded into it', async t => {
  const { dir, sh, repo, c, v, pick } = await setup(t);
  sh('git commit -qam second && git commit -qam third --allow-empty');
  const target = sh('git rev-parse HEAD~1').trim();
  const { commit, index: idx } = partialContent(v, pick([1]));
  await amendSpecificCommit(repo, target, [c], 'second', opts, [{ change: c, mode: v.mode, content: commit, index: idx }]);
  assert.equal(sh('git rev-list --count HEAD').trim(), '3', 'still three commits');
  assert.equal(sh('git log --format=%s').trim().split('\n').join(','), 'third,second,init', 'messages kept, no amend! left');
  assert.equal(sh('git show --format= --name-only HEAD~1').trim(), 'f.txt', 'the fixup went into the second commit');
  assert.equal(sh('git show --format= --name-only HEAD').trim(), '', 'the third commit is untouched');
  assert.equal(read(dir, 'other.txt'), 'x\n');
  assert.equal(head(dir, 'f.txt'), ONLY_INSERTED);
  assert.equal(read(dir, 'f.txt'), LOCAL, 'unselected changes stay in the work tree');
});

// ---------------------------------------------------------------- F5: conflicted shelves

async function conflictingShelf(t: TestContext) {
  const { repo } = await setup(t);
  const storage = { fsPath: fs.mkdtempSync(path.join(os.tmpdir(), 'igt-chunks-shelf-')) } as never;
  const shelf = new Shelf(storage);
  write(repo.root, 'f.txt', 'shelved f\n');
  write(repo.root, 'other.txt', 'shelved other\n');
  await refresh(repo);
  const { id } = await shelf.shelve(repo, [...repo.status.changes], 'backup', false);
  // The work tree goes back to the committed state; a conflicting commit follows.
  execSync('git checkout -q -- .', { cwd: repo.root });
  write(repo.root, 'f.txt', 'conflict f\n');
  write(repo.root, 'other.txt', 'conflict other\n');
  execSync('git add -A && git commit -qm conflicting', { cwd: repo.root });
  return { repo, shelf, storage, id };
}

test('conflicted unshelve keeps the entry active; markResolved archives it like a clean unshelve', async t => {
  const { repo, shelf, storage, id } = await conflictingShelf(t);
  const result = await shelf.unshelve(repo, id, undefined, true);
  assert.equal(result.conflicts, true);
  assert.equal(shelf.isConflicted(id), true);
  assert.ok(!shelf.list().find(s => s.id === id)!.deleted, 'not in Recently Deleted');
  assert.equal(shelf.list().length, 1);
  // Survives a reload.
  assert.equal(new Shelf(storage).isConflicted(id), true);
  // Resolved: the whole entry goes to Recently Deleted, like a clean unshelve.
  await shelf.markResolved(id, undefined, true);
  assert.equal(shelf.isConflicted(id), false);
  assert.ok(shelf.list().find(s => s.id === id)!.deleted);
  assert.equal(shelf.list().length, 1, 'no extra -a entry for a whole shelf');
  shelf.cleanDeleted();
  assert.equal(shelf.list().length, 0);
});

test('conflicted partial unshelve: markResolved splits the applied part into a -a entry', async t => {
  const { repo, shelf, id } = await conflictingShelf(t);
  const result = await shelf.unshelve(repo, id, ['f.txt'], true);
  assert.equal(result.conflicts, true);
  await shelf.markResolved(id, ['f.txt'], true);
  const list = shelf.list();
  const applied = list.find(s => s.id.startsWith(`${id}-a`))!;
  assert.ok(applied?.deleted, 'applied part in Recently Deleted');
  assert.deepEqual(applied.files.map(f => f.path), ['f.txt']);
  assert.deepEqual(list.find(s => s.id === id)!.files.map(f => f.path), ['other.txt'], 'the rest stays active');
  assert.equal(shelf.isConflicted(id), false);
  assert.equal(shelf.readPatch(id).includes('other.txt'), true, 'the patch of the rest is intact');
});

test('markResolved without removeApplied only clears the conflicted mark', async t => {
  const { repo, shelf, id } = await conflictingShelf(t);
  await shelf.unshelve(repo, id, undefined, true);
  await shelf.markResolved(id, undefined, false);
  assert.equal(shelf.isConflicted(id), false);
  assert.ok(!shelf.list()[0].deleted);
  assert.equal(shelf.list().length, 1);
});

// ---------------------------------------------------------------- S6: stash files

test('stashFiles parses renames through parseNameStatus and keeps both revisions', async t => {
  const { sh, repo } = await setup(t);
  sh('git add f.txt && git commit -qm all');
  sh('git mv other.txt renamed.txt');
  sh('git stash push -m rename');
  const hash = sh('git rev-parse stash@{0}').trim();
  const files = await stashFiles(repo, hash);
  const r = files.find(f => f.status === 'R')!;
  assert.equal(r.oldPath, 'other.txt');
  assert.equal(r.path, 'renamed.txt');
  assert.equal(r.left, `${hash}^1`);
  assert.equal(r.right, hash);
});

test('chunk commit with --amend rewrites HEAD with the selected content only', async t => {
  const { dir, sh, repo, c, v, pick } = await setup(t);
  const { commit, index: idx } = partialContent(v, pick([2]));
  await commitChanges(repo, [c], 'amended', { ...opts, amend: true }, [{ change: c, mode: v.mode, content: commit, index: idx }]);
  assert.equal(sh('git rev-list --count HEAD').trim(), '1');
  assert.equal(sh('git log -1 --format=%s').trim(), 'amended');
  assert.equal(head(dir, 'f.txt'), ONLY_FIVE);
  assert.equal(status(dir), ' M f.txt\n', 'the other two changes are unstaged work tree changes');
});

test('staging area: a commit of thousands of staged files, with names that must stay literal', async t => {
  const { dir, sh, repo } = makeRepo(t);
  // More paths than fit on a command line: the index is read as a whole and filtered.
  const count = 5000;
  fs.mkdirSync(path.join(dir, 'many'));
  for (let i = 0; i < count; i++) fs.writeFileSync(path.join(dir, 'many', `f${i}.ts`), `content ${i}\n`);
  // "[id].ts" is a glob pattern unless paths are literal: it must not pull in "i.ts" or "d.ts".
  for (const name of ['[id].ts', 'i.ts', 'd.ts']) fs.writeFileSync(path.join(dir, name), `${name}\n`);
  sh('git add -A');
  await repo.refresh();
  const staged = repo.status.changes.filter(c => c.index === 'A');
  assert.equal(staged.length, count + 3);
  const selected = [...staged.filter(c => c.path.startsWith('many/')), staged.find(c => c.path === '[id].ts')!];
  await commitIndex(repo, selected, 'thousands', opts);
  const committed = sh('git show --name-status --format= HEAD').trim().split('\n');
  assert.equal(committed.length, count + 1, 'exactly the selected files are committed');
  assert.ok(committed.some(l => l.endsWith('\t[id].ts')), 'the literal name is committed');
  assert.ok(!committed.some(l => l.endsWith('\ti.ts') || l.endsWith('\td.ts')), 'names matching the glob are not');
  assert.equal(sh('git show HEAD:[id].ts'), '[id].ts\n', 'the committed content is the file\'s');
  // The other staged files stay staged, and nothing is left in the working tree as a change.
  assert.deepEqual(sh('git status --porcelain').trim().split('\n').sort(), ['A  d.ts', 'A  i.ts']);
});

test('index-only commit removes staged deletions without deleting a recreated working file', async t => {
  const { dir, sh, repo } = makeRepo(t);
  write(dir, 'a.txt', 'original');
  sh('git add a.txt');
  sh('git commit -qm initial');
  sh('git rm --cached -q a.txt');
  const state = await refresh(repo);
  await commitIndex(repo, state.changes, 'remove from index', opts);
  assert.equal(sh('git ls-tree HEAD a.txt'), '');
  assert.equal(read(dir, 'a.txt'), 'original');
});
