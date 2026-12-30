import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { translate } from '../../shared/l10n';
import { DiffBlock, diffLines, mapRangeBack, splitLines } from '../../shared/lineDiff';
import { FileState, LocalHistoryStore, normPath } from './store';

export interface RestoreTarget {
  path: string;
  state: FileState;
  expected: FileState;
}

export function stale(p: string) {
  return new Error(translate('File changed since the preview. Refresh Local History and try again. {0}', p));
}

export function openDocument(p: string) {
  return vscode.workspace.textDocuments?.find(d => d.uri.scheme === 'file' && normPath(d.uri.fsPath) === p);
}

/** Never write through a parent path that is not a directory (a file took the place of a folder). */
export function checkTarget(target: RestoreTarget, readState: (p: string) => FileState, allowDirty = false) {
  const p = target.path;
  const root = vscode.workspace.getWorkspaceFolder?.(vscode.Uri.file(p))?.uri.fsPath;
  for (let dir = path.dirname(p); dir !== root && dir !== path.dirname(dir); dir = path.dirname(dir)) {
    // statSync follows symlinks: system folders such as /var and /tmp are links on macOS.
    const st = fs.statSync(dir, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) throw stale(p);
  }
  if (target.expected === undefined || readState(p) !== target.expected || (!allowDirty && openDocument(p)?.isDirty)) throw stale(p);
}

export function restoreContent(store: LocalHistoryStore, target: RestoreTarget) {
  if (target.state === null) return null;
  const data = target.state && store.getContent(target.state);
  if (!data) throw new Error(translate('Content of {0} is not available', target.path));
  return data;
}

/** Saving a dirty editor can fire formatters, file watchers and more edits. Verify all
 * results against what was approved before handing any paths to the disk writer. */
export async function saveBeforeRestore(targets: RestoreTarget[], readState: (p: string) => FileState) {
  const dirty = targets.flatMap(target => {
    const doc = openDocument(target.path);
    return doc?.isDirty ? [{ target, doc, text: doc.getText(), version: doc.version }] : [];
  });
  if (!dirty.length) return true;
  const save = translate('Save and Revert');
  const answer = await vscode.window.showWarningMessage(
    dirty.length === 1
      ? translate('Cannot revert because {0} has unsaved changes.', path.basename(dirty[0].target.path))
      : translate('Cannot revert because {0} files have unsaved changes.', dirty.length),
    { modal: true, detail: translate('Save or discard the changes first.') },
    save,
  );
  if (answer !== save) return false;
  for (const target of targets) checkTarget(target, readState, true);
  for (const { target, doc, text, version } of dirty) {
    checkTarget(target, readState, true);
    if (doc.isClosed || doc.version !== version || doc.getText() !== text || !doc.isDirty) throw stale(target.path);
    if (!(await doc.save()) || doc.isDirty) throw new Error(translate('Could not save {0}. Revert stopped.', target.path));
    const saved = readState(target.path);
    if (!saved || doc.getText() !== text || fs.readFileSync(target.path, 'utf8').replace(/^\uFEFF/, '') !== text) throw stale(target.path);
    target.expected = saved;
  }
  return true;
}

/** Keep a selection inside an equal-length replacement instead of widening to adjacent lines. */
export function selectionRange(old: string[], current: string[], [start, end]: [number, number]): [number, number] {
  const blocks = diffLines(old, current);
  const [a, b] = mapRangeBack(blocks, start, end);
  const boundary = (line: number, fallback: number) => {
    const block = blocks.find(d => d.b0 < line && line < d.b1 && d.a1 - d.a0 === d.b1 - d.b0);
    return block ? block.a0 + line - block.b0 : fallback;
  };
  return [boundary(start, a), boundary(end, b)];
}

/** The lines covered by the first to the last change: `[a0, a1)` in old and `[b0, b1)` in current. */
function changedSpan(blocks: DiffBlock[]): [[number, number], [number, number]] {
  if (!blocks.length) return [[0, 0], [0, 0]];
  return [[blocks[0].a0, blocks[blocks.length - 1].a1], [blocks[0].b0, blocks[blocks.length - 1].b1]];
}

/** Calculate a single, undoable text edit. Keep the editor's EOL and final newline. */
export function blockEdit(oldText: string, currentText: string, eol: string, selection?: [number, number], hunk?: number) {
  const old = splitLines(oldText);
  const current = splitLines(currentText);
  let [start, end] = selection ?? [0, current.length];
  if (start < 0 || start > end || end > current.length) return undefined;
  let a: number;
  let b: number;
  if (selection) {
    [a, b] = selectionRange(old, current, selection);
  } else {
    // Without a selection the whole file is reverted, but the edit only covers the changed lines.
    const span = changedSpan(diffLines(old, current));
    [a, b] = span[0];
    [start, end] = span[1];
  }
  let replacement = old.slice(a, b);
  if (hunk !== undefined) {
    const change = diffLines(replacement, current.slice(start, end))[hunk];
    if (!change) return undefined;
    replacement = replacement.slice(change.a0, change.a1);
    end = start + change.b1;
    start += change.b0;
  }
  const prefix = current.slice(0, start);
  const suffix = current.slice(end);
  const finalEol = /[\r\n]$/.test(currentText || oldText);
  const result = [...prefix, ...replacement, ...suffix];
  const next = result.join(eol) + (result.length && finalEol ? eol : '');
  if (next === currentText) return undefined;
  const from = Math.min(prefix.length ? prefix.join(eol).length + eol.length : 0, currentText.length, next.length);
  const tail = suffix.length ? suffix.join(eol).length + (finalEol ? eol.length : 0) : 0;
  return { from, to: currentText.length - tail, text: next.slice(from, next.length - tail), length: result.length - current.length };
}
