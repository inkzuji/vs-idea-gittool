import { test, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as vscode from 'vscode';
import { ConflictsController } from '../src/features/commit/conflicts';
import { Shelf } from '../src/features/commit/shelf';
import { LocalHistoryRecorder } from '../src/features/localHistory/recorder';
import { blockEdit, checkTarget, RestoreTarget, saveBeforeRestore, selectionRange } from '../src/features/localHistory/revert';
import { LocalHistoryStore } from '../src/features/localHistory/store';
import { Repository } from '../src/git/repository';
import { changeKey } from '../src/shared/commitProtocol';

function setup(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'igt-confirm-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.invalid');
  const repo = new Repository(root, path.join(root, '.git'), path.join(root, '.git'));
  t.after(() => repo.dispose());
  const write = (name: string, content: string) => fs.writeFileSync(repo.absPath(name), content);
  const read = (name: string) => fs.readFileSync(repo.absPath(name), 'utf8');
  return { root, git, repo, write, read };
}

async function conflicts(t: TestContext) {
  const sample = setup(t);
  const { git, repo, root, write } = sample;
  const names = ['[a].bin', 'b.txt', 'c.txt'];
  const stages = (name: string, side: string) => (name.endsWith('.bin') ? '\0' : '') + side + '\n';
  // Populate real unmerged index entries without performing a checkout or merge.
  let entries = '';
  for (const name of names) {
    for (const [i, side] of ['base', 'ours', 'theirs'].entries()) {
      if (name === 'c.txt' && side === 'theirs') continue;
      write(name, stages(name, side));
      entries += `100644 ${git('hash-object', '-w', name).trim()} ${i + 1}\t${name}\n`;
    }
    write(name, 'manual ' + name);
  }
  await repo.exec(['update-index', '--index-info'], { input: entries });
  await repo.refresh();
  assert.equal(repo.status.conflicts.length, names.length);
  Object.assign(vscode.window, { tabGroups: { onDidChangeTabs() {} }, showInformationMessage: async () => undefined });
  const controller = new ConflictsController({
    extension: { subscriptions: [], globalState: { get: (_: string, fallback: unknown) => fallback } },
    repos: { repositories: [repo], get: () => repo, onDidChangeRepository() {} },
  } as never);
  const keys = names.map(path => changeKey({ root, path }));
  controller['files'] = keys;
  await controller['capture'](repo.status.conflicts);
  return { ...sample, controller, keys, names, index: () => git('ls-files', '-u', '-z') };
}

test('cancel mixed accept preserves all work files, stages and previous progress', async t => {
  const { controller, index, read, keys, names } = await conflicts(t);
  await controller.accept([keys[1]], true);
  const before = names.map(read);
  const original = index();
  await controller.accept(keys, false);
  assert.deepEqual(names.map(read), before);
  assert.equal(index(), original);
  assert.deepEqual(controller['payload']().rows.filter(r => r.resolved).map(r => r.path), ['b.txt']);
  controller['discard']();
  assert.deepEqual(names.map(read), names.map(n => 'manual ' + n));
  assert.equal(index(), original);
});

test('binary and deleted choices can be reverted and apply only at finish', async t => {
  const { controller, index, read, keys, repo } = await conflicts(t);
  const original = index();
  await controller.accept(keys, false);
  assert.equal(controller['payload']().canFinish, true);
  assert.equal(read('[a].bin'), 'manual [a].bin');
  assert.equal(read('c.txt'), 'manual c.txt');
  assert.equal(index(), original);
  Object.assign(vscode.window, { showInformationMessage: async () => 'Revert' });
  await controller.revertResolution([keys[0]]);
  assert.equal(controller['payload']().canFinish, false);
  await controller.accept([keys[0]], true);
  await controller['finishResolution']();
  assert.equal(index(), '');
  assert.equal(read('[a].bin'), '\0ours\n');
  assert.equal(read('b.txt'), 'theirs\n');
  assert.ok(!fs.existsSync(repo.absPath('c.txt')));
});

