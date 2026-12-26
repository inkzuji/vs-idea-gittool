import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { MergeSessionFile } from '../src/features/commit/conflicts';

function conflictFile() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'igt-conflict-')), 'manual.txt');
  const original = Buffer.from('\ufeffmanual edit\r\n<<<<<<< HEAD\r\nours\r\n=======\r\ntheirs\r\n>>>>>>> other\r\n');
  fs.writeFileSync(file, original);
  return { file, original, session: new MergeSessionFile(file) };
}

test('discard restores exact pre-dialog bytes after multiple partial saves', () => {
  const { file, original, session } = conflictFile();
  session.save('first');
  session.save('second');
  assert.equal(fs.readFileSync(file, 'utf8'), 'second');
  session.restore();
  assert.deepEqual(fs.readFileSync(file), original);
  assert.equal(session.saved, false);
});

test('external edits block merge writes, discard and staging', () => {
  const { file, session } = conflictFile();
  session.save('partial');
  fs.writeFileSync(file, 'external');
  assert.throws(() => session.save('resolved'), /manual.txt/);
  assert.throws(() => session.restore(), /manual.txt/);
  assert.throws(() => session.checkUnchanged(), /manual.txt/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'external');
});
