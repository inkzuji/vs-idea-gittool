import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Repository } from '../../git/repository';
import { CommitChunk } from '../../shared/commitProtocol';
import { buildChanges } from '../../shared/intellijDiff';
import { translate } from '../../shared/l10n';
import { Change } from '../../shared/types';

/** Keep each terminator on its own line, including a missing final newline. */
export function lines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function digest(data: unknown) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

export function chunks(before: string, after: string): CommitChunk[] {
  const a = lines(before), b = lines(after);
  return buildChanges(a, b).map(({ line0, line1, deleted, inserted }) => {
    const rows = Array.from({ length: Math.max(deleted, inserted) }, (_, i) => ({
      before: i < deleted ? a[line0 + i] : undefined,
      after: i < inserted ? b[line1 + i] : undefined,
    }));
    // Local coordinates stay fixed when other chunks of the file are committed.
    return { id: `${digest(rows)}:${line1}`, start: line0, localStart: line1, rows };
  });
}

export function staleChunks() {
  return new Error(translate('The file, index or HEAD changed. Reopen the diff and select the changes again.'));
}

export interface ChunkSelection {
  version: string;
  selected: number[][];
}

export interface Versions {
  path: string;
  mode: string;
  head: string;
  index: string;
  local: string;
  version: string;
}

function unsupported() {
  return new Error(translate('Select a modified UTF-8 text file without filters to edit individual changes.'));
}

function decode(b: Buffer) {
  const text = b.toString('utf8');
  if (b.length > 2 * 1024 * 1024 || text.includes('\0') || !Buffer.from(text).equals(b) || lines(text).length > 50000) throw unsupported();
  return text;
}

/** Read only real stage-0 files. Never infer a missing blob from an empty string. */
export async function readVersions(repo: Repository, c: Change): Promise<Versions> {
  if (repo.root !== c.root || c.status !== 'M' || c.oldPath || repo.relPath(path.join(repo.root, c.path)) !== c.path) throw unsupported();
  const file = path.join(repo.root, c.path);
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024 || await fs.realpath(file) !== file) throw unsupported();
  const opts = { quiet: true };
  const [tree, entry, attrs, raw] = await Promise.all([
    repo.execText(['--literal-pathspecs', 'ls-tree', '-z', 'HEAD', '--', c.path], opts),
    repo.execText(['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', c.path], opts),
    repo.execText(['check-attr', '-z', 'filter', 'working-tree-encoding', 'ident', 'text', 'eol', 'diff', '--', c.path], opts),
    fs.readFile(file),
  ]);
  const h = /^(100644|100755) blob (\w+)\t/.exec(tree), i = /^(100644|100755) (\w+) 0\t/.exec(entry);
  const attr = attrs.split('\0').filter((_, n) => n % 3 === 2);
  if (!h || !i || attr.slice(0, 3).some(v => !['unspecified', 'unset'].includes(v)) || attr[5] === 'unset') throw unsupported();
  const blob = async (id: string) => decode((await repo.exec(['cat-file', 'blob', id], { binary: true, quiet: true })).buffer!);
  const head = await blob(h[2]);
  const index = i[2] === h[2] ? head : await blob(i[2]);
  // Use Git's clean conversion as the authority for CRLF, including .gitattributes.
  let local = decode(raw);
  const clean = (await repo.execText(['hash-object', `--path=${c.path}`, '--stdin'], { input: raw, quiet: true })).trim();
  const hash = async (text: string) => (await repo.execText(['hash-object', '--stdin'], { input: text, quiet: true })).trim();
  if (clean !== await hash(local)) {
    local = local.replace(/\r\n/g, '\n');
    if (clean !== await hash(local)) throw unsupported();
  }
  return { path: c.path, mode: i[1], head, index, local, version: digest([tree, entry, clean, raw.toString('base64')]) };
}

/** Each base line has a replacement (possibly empty) and a gap for insertions before it. */
interface Edits {
  replacements: Map<number, string>;
  insertions: Map<number, string[]>;
}

function edits(blocks: CommitChunk[], selected?: number[][]): Edits {
  const replacements = new Map<number, string>(), insertions = new Map<number, string[]>();
  if (selected && blocks.length !== selected.length) throw staleChunks();
  blocks.forEach((b, j) => {
    const pick = selected && new Set(selected[j]);
    let at = b.start;
    b.rows.forEach(({ before, after }, k) => {
      if (!pick || pick.delete(k)) {
        if (before !== undefined) replacements.set(at, after ?? '');
        else {
          if (!insertions.has(at)) insertions.set(at, []);
          insertions.get(at)!.push(after!);
        }
      }
      if (before !== undefined) at++;
    });
    if (pick?.size) throw staleChunks();
  });
  return { replacements, insertions };
}

function render(base: string, e: Edits) {
  const original = lines(base);
  const out: string[] = [];
  for (let n = 0; n <= original.length; n++) {
    out.push(...(e.insertions.get(n) ?? []));
    if (n < original.length) out.push(e.replacements.get(n) ?? original[n]);
  }
  return out.join('');
}

export function partialContent(v: Versions, pick: ChunkSelection) {
  if (v.version !== pick.version || !pick.selected.some(rows => rows.length)) throw staleChunks();
  const blocks = chunks(v.head, v.local);
  const selected = edits(blocks, pick.selected);
  const commit = render(v.head, selected);
  if (commit === v.head) throw staleChunks();
  const staged = edits(chunks(v.head, v.index));
  const overlap = () => new Error(translate('The selection overlaps different staged changes. Review the index in the staging area first.'));
  for (const [at, text] of selected.replacements) {
    if (staged.replacements.has(at) && staged.replacements.get(at) !== text) throw overlap();
    staged.replacements.set(at, text);
  }
  for (const [at, added] of selected.insertions) {
    const existing = staged.insertions.get(at);
    if (!existing) staged.insertions.set(at, added);
    else if (existing.join('') !== added.join('')) {
      // Both sets must align unambiguously with the local insertion, in original order.
      const all = edits(blocks).insertions.get(at)!;
      const keep = new Set<number>();
      for (const subset of [existing, added]) {
        let pos = -1;
        for (const line of subset) {
          pos = all.indexOf(line, pos + 1);
          if (pos < 0 || all.lastIndexOf(line) !== pos) throw overlap();
          keep.add(pos);
        }
      }
      staged.insertions.set(at, all.filter((_, n) => keep.has(n)));
    }
  }
  return { commit, index: render(v.head, staged) };
}

export function applyChunk(v: Versions, staged: boolean, id: string) {
  const source = staged ? v.head : v.index;
  const blocks = chunks(source, staged ? v.index : v.local);
  if (!blocks.some(b => b.id === id)) throw staleChunks();
  return render(source, edits(blocks.filter(b => staged ? b.id !== id : b.id === id)));
}

export async function indexRecord(repo: Repository, file: string, mode: string, text: string) {
  const oid = (await repo.execText(['hash-object', '-w', '--stdin'], { input: text, quiet: true })).trim();
  return `${mode} ${oid}\t${file}\0`;
}

export async function saveIndex(repo: Repository, c: Change, version: string, text: string) {
  const now = await readVersions(repo, c);
  if (version !== now.version || text.includes('\0')) throw staleChunks();
  const input = await indexRecord(repo, c.path, now.mode, text);
  await repo.exec(['update-index', '-z', '--index-info'], { input });
}