for (const which of ['disk', 'index', 'dirty editor']) test(`external ${which} change blocks the entire finish`, async t => {
  const { controller, index, read, write, keys, git, repo } = await conflicts(t);
  await controller.accept(keys, false);
  if (which === 'disk') write('c.txt', 'external');
  if (which === 'index') git('add', 'c.txt');
  if (which === 'dirty editor') {
    Object.assign(vscode.workspace, { textDocuments: [{ isDirty: true, uri: vscode.Uri.file(repo.absPath('c.txt')) }] });
    t.after(() => { Object.assign(vscode.workspace, { textDocuments: [] }); });
  }
  const original = index();
  await assert.rejects(controller['finishResolution'](), /c.txt/);
  assert.equal(index(), original);
  assert.equal(read('[a].bin'), 'manual [a].bin');
  assert.equal(read('c.txt'), which === 'disk' ? 'external' : 'manual c.txt');
});

for (const partial of [false, true]) test(`conflicted ${partial ? 'partial' : 'full'} unshelve survives cancellation, reload and cleanup`, async t => {
  const { git, repo, write } = setup(t);
  const storage = vscode.Uri.file(fs.mkdtempSync(path.join(os.tmpdir(), 'igt-restore-')));
  const shelf = new Shelf(storage);
  const names = ['file.txt', 'other.txt'];
  for (const name of names) write(name, 'base\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  for (const name of names) write(name, 'shelved\n');
  await repo.refresh();
  const { id } = await shelf.shelve(repo, repo.status.changes, 'backup', false);
  const original = shelf.readPatch(id);
  const before = shelf.list();
  write(names[0], 'conflicting change\n');
  write(names[1], 'base\n');
  git('add', '-A');
  git('commit', '-qm', 'change');
  const result = await shelf.unshelve(repo, id, partial ? [names[0]] : undefined, true);
  assert.equal(result.conflicts, true);
  assert.equal(repo.status.conflicts[0].path, names[0]);
  const again = new Shelf(storage);
  again.cleanDeleted();
  assert.deepEqual(again.list(), before);
  assert.equal(again.readPatch(id), original);
});

// ---------------------------------------------------------------- Local History (F13)

function recorder(t: TestContext, root: string, repo?: Repository) {
  const storage = vscode.Uri.file(fs.mkdtempSync(path.join(os.tmpdir(), 'igt-lh-')));
  const repos = repo ? [repo] : [];
  // The stub has no workspace event API; the recorder only subscribes to them.
  const noop = () => ({ dispose() {} });
  Object.assign(vscode.workspace, {
    onDidChangeConfiguration: noop,
    onWillSaveTextDocument: noop,
    onDidSaveTextDocument: noop,
    onDidCreateFiles: noop,
    onWillDeleteFiles: noop,
    onDidDeleteFiles: noop,
    onDidRenameFiles: noop,
  });
  const rec = new LocalHistoryRecorder({
    extension: { subscriptions: [], globalStorageUri: storage },
    repos: { repositories: repos, getForFile: () => repo, onDidChangeRepositories() {}, onDidChangeRepository() {} },
  } as never);
  t.after(() => rec.dispose());
  return rec;
}

/** A recorded change of `p` from `before` to `after`, so that stateBefore(change) is `before`. */
function recorded(rec: LocalHistoryRecorder, p: string, before: string | null, after: string) {
  const b = before === null ? null : rec.store.putContent(before);
  const a = rec.store.putContent(after);
  return { event: rec.store.record({ kind: before === null ? 'create' : 'change', path: p, before: b, after: a }), before: b };
}

function mockDocs(t: TestContext, docs: { uri: vscode.Uri; isDirty: boolean; save?: () => Promise<boolean>; getText?: () => string; version?: number; isClosed?: boolean }[]) {
  Object.assign(vscode.workspace, { textDocuments: docs });
  t.after(() => { Object.assign(vscode.workspace, { textDocuments: [] }); });
  return docs;
}

test('saveBeforeRestore stops on a failed save and keeps every file untouched', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'igt-revert-'));
  const rec = recorder(t, root);
  const a = path.join(root, 'a.txt');
  const b = path.join(root, 'b.txt');
  fs.writeFileSync(a, 'one\n');
  fs.writeFileSync(b, 'two\n');
  recorded(rec, a, 'ONE\n', 'one\n');
  recorded(rec, b, 'TWO\n', 'two\n');
  const targets: RestoreTarget[] = [
    { path: a, state: rec.store.stateBefore(a, rec.store.events[0].id), expected: rec.readState(a) },
    { path: b, state: rec.store.stateBefore(b, rec.store.events[1].id), expected: rec.readState(b) },
  ];
  assert.equal(targets[0].state && rec.store.getContent(targets[0].state)!.toString(), 'ONE\n');
  let asked = '';
  Object.assign(vscode.window, { showWarningMessage: async (...args: unknown[]) => ((asked = String(args[0])), 'Save and Revert') });
  t.after(() => { Object.assign(vscode.window, { showWarningMessage: async () => undefined }); });
  // a.txt saves fine (its text reaches the disk), b.txt reports failure: nothing may be reverted.
  const docA = { uri: vscode.Uri.file(a), isDirty: true, version: 1, getText: () => 'dirty a', save: async () => (fs.writeFileSync(a, 'dirty a'), (docA.isDirty = false), true) };
  const docB = { uri: vscode.Uri.file(b), isDirty: true, version: 1, getText: () => 'dirty b', save: async () => false };
  mockDocs(t, [docA, docB]);
  await assert.rejects(saveBeforeRestore(targets, p => rec.readState(p)), /Could not save .*b\.txt/);
  assert.equal(docA.isDirty, false, 'the first document was saved before the second failed');
  assert.equal(fs.readFileSync(a, 'utf8'), 'dirty a', 'a.txt is only saved, not reverted');
  assert.equal(fs.readFileSync(b, 'utf8'), 'two\n');
  assert.match(asked, /2 files have unsaved changes/);
});

