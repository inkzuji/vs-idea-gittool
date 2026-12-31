// Messages between the Commit tool window (webview "commit") and the host (src/features/commit).
import { Change, ChangeListInfo, OngoingOperation, ShelvedChangeList, Stash } from './types';

export interface CommitRepoInfo {
  root: string;
  name: string;
  branch?: string;
  headHash?: string;
  operation: OngoingOperation;
  rebaseHeadName?: string;
  /** Short hash (or branch) being rebased onto / merged / cherry-picked. */
  operationTarget?: string;
}

export interface CommitOptionsState {
  author: string;
  signOff: boolean;
  /** "Create extra commit with file movements". */
  extraMoveCommit: boolean;
}

export interface ViewSettings {
  stagingArea: boolean;
  groupByDirectory: boolean;
  groupByRepository: boolean;
  showIgnored: boolean;
  /** What a double click on a file does. */
  doubleClick: 'diff' | 'source';
  /** Show Diff Preview: the diff editor follows the selected file (single click or arrow keys). */
  showDiffPreview: boolean;
  showRecycledShelves: boolean;
  combineStashes?: boolean;
  stashPreview?: boolean;
  stashCompareParent?: boolean;
}

export interface ShelfFileInfo extends Change {
  oldBlob?: string;
  newBlob?: string;
}

export interface ShelfInfo extends Omit<ShelvedChangeList, 'files'> {
  files: ShelfFileInfo[];
}

export interface StashInfo extends Stash {
  root: string;
  repoName: string;
}

/** A change as listed in a changelist. Split files have one row per changelist with its own inclusion key. */
export interface ChangeRow extends Change {
  inclusionKey?: string;
}

export interface FixupTarget {
  root: string;
  head: string;
  branch: string;
  hash: string;
  subject: string;
  squash: boolean;
}

export interface CommitViewState {
  fixup?: FixupTarget;
  commitAllWhenEmpty?: boolean;
  repos: CommitRepoInfo[];
  changelists: (ChangeListInfo & { changes: ChangeRow[] })[];
  unversioned: Change[];
  ignored: Change[];
  conflicts: Change[];
  /** Split files have one inclusion key per changelist. */
  mixed?: string[];
  included: string[];
  /** Chunk selections of files whose changes are split between changelists, keyed as `fileKey\u0000listId`. */
  chunkSelections?: Record<string, { version: string; selected: number[][] }>;
  /** Staging area mode: files (and chunk counts) staged in the index. Empty in changelist mode. */
  staged: StagedInfo[];
  settings: ViewSettings;
  options: CommitOptionsState;
  shelves: ShelfInfo[];
  shelfError?: string;
  stashes: StashInfo[];
  messageHistory: string[];
  loading: boolean;
}

export interface StagedInfo {
  inclusionKey: string;
  root: string;
  path: string;
  oldPath?: string;
  status: Change['status'];
  /** Number of unstaged chunks in the work tree, when the file also has local modifications. */
  unstagedChunks?: number;
}

export function changeKey(c: { root: string; path: string }) {
  return `${c.root}\u0000${c.path}`;
}

export function stagedKey(c: Pick<Change, 'root' | 'path'>) {
  return `${changeKey(c)}\0:index`;
}

/** Split rows and index rows have their own selection, separate from the local file. */
export function rowKey(c: Change & { inclusionKey?: string }) {
  return c.inclusionKey ?? changeKey(c);
}

export function isStaged(c: Change) {
  return !!c.index && c.index !== '.' && c.status !== 'U';
}

export interface ChunkRow {
  before?: string;
  after?: string;
}

export interface CommitChunk {
  id: string;
  start: number;
  localStart: number;
  rows: ChunkRow[];
}

export interface ChunkEditorState {
  path: string;
  head: string;
  index: string;
  local: string;
  version: string;
  staging: boolean;
  /** Changelist mode: HEAD ↔ local. Staging mode: index ↔ local (the unstaged changes). */
  chunks: CommitChunk[];
  /** Staging mode only: HEAD ↔ index (the staged changes). */
  staged: CommitChunk[];
  lists: { id: string; name: string }[];
  activeList?: string;
  /** For every chunk: the changelist it is assigned to (its id), or undefined for "not included". */
  owners: (string | undefined)[];
  selected: number[][];
}

/** Partial commit of one file: the chunk selection (see chunks.ts ChunkSelection). */
export interface ChunkPick {
  key: string;
  version: string;
  selected: number[][];
}

export interface CommitRequest {
  fixupHash?: string;
  commitAll?: boolean;
  message: string;
  amend: boolean;
  amendHash?: string;
  amendRoot?: string;
  expectedHead?: string;
  expectedHeads?: Record<string, string | undefined>;
  staging?: boolean;
  push: boolean;
  keys: string[];
  /** Chunk-level commits (changelist mode): the keys of `chunks` are included instead of the whole file. */
  chunks?: ChunkPick[];
}
