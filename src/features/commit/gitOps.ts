import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Repository } from '../../git/repository';
import { parseNameStatus } from '../../git/nameStatus';
import { splitNul } from '../../git/exec';
import { shortHash } from '../../host/gitContent';
import { translate } from '../../shared/l10n';
import { Change } from '../../shared/types';
import { autosquashSelected } from '../ops/engine';
import { ensureUnprotected } from '../ops/protection';
import { indexRecord } from './chunks';

export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export interface CommitOptions {
  amend: boolean;
  expectedHead?: string;
  /** "Name <email>" override. */
  author?: string;
  signOff: boolean;
  gpgSign: boolean;
  signingKey?: string;
  /** Run Git hooks (when false, --no-verify). */
  runHooks: boolean;
  /** Commit renames separately first ("Create extra commit with file movements"). */
  extraMoveCommit?: boolean;
}

// NUL separates names, but Git still interprets glob characters unless pathspecs are literal.
const literalPaths = { GIT_LITERAL_PATHSPECS: '1' };

function nulList(paths: string[]) {
  return paths.join('\0') + '\0';
}

function tmpFile(prefix: string, content?: string | Buffer) {
  const f = path.join(os.tmpdir(), `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  if (content !== undefined) fs.writeFileSync(f, content);
  return f;
}

/** All paths touched by the changes (both sides of renames). */
export function changePaths(changes: Change[]): string[] {
  const set = new Set<string>();
  for (const c of changes) {
    set.add(c.path);
    if (c.oldPath) set.add(c.oldPath);
  }
  return [...set];
}

function staleSelection() {
  return new Error(translate('The selected files have changed. Refresh the list and select them again.'));
}

/** `status -unormal` collapses untracked directories. Freeze the non-ignored leaves before any write. */
export async function resolveSelectedFiles(repo: Repository, changes: Change[]): Promise<Change[]> {
  if (changes.some(c => c.root !== repo.root || c.status === '!' || !c.path)) throw staleSelection();
  const untracked = changes.filter(c => c.status === '?');
  if (!untracked.length) return changes;

  const paths = untracked.map(c => c.path);
  // Keep large selections below the OS argument limit. Only explicitly requested paths are used below.
  const args = ['ls-files', '--others', '--exclude-standard', '-z', '--'];
  if (paths.join('\0').length < 24000) args.push(...paths);
  const candidates = splitNul(await repo.execText(args, { env: literalPaths, quiet: true }));
  const requested = new Set(paths);
  const found = new Set<string>();
  const result = changes.filter(c => c.status !== '?');
  for (const file of candidates) {
    // An embedded repository can be reported as a directory even without --directory.
    if (file.endsWith('/')) continue;
    let selected = requested.has(file);
    if (selected) found.add(file);
    for (let i = file.indexOf('/'); i >= 0; i = file.indexOf('/', i + 1)) {
      const dir = file.slice(0, i + 1);
      if (requested.has(dir)) {
        found.add(dir);
        selected = true;
      }
    }
    if (selected) result.push({ root: repo.root, status: '?', path: file });
  }
  if (found.size !== requested.size) throw staleSelection();
  return result;
}

/** Adds files to git (Add to VCS). */
export async function addFiles(repo: Repository, paths: string[], force = false) {
  if (!paths.length) return;
  await repo.exec(['add', ...(force ? ['-f'] : []), '--pathspec-from-file=-', '--pathspec-file-nul'], { env: literalPaths, input: nulList(paths) });
}

/** Recheck the actual HEAD at the write boundary, even for direct index and chunk commits. */
export async function verifyAmendHead(repo: Repository, expectedHead?: string) {
  const head = (await repo.execText(['rev-parse', '--verify', 'HEAD'], { quiet: true })).trim();
  if (!head || (expectedHead && expectedHead !== head)) throw new Error(translate('Branch changed. Refresh and retry.'));
  await ensureUnprotected(repo, [head]);
  return head;
}

/** A file committed partially: `content` is HEAD plus the selected chunks, `index` the index plus the same chunks. */
export interface PartialFile {
  change: Change;
  /** File mode of the index entry (100644 / 100755). */
  mode: string;
  content: string;
  index: string;
}

/**
 * Commits exactly the given changes, like IntelliJ with the staging area disabled:
 * unversioned files are added, then `git commit --only` takes the work tree state of the paths.
 * During a merge a partial commit is impossible, so the paths are staged and the whole index is committed.
 *
 * With `partial` (chunk or line selection) the commit is built in a temporary index instead: whole files at
 * their work tree state, partial files with the selected content only. The real index then keeps the
 * staged changes of the partial files (plus the selection); the work tree is never touched.
 */
export async function commitChanges(repo: Repository, changes: Change[], message: string, opts: CommitOptions, partial: PartialFile[] = []): Promise<void> {
  if (opts.amend) await verifyAmendHead(repo, opts.expectedHead);
  const merging = repo.detectOperation() === 'merge' || repo.detectOperation() === 'cherry-pick' || repo.detectOperation() === 'revert';
  // A merge commits the whole index: chunk selections cannot be honored.
  if (merging) changes = [...changes, ...partial.map(p => p.change)], (partial = []);
  else if (partial.length) changes = changes.filter(c => !partial.some(p => p.change.path === c.path));
  changes = await resolveSelectedFiles(repo, changes);
  const toAdd = changes.filter(c => c.status === '?' || c.status === 'U').map(c => c.path);
  let paths = changePaths(changes);
  // A temporary index receives the untracked files itself; the real index must stay untouched until the commit.
  if (!partial.length) await addFiles(repo, toAdd);
  const moved = opts.extraMoveCommit && !merging && !opts.amend && (await commitMovements(repo, changes));
  if (moved) {
    // The old paths are gone from HEAD now; only the new paths remain to commit.
    paths = [...new Set(changes.map(c => c.path))];
  }
  const msgFile = tmpFile('ideagittool-commit-msg');
  const tmpIndex = partial.length ? tmpFile('ideagittool-commit-index') : undefined;
  const env = tmpIndex ? { GIT_INDEX_FILE: tmpIndex } : undefined;
  try {
    fs.writeFileSync(msgFile, message);
    const args = ['commit', '-F', msgFile];
    if (opts.amend) args.push('--amend');
    if (opts.author) args.push(`--author=${opts.author}`);
    if (opts.signOff) args.push('--signoff');
    if (opts.signingKey || opts.gpgSign) args.push('-S' + (opts.signingKey || ''));
    if (!opts.runHooks) args.push('--no-verify');
    if (tmpIndex) {
      if (await hasHead(repo)) await repo.exec(['read-tree', 'HEAD'], { env, quiet: true });
      else await repo.exec(['read-tree', '--empty'], { env, quiet: true });
      const tracked = changePaths(changes.filter(c => c.status !== '?'));
      const untracked = changes.filter(c => c.status === '?').map(c => c.path);
      // Only known tracked files may require -f (e.g. an already staged file now ignored).
      if (tracked.length) await repo.exec(['add', '-A', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], { env: { ...env, ...literalPaths }, input: nulList(tracked), quiet: true });
      if (untracked.length) await repo.exec(['add', '--pathspec-from-file=-', '--pathspec-file-nul'], { env: { ...env, ...literalPaths }, input: nulList(untracked), quiet: true });
      for (const p of partial) await repo.exec(['update-index', '-z', '--index-info'], { env, input: await indexRecord(repo, p.change.path, p.mode, p.content), quiet: true });
      await repo.exec(args, { env });
      // Whole files now equal HEAD in the index; the partial files keep their staged changes plus the selection.
      if (paths.length) await repo.exec(['reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul'], { env: literalPaths, input: nulList(paths), quiet: true });
      for (const p of partial) await repo.exec(['update-index', '-z', '--index-info'], { input: await indexRecord(repo, p.change.path, p.mode, p.index), quiet: true });
    } else if (merging) {
      if (paths.length) await repo.exec(['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { env: literalPaths, input: nulList(paths) });
      await repo.exec(args);
    } else if (paths.length) {
      args.push('--only', '--pathspec-from-file=-', '--pathspec-file-nul');
      await repo.exec(args, { env: literalPaths, input: nulList(paths) });
    } else {
      // Amend of the message only.
      args.push('--only');
      if (!opts.amend) args.push('--allow-empty');
      await repo.exec(args);
    }
  } catch (error) {
    if (!moved) throw error;
    throw new Error(translate('File moves were committed, but the remaining changes failed: {0}', error instanceof Error ? error.message : String(error)));
  } finally {
    fs.rmSync(msgFile, { force: true });
    if (tmpIndex) fs.rmSync(tmpIndex, { force: true });
  }
}

/**
 * Commits only the file movements (old content at the new path), so that history follows renames
 * even when the moved files were also changed. The real index keeps the rest of the changes.
 */
export async function commitMovements(repo: Repository, changes: Change[]): Promise<boolean> {
  const renames = changes.filter(c => c.status === 'R' && c.oldPath);
  if (!renames.length || !(await hasHead(repo))) return false;
  const index = tmpFile('ideagittool-move-index');
  const env = { GIT_INDEX_FILE: index };
  try {
    await repo.exec(['read-tree', 'HEAD'], { env, quiet: true });
    let info = '';
    for (const c of renames) {
      const ls = (await repo.exec(['ls-tree', 'HEAD', '--', c.oldPath!], { env: literalPaths, quiet: true })).stdout.trim();
      const m = /^(\d+) blob ([0-9a-f]+)\t/.exec(ls);
      if (!m) return false;
      info += `0 ${'0'.repeat(40)}\t${c.oldPath}\n${m[1]} ${m[2]}\t${c.path}\n`;
    }
    if (!info) return false;
    await repo.exec(['update-index', '--index-info'], { env, input: info, quiet: true });
    // Compare the selected work tree paths with the move-only index before advancing HEAD.
    // With no edits left, use the normal commit so the user's message and options are retained.
    if (renames.length === changes.length) {
      const remaining = await repo.exec(['diff', '--quiet', '--', ...changes.map(c => c.path)], {
        env: { ...env, ...literalPaths }, allowFailure: true, quiet: true,
      });
      if (remaining.exitCode !== 1) return false;
    }
    const tree = (await repo.exec(['write-tree'], { env, quiet: true })).stdout.trim();
    const n = renames.length;
    const commit = (await repo.exec(['commit-tree', tree, '-p', 'HEAD', '-m', `Move ${n === 1 ? '1 file' : `${n} files`}`])).stdout.trim();
    await repo.exec(['update-ref', '-m', 'commit: move files', 'HEAD', commit]);
    return true;
  } finally {
    fs.rmSync(index, { force: true });
  }
}

/**
 * Staging area mode: commits the index content of exactly the given staged changes (never the work tree),
 * like IntelliJ with the staging area enabled. Other staged files stay staged.
 */
export async function commitIndex(repo: Repository, staged: Change[], message: string, opts: CommitOptions) {
  if (opts.amend) await verifyAmendHead(repo, opts.expectedHead);
  const index = tmpFile('ideagittool-commit-index');
  const env = { GIT_INDEX_FILE: index };
  const msgFile = tmpFile('ideagittool-commit-msg');
  try {
    fs.writeFileSync(msgFile, message);
    if (await hasHead(repo)) await repo.exec(['read-tree', 'HEAD'], { env, quiet: true });
    else await repo.exec(['read-tree', '--empty'], { env, quiet: true });
    // The whole index is read and filtered here: thousands of staged paths on the command line would
    // exceed its length limit, and `ls-files` has no option to read paths from standard input.
    const wanted = new Set(changePaths(staged));
    const indexEntries = await repo.execText(['ls-files', '--stage', '-z'], { env: literalPaths, quiet: true });
    let info = '';
    for (const rec of splitNul(indexEntries)) {
      // "<mode> <object> <stage>	<path>": an exact comparison keeps names like "[id].ts" literal.
      const tab = rec.indexOf('\t');
      if (tab > 0 && wanted.has(rec.slice(tab + 1))) info += `${rec.replace(/^(\d+) ([0-9a-f]+) 0\t/, '$1 $2\t')}\0`;
    }
    // Deletions and old rename paths are absent from ls-files, but still present in the HEAD tree.
    for (const c of staged) {
      const status = c.index ?? c.status;
      const removed = status === 'D' ? c.path : status === 'R' ? c.oldPath : undefined;
      if (removed) info += '0 ' + '0'.repeat(40) + '\t' + removed + '\0';
    }
    if (info) await repo.exec(['update-index', '-z', '--index-info'], { env, input: info, quiet: true });
    const args = ['commit', '-F', msgFile];
    if (opts.amend) args.push('--amend');
    if (opts.author) args.push(`--author=${opts.author}`);
    if (opts.signOff) args.push('--signoff');
    if (opts.signingKey || opts.gpgSign) args.push('-S' + (opts.signingKey || ''));
    if (!opts.runHooks) args.push('--no-verify');
    await repo.exec(args, { env });
  } finally {
    fs.rmSync(msgFile, { force: true });
    fs.rmSync(index, { force: true });
  }
}

/**
 * Amends an older commit of the current branch: fixup commit + autosquash rebase.
 * The target is validated (and checked against protected branches) before anything is written, so a bad
 * target never leaves the fixup commit behind.
 */
export async function amendSpecificCommit(repo: Repository, hash: string, changes: Change[], message: string, opts: CommitOptions & { staging?: boolean }, partial: PartialFile[] = []) {
  await verifyAmendHead(repo, opts.expectedHead);
  hash = await verifyAmendTarget(repo, hash);
  await ensureUnprotected(repo, [hash]);
  const subject = `amend! ${hash}\n\n${message}`;
  const fixup = { ...opts, amend: false, extraMoveCommit: false };
  if (opts.staging && changes.length) await commitIndex(repo, changes, subject, fixup);
  else await commitChanges(repo, changes, subject, fixup, partial);
  // Git's --autostash would restore unselected index entries as working-tree changes.
  return autosquashSelected(repo, hash);
}

/** Resolves the full hash of a commit that can be amended from HEAD: reachable from HEAD and not the root commit. */
export async function verifyAmendTarget(repo: Repository, hash: string): Promise<string> {
  const full = (await repo.execText(['rev-parse', '--verify', '--quiet', `${hash}^{commit}`], { allowFailure: true, quiet: true })).trim();
  if (!full) throw new Error(translate('Commit {0} is not found in {1}', shortHash(hash), repo.name));
  const roots = (await repo.execText(['rev-list', '--max-parents=0', 'HEAD'], { quiet: true })).split('\n').filter(Boolean);
  if (roots.includes(full)) throw new Error(translate('The root commit {0} cannot be amended', shortHash(hash)));
  const reachable = (await repo.exec(['merge-base', '--is-ancestor', full, 'HEAD'], { allowFailure: true, quiet: true })).exitCode === 0;
  if (!reachable) throw new Error(translate('Commit {0} is not on the current branch', shortHash(hash)));
  return full;
}

export async function lastCommitMessage(repo: Repository, hash = 'HEAD'): Promise<string> {
  const r = await repo.exec(['log', '-1', '--format=%B', hash], { allowFailure: true, quiet: true });
  return r.exitCode === 0 ? r.stdout.replace(/\s+$/, '') : '';
}

async function hasHead(repo: Repository) {
  return (await repo.exec(['rev-parse', '-q', '--verify', 'HEAD'], { allowFailure: true, quiet: true })).exitCode === 0;
}

/**
 * Reverts changes to HEAD (Rollback). Added files are unversioned again, and deleted from disk when `deleteAdded`.
 * Moved files go back to their old path.
 */
export async function rollbackChanges(repo: Repository, changes: Change[], deleteAdded: boolean) {
  const head = await hasHead(repo);
  const restore: string[] = [];
  const unstage: string[] = [];
  const remove: string[] = [];
  for (const c of changes) {
    if (c.status === '?' || c.status === '!') continue;
    const added = !head || c.status === 'A' || c.status === 'C' || (c.status === 'U' && (c.index === 'A' || c.workTree === 'A') && c.index !== 'U');
    if (c.status === 'R' && c.oldPath) {
      restore.push(c.oldPath);
      unstage.push(c.path);
      remove.push(c.path);
    } else if (added) {
      unstage.push(c.path);
      if (deleteAdded) remove.push(c.path);
    } else restore.push(c.path);
  }
  if (unstage.length) {
    await repo.exec(['rm', '--cached', '-q', '-f', '-r', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], { env: literalPaths, input: nulList(unstage) });
  }
  if (restore.length) {
    await repo.exec(['restore', '--source=HEAD', '--staged', '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'], { env: literalPaths, input: nulList(restore) });
  }
  for (const p of remove) fs.rmSync(repo.absPath(p), { force: true });
}

export interface PatchFile {
  path: string;
  oldPath?: string;
  status: Change['status'];
  /** Blob of the base version (HEAD), when any. */
  oldBlob?: string;
  /** Blob of the changed version, when any. */
  newBlob?: string;
  binary?: boolean;
}

/**
 * Builds a binary patch of the given changes against HEAD, including unversioned files, without touching
 * the real index (a temporary index is used). Returns the patch and per-file blob ids. With
 * opts.binary === false binary files are described ("Binary files … differ") instead of embedded — for
 * contexts that read the patch, like the AI commit message generator.
 */
export async function createPatch(repo: Repository, changes: Change[], opts: { reverse?: boolean; binary?: boolean } = {}): Promise<{ patch: string; files: PatchFile[]; selected: Change[] }> {
  const selected = await resolveSelectedFiles(repo, changes);
  if (!selected.length) return { patch: '', files: [], selected };
  const index = tmpFile('ideagittool-index');
  const env = { ...literalPaths, GIT_INDEX_FILE: index };
  const head = (await hasHead(repo)) ? 'HEAD' : EMPTY_TREE;
  const tracked = changePaths(selected.filter(c => c.status !== '?'));
  const untracked = selected.filter(c => c.status === '?').map(c => c.path);
  try {
    if (head === 'HEAD') await repo.exec(['read-tree', 'HEAD'], { env, quiet: true });
    else await repo.exec(['read-tree', '--empty'], { env, quiet: true });
    // Only known tracked files may require -f (e.g. an already staged file now ignored).
    if (tracked.length) await repo.exec(['add', '-A', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], { env, input: nulList(tracked), quiet: true });
    if (untracked.length) await repo.exec(['add', '--pathspec-from-file=-', '--pathspec-file-nul'], { env, input: nulList(untracked), quiet: true });
    const patch = (await repo.exec(['diff', '--cached', '--src-prefix=a/', '--dst-prefix=b/', ...(opts.binary === false ? [] : ['--binary']), '-M', '--full-index', ...(opts.reverse ? ['-R'] : []), head, '--'], { env, quiet: true })).stdout;
    const raw = (await repo.exec(['diff', '--cached', '-M', '--full-index', '--raw', '-z', head, '--'], { env, quiet: true })).stdout;
    const files: PatchFile[] = [];
    const parts = raw.split('\0');
    for (let i = 0; i < parts.length; i++) {
      const meta = parts[i];
      if (!meta.startsWith(':')) continue;
      const [, , oldSha, newSha, st] = meta.slice(1).split(' ');
      const letter = st[0];
      const zero = /^0+$/;
      if (letter === 'R' || letter === 'C') {
        const oldPath = parts[++i];
        const newPath = parts[++i];
        files.push({ path: newPath, oldPath, status: letter as 'R', oldBlob: oldSha, newBlob: newSha });
      } else {
        const p = parts[++i];
        files.push({
          path: p,
          status: (letter === 'A' ? 'A' : letter === 'D' ? 'D' : letter === 'T' ? 'T' : 'M') as Change['status'],
          oldBlob: zero.test(oldSha) ? undefined : oldSha,
          newBlob: zero.test(newSha) ? undefined : newSha,
        });
      }
    }
    // Even a literal path can now be a directory if a file was replaced after status was read.
    const allowed = new Set([...tracked, ...untracked]);
    if (files.some(f => !allowed.has(f.path) || (f.oldPath && !allowed.has(f.oldPath)))) throw staleSelection();
    return { patch, files, selected };
  } finally {
    fs.rmSync(index, { force: true });
  }
}

/** Splits a multi-file patch into per-file sections keyed by the new path ("b/" side). */
export function splitPatch(patch: string): Map<string, string> {
  const out = new Map<string, string>();
  const sections = patch.split(/^(?=diff --git )/m).filter(s => s.startsWith('diff --git '));
  for (const s of sections) {
    const header = s.slice(0, s.indexOf('\n'));
    const key = parseDiffHeaderPath(header);
    if (out.has(key)) throw new Error(translate('Duplicate patch section for {0}', key));
    out.set(key, s);
  }
  return out;
}

function parseDiffHeaderPath(header: string): string {
  const rest = header.slice('diff --git '.length);
  if (rest.endsWith('"')) {
    const start = rest.lastIndexOf(' "b/');
    return unquote(rest.slice(start + 1)).slice(2);
  }
  const i = rest.lastIndexOf(' b/');
  return rest.slice(i + 3);
}

function unquote(s: string) {
  try {
    return JSON.parse(s.replace(/\\([0-7]{3})/g, (_, o) => `\\u00${parseInt(o, 8).toString(16).padStart(2, '0')}`));
  } catch {
    return s.slice(1, -1);
  }
}

/**
 * Applies a patch to the work tree only. Falls back to a 3-way merge (which leaves conflicts in the index).
 * New files are added to git, like IntelliJ's unshelve.
 */
export async function applyPatch(repo: Repository, patch: string, files: PatchFile[]): Promise<{ conflicts: boolean }> {
  if (!patch.trim()) {
    if (files.length) throw new Error(translate('The patch is empty'));
    return { conflicts: false };
  }
  const f = tmpFile('ideagittool-patch', patch);
  let conflicts = false;
  try {
    const r = await repo.exec(['apply', '--binary', '--whitespace=nowarn', f], { allowFailure: true });
    if (r.exitCode !== 0) {
      const r3 = await repo.exec(['apply', '--binary', '--3way', '--whitespace=nowarn', f], { allowFailure: true });
      if (r3.exitCode !== 0 && !/conflicts/i.test(r3.stderr)) throw new Error(r3.stderr.trim() || r.stderr.trim());
      conflicts = /conflict/i.test(r3.stderr) || r3.exitCode !== 0;
      // 3-way apply stages clean results: unstage them again, keep new files added.
      const clean = files.filter(x => x.status !== 'A').map(x => x.path);
      if (clean.length && !conflicts) await repo.exec(['reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul'], { env: literalPaths, input: nulList(clean), allowFailure: true });
    }
    const added = files.filter(x => x.status === 'A' || x.status === 'C').map(x => x.path);
    const moved = files.filter(x => x.status === 'R').flatMap(x => [x.path, x.oldPath!]);
    if (added.length) await addFiles(repo, added, true).catch(() => undefined);
    if (moved.length) await repo.exec(['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { env: literalPaths, input: nulList(moved), allowFailure: true });
  } finally {
    fs.rmSync(f, { force: true });
  }
  return { conflicts };
}

/** Adds patterns to the .gitignore in the repository root. */
export function addToGitignore(repo: Repository, relPaths: string[]) {
  const file = path.join(repo.root, '.gitignore');
  let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const lines = new Set(text.split(/\r?\n/));
  const add = relPaths.map(p => '/' + p.replace(/^\/+/, '')).filter(p => !lines.has(p));
  if (!add.length) return;
  if (text && !text.endsWith('\n')) text += '\n';
  fs.writeFileSync(file, text + add.join('\n') + '\n');
}

export interface StashFile extends Change {
  /** Revision of the left side and right side of the diff. */
  left: string;
  right: string;
}

/** Files changed in a stash, including untracked files saved with -u. */
export async function stashFiles(repo: Repository, hash: string): Promise<StashFile[]> {
  const out = await repo.execText(['diff', '--name-status', '-z', '-M', `${hash}^1`, hash], { quiet: true });
  const files: StashFile[] = parseNameStatus(repo.root, out).map(c => ({ ...c, left: `${hash}^1`, right: hash }));
  const u = await repo.exec(['ls-tree', '-r', '--name-only', '-z', `${hash}^3`], { allowFailure: true, quiet: true });
  if (u.exitCode === 0) {
    for (const p of u.stdout.split('\0').filter(Boolean)) files.push({ root: repo.root, path: p, status: 'A', left: '', right: `${hash}^3` });
  }
  return files;
}

export type ConflictKind = 'both deleted' | 'both added' | 'both modified' | 'deleted by you' | 'deleted by them' | 'added by you' | 'added by them';

/** Conflict type from the porcelain XY of an unmerged entry ("ours" / "theirs" in git terms). */
export function conflictKind(xy: string): ConflictKind {
  switch (xy) {
    case 'DD':
      return 'both deleted';
    case 'AU':
      return 'added by you';
    case 'UD':
      return 'deleted by them';
    case 'UA':
      return 'added by them';
    case 'DU':
      return 'deleted by you';
    case 'AA':
      return 'both added';
    default:
      return 'both modified';
  }
}

/**
 * "Resolve All Simple Conflicts": merges the three stages with `git merge-file`; when there are no
 * conflicting hunks, writes the result and stages the file. Returns true when the file was resolved.
 */
export async function resolveSimpleConflict(repo: Repository, c: Change): Promise<boolean> {
  if (`${c.index}${c.workTree}` !== 'UU') return false;
  const stages = await Promise.all([':1', ':2', ':3'].map(s => repo.show(s, c.path)));
  if (stages.some(b => b.includes(0))) return false;
  const files = stages.map((b, i) => tmpFile(`ideagittool-merge-${i}`, b));
  try {
    const r = await repo.exec(['merge-file', '-p', files[1], files[0], files[2]], { allowFailure: true, binary: true });
    if (r.exitCode !== 0) return false;
    fs.writeFileSync(repo.absPath(c.path), r.buffer!);
    await addFiles(repo, [c.path], true);
    return true;
  } finally {
    files.forEach(f => fs.rmSync(f, { force: true }));
  }
}

/** Accepts one side for conflicted files. `side` is in git terms (ours / theirs). */
export async function acceptSide(repo: Repository, conflicts: Change[], side: 'ours' | 'theirs') {
  const del: string[] = [];
  const take: string[] = [];
  for (const c of conflicts) {
    const xy = `${c.index}${c.workTree}`;
    const deleted = side === 'ours' ? xy === 'DU' || xy === 'DD' : xy === 'UD' || xy === 'DD';
    (deleted ? del : take).push(c.path);
  }
  if (take.length) {
    await repo.exec(['checkout', `--${side}`, '--pathspec-from-file=-', '--pathspec-file-nul'], { env: literalPaths, input: nulList(take) });
    await addFiles(repo, take, true);
  }
  if (del.length) await repo.exec(['rm', '-q', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], { env: literalPaths, input: nulList(del) });
}