test('saveBeforeRestore stops when the document stays dirty after save() returned true', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'igt-revert-'));
  const rec = recorder(t, root);
  const p = path.join(root, 'c.txt');
  fs.writeFileSync(p, 'cur\n');
  recorded(rec, p, 'old\n', 'cur\n');
  const target: RestoreTarget = { path: p, state: rec.store.stateBefore(p, rec.store.events[0].id), expected: rec.readState(p) };
  Object.assign(vscode.window, { showWarningMessage: async () => 'Save and Revert' });
  t.after(() => { Object.assign(vscode.window, { showWarningMessage: async () => undefined }); });
  const doc = mockDocs(t, [{ uri: vscode.Uri.file(p), isDirty: true, version: 1, getText: () => 'still dirty', save: async () => true }])[0];
  await assert.rejects(saveBeforeRestore([target], q => rec.readState(q)), /Could not save/);
  assert.ok(doc.isDirty);
  assert.equal(fs.readFileSync(p, 'utf8'), 'cur\n');
});

test('saveBeforeRestore stops on an external edit that happens during the save', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'igt-revert-'));
  const rec = recorder(t, root);
  const p = path.join(root, 'd.txt');
  fs.writeFileSync(p, 'cur\n');
  recorded(rec, p, 'old\n', 'cur\n');
  const target: RestoreTarget = { path: p, state: rec.store.stateBefore(p, rec.store.events[0].id), expected: rec.readState(p) };
  Object.assign(vscode.window, { showWarningMessage: async () => 'Save and Revert' });
  t.after(() => { Object.assign(vscode.window, { showWarningMessage: async () => undefined }); });
  // The save writes the editor text and clears the dirty flag, then a formatter rewrites the file on disk.
  const doc = { uri: vscode.Uri.file(p), isDirty: true, version: 1, getText: () => 'from editor', save: async () => true };
  doc.save = async () => {
    fs.writeFileSync(p, 'from editor');
    fs.writeFileSync(p, 'formatted by someone else');
    doc.isDirty = false;
    return true;
  };
  mockDocs(t, [doc]);
  await assert.rejects(saveBeforeRestore([target], q => rec.readState(q)), /File changed since the preview/);
  assert.equal(fs.readFileSync(p, 'utf8'), 'formatted by someone else', 'the external edit is preserved');
});

test('saveBeforeRestore returns false when the user declines, and nothing is saved', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'igt-revert-'));
  const rec = recorder(t, root);
  const p = path.join(root, 'e.txt');
  fs.writeFileSync(p, 'cur\n');
  recorded(rec, p, 'old\n', 'cur\n');
  const target: RestoreTarget = { path: p, state: rec.store.stateBefore(p, rec.store.events[0].id), expected: rec.readState(p) };
  Object.assign(vscode.window, { showWarningMessage: async () => undefined });
  t.after(() => { Object.assign(vscode.window, { showWarningMessage: async () => undefined }); });
  let saves = 0;
  mockDocs(t, [{ uri: vscode.Uri.file(p), isDirty: true, version: 1, getText: () => 'x', save: async () => ((saves = true), true) }]);
  assert.equal(await saveBeforeRestore([target], q => rec.readState(q)), false);
  assert.equal(saves, 0);
});

test('recorder.apply writes nothing when any snapshot is missing', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'igt-revert-'));
  const rec = recorder(t, root);
  const a = path.join(root, 'a.txt');
  const b = path.join(root, 'b.txt');
  fs.writeFileSync(a, 'one\n');
  fs.writeFileSync(b, 'two\n');
  recorded(rec, a, 'ONE\n', 'one\n');
  recorded(rec, b, 'TWO\n', 'two\n');
  const beforeA = rec.store.stateBefore(a, rec.store.events[0].id);
  const beforeB = rec.store.stateBefore(b, rec.store.events[1].id);
  // Drop the snapshot of the second file.
  const file = path.join(rec.store.dir, 'content', beforeB!.slice(0, 2), beforeB!.slice(2));
  const parked = path.join(rec.store.dir, 'parked');
  fs.renameSync(file, parked);
  t.after(() => fs.renameSync(parked, file));
  const targets: RestoreTarget[] = [
    { path: a, state: beforeA, expected: rec.readState(a) },
    { path: b, state: beforeB, expected: rec.readState(b) },
  ];
  await assert.rejects(rec.apply(targets, 'Revert'), /Content of .*b\.txt is not available/);
  assert.equal(fs.readFileSync(a, 'utf8'), 'one\n', 'the first file was not written');
  assert.equal(fs.readFileSync(b, 'utf8'), 'two\n');
  assert.equal(rec.store.events.filter(e => e.kind === 'system').length, 0, 'no revert label was recorded');
});

test('recorder.apply checks every target against its expected state before the first write', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'igt-revert-'));
  const rec = recorder(t, root);
  const a = path.join(root, 'a.txt');
  const b = path.join(root, 'b.txt');
  fs.writeFileSync(a, 'one\n');
  fs.writeFileSync(b, 'two\n');
  recorded(rec, a, 'ONE\n', 'one\n');
  recorded(rec, b, 'TWO\n', 'two\n');
  const targets: RestoreTarget[] = [
    { path: a, state: rec.store.stateBefore(a, rec.store.events[0].id), expected: rec.readState(a) },
    { path: b, state: rec.store.stateBefore(b, rec.store.events[1].id), expected: rec.readState(b) },
  ];
  // External edit of the second file after the targets were prepared.
  fs.writeFileSync(b, 'external\n');
  await assert.rejects(rec.apply(targets, 'Revert'), /File changed since the preview/);
  assert.equal(fs.readFileSync(a, 'utf8'), 'one\n');
  assert.equal(fs.readFileSync(b, 'utf8'), 'external\n');
});

test('recorder.apply reverts and records one group, moving deleted files to the trash', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'igt-revert-'));
  const rec = recorder(t, root);
  const a = path.join(root, 'a.txt');
  const d = path.join(root, 'gone.txt');
  fs.writeFileSync(a, 'one\n');
  fs.writeFileSync(d, 'delete me\n');
  recorded(rec, a, 'ONE\n', 'one\n');
  recorded(rec, d, null, 'delete me\n');
  const targets: RestoreTarget[] = [
    { path: a, state: rec.store.stateBefore(a, rec.store.events[0].id), expected: rec.readState(a) },
    { path: d, state: rec.store.stateBefore(d, rec.store.events[1].id), expected: rec.readState(d) },
  ];
  assert.equal(targets[1].state, null);
  const before = rec.store.events.length;
  await rec.apply(targets, 'Revert');
  assert.equal(fs.readFileSync(a, 'utf8'), 'ONE\n');
  assert.ok(!fs.existsSync(d), 'the file left the work tree');
  const recorded_now = rec.store.events.slice(before);
  assert.equal(recorded_now[0].kind, 'system');
  assert.equal(recorded_now[0].label, 'Revert');
  assert.deepEqual(recorded_now.slice(1).map(e => e.kind), ['change', 'delete']);
  assert.ok(recorded_now.slice(1).every(e => e.group === recorded_now[1].group), 'one undo group');
  assert.equal(rec.store.stateAfter(a, recorded_now[1].id), targets[0].state);
  assert.equal(rec.store.stateAfter(d, recorded_now[2].id), null);
});

test('checkTarget refuses a path whose parent became a symlink or a file, and a dirty editor', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'igt-revert-'));
  const rec = recorder(t, root);
  const dir = path.join(root, 'dir');
  const p = path.join(dir, 'f.txt');
  fs.mkdirSync(dir);
  fs.writeFileSync(p, 'x\n');
  const target: RestoreTarget = { path: p, state: null, expected: rec.readState(p) };
  assert.doesNotThrow(() => checkTarget(target, q => rec.readState(q)));
  // A file replaces the directory: writing would follow it.
  const other = path.join(root, 'other');
  fs.renameSync(dir, other);
  fs.writeFileSync(dir, 'not a directory');
  assert.throws(() => checkTarget(target, q => rec.readState(q)), /File changed since the preview/);
  // Restore the directory (the file that took its place is kept aside under another name).
  fs.renameSync(dir, path.join(root, 'dir-as-file'));
  fs.renameSync(other, dir);
  mockDocs(t, [{ uri: vscode.Uri.file(p), isDirty: true }]);
  assert.throws(() => checkTarget(target, q => rec.readState(q), false), /File changed since the preview/);
  assert.doesNotThrow(() => checkTarget(target, q => rec.readState(q), true));
});

// ---------------------------------------------------------------- Local History alignment

test('purge keeps the last N days with file changes; idle days and labels do not count', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-purge-'));
  const s = new LocalHistoryStore(dir);
  const day = 86400_000;
  const now = Date.now();
  const v = s.putContent('v');
  const at = (daysAgo: number, path: string, ts?: number) => s.record({ kind: 'change', path, before: null, after: v, ts: ts ?? now - daysAgo * day });
  // Edits on 4 active days spread over 12 calendar days, plus a label on an idle day.
  at(11, '/w/a');
  at(9, '/w/b');
  at(1, '/w/c');
  at(0, '/w/d');
  s.record({ kind: 'label', label: 'idle day', ts: now - 5 * day });
  const expired = s.purge(3, now);
  // A budget of 3 keeps the 3 most recent days with edits: 9 days ago, yesterday and today.
  assert.deepEqual(s.events.map(e => e.path).filter(Boolean), ['/w/b', '/w/c', '/w/d'], 'only the oldest active day is dropped');
  assert.equal(s.events.some(e => e.kind === 'label'), true, 'labels inside the kept range stay');
  assert.equal(expired.length, 0, 'the content is still referenced');
  assert.equal(new LocalHistoryStore(dir).events.length, 4);
  // The same history with a 4-day budget survives entirely.
  const s2 = new LocalHistoryStore(fs.mkdtempSync(path.join(os.tmpdir(), 'lh-purge-')));
  const v2 = s2.putContent('v');
  for (const [d, p] of [[11, 'a'], [9, 'b'], [1, 'c'], [0, 'd']] as [number, string][]) s2.record({ kind: 'change', path: `/w/${p}`, before: null, after: v2, ts: now - d * day });
  assert.equal(s2.purge(4, now).length, 0);
  assert.equal(s2.events.length, 4);
});

test('purge detaches unreferenced content instead of deleting it, and 0 disables it', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-purge-'));
  const s = new LocalHistoryStore(dir);
  const now = Date.now();
  const day = 86400_000;
  const old = s.putContent('old');
  const fresh = s.putContent('fresh');
  s.record({ kind: 'create', path: '/w/o', before: null, after: old, ts: now - 10 * day });
  // Six active days so that the oldest is beyond the default budget of 5.
  for (let i = 0; i < 6; i++) s.record({ kind: 'change', path: '/w/f', before: fresh, after: fresh, ts: now - i * day });
  assert.deepEqual(s.purge(0, now), [], '0 keeps everything');
  const expired = s.purge(5, now);
  assert.equal(expired.length, 1, 'exactly the orphaned blob was detached');
  assert.ok(expired[0].startsWith(path.join(dir, 'expired-')), 'moved aside inside the store, not deleted');
  assert.equal(fs.readFileSync(expired[0], 'utf8'), 'old');
  assert.equal(s.getContent(old), undefined);
  assert.equal(s.getContent(fresh)!.toString(), 'fresh');
});

test('getContent rejects a hash whose stored bytes differ (corrupted snapshot)', t => {
  const s = new LocalHistoryStore(fs.mkdtempSync(path.join(os.tmpdir(), 'lh-content-')));
  const h = s.putContent('abc');
  fs.writeFileSync(path.join(s.dir, 'content', h.slice(0, 2), h.slice(2)), 'tampered');
  assert.equal(s.getContent(h), undefined);
  assert.equal(s.getContent('not-a-hash'), undefined);
});

/** Applies a blockEdit to the current text like the WorkspaceEdit would. */
function applyEdit(current: string, edit: { from: number; to: number; text: string }) {
  return current.slice(0, edit.from) + edit.text + current.slice(edit.to);
}

test('blockEdit produces one minimal edit and keeps EOL and the final newline', () => {
  const old = 'a\nb\nc\nd\n';
  const eol = '\n';
  // Whole file: only the changed line is inside the edit range.
  const whole = blockEdit(old, 'a\nB\nc\nd\n', eol)!;
  assert.deepEqual({ from: whole.from, to: whole.to }, { from: 2, to: 4 });
  assert.equal(applyEdit('a\nB\nc\nd\n', whole), old);
  assert.equal(whole.length, 0);
  // A selection [1, 3) of the current text is replaced by the old block only.
  const cur = 'a\nX\nY\nc\nd\n';
  const sel = blockEdit(old, cur, eol, [1, 3])!;
  assert.equal(applyEdit(cur, sel), old);
  assert.equal(sel.from, 2, 'the first line stays outside the edit');
  assert.equal(sel.length, -1, 'two lines become one');
  // Only the selection changes; the rest of the current text is kept.
  const partial = blockEdit('1\n2\n3\n4\n', '1\nX\n3\n4\n', eol, [1, 2])!;
  assert.equal(applyEdit('1\nX\n3\n4\n', partial), '1\n2\n3\n4\n');
  assert.deepEqual({ from: partial.from, to: partial.to, text: partial.text }, { from: 2, to: 4, text: '2\n' }, 'the whole line including its EOL');
  // With a hunk index only that hunk of the selection is reverted.
  const hunk = blockEdit('1\n2\n3\n4\n', '1\nX\n3\nY\n', eol, [1, 4], 1)!;
  assert.equal(applyEdit('1\nX\n3\nY\n', hunk), '1\nX\n3\n4\n', 'the second hunk of the selection only');
  assert.equal(blockEdit('1\n2\n3\n4\n', '1\nX\n3\nY\n', eol, [1, 4], 2), undefined, 'a hunk index past the end yields no edit');
  // CRLF and a missing final newline are preserved.
  const crlf = blockEdit('a\r\nb', 'a\r\nB', '\r\n')!;
  assert.deepEqual({ from: crlf.from, to: crlf.to, text: crlf.text }, { from: 3, to: 4, text: 'b' });
  assert.equal(applyEdit('a\r\nB', crlf), 'a\r\nb');
  const grown = blockEdit('a\nb\n', 'a\nb\nc\n', eol)!;
  assert.equal(grown.length, -1);
  assert.deepEqual({ from: grown.from, to: grown.to, text: grown.text }, { from: 4, to: 6, text: '' });
  assert.equal(applyEdit('a\nb\nc\n', grown), 'a\nb\n');
  assert.equal(blockEdit('same\n', 'same\n', eol), undefined, 'no-op yields no edit');
  assert.equal(blockEdit('a\n', 'a\n', eol, [5, 9]), undefined, 'an out-of-range selection yields no edit');
  assert.equal(blockEdit('a\nb\n', 'a\nB\n', eol, [0, 2], 7), undefined, 'a missing hunk yields no edit');
});

test('selectionRange keeps a selection inside an equal-length replacement', () => {
  const old = ['1', '2', '3', '4'];
  const current = ['1', 'TWO', 'THREE', '4'];
  // mapRangeBack widens [2, 3) to the whole block [1, 3); the selection stays on the one line.
  assert.deepEqual(selectionRange(old, current, [2, 3]), [2, 3]);
  assert.deepEqual(selectionRange(old, current, [1, 3]), [1, 3]);
  // A block with a different length cannot be narrowed: mapRangeBack's answer is kept.
  const current2 = ['1', 'TWO', 'THREE', '3', '4'];
  assert.deepEqual(selectionRange(old, current2, [1, 3]), [1, 2]);
  // Inside an equal-length block an unchanged line maps to itself.
  const current3 = ['1', '2', 'THREE', '4'];
  assert.deepEqual(selectionRange(old, current3, [0, 2]), [0, 2]);
});

test('stateBefore / stateAfter resolve rename events and labels around them', () => {
  const s = new LocalHistoryStore(fs.mkdtempSync(path.join(os.tmpdir(), 'lh-state-')));
  const v1 = s.putContent('1');
  const v2 = s.putContent('2');
  const create = s.record({ kind: 'create', path: '/w/a', before: null, after: v1 });
  const change = s.record({ kind: 'change', path: '/w/a', before: v1, after: v2 });
  const rename = s.record({ kind: 'rename', oldPath: '/w/a', path: '/w/b', before: v2, after: v2 });
  assert.equal(s.stateBefore('/w/a', create.id), null);
  assert.equal(s.stateAfter('/w/a', create.id), v1);
  assert.equal(s.stateBefore('/w/a', change.id), v1);
  assert.equal(s.stateBefore('/w/a', rename.id), v2);
  assert.equal(s.stateBefore('/w/b', rename.id), null, 'b did not exist before the rename');
  assert.equal(s.stateAfter('/w/b', rename.id), v2);
  assert.equal(s.stateAfter('/w/a', rename.id), null);
  assert.equal(s.stateAfter('/w/a', change.id + 100), null, 'later: a is gone');
});
