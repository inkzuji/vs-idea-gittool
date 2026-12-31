import * as vscode from 'vscode';
import { translate } from '../../shared/l10n';
import { changeKey } from '../../shared/commitProtocol';
import { Change, ChangeListInfo } from '../../shared/types';
import { ChunkSelection } from './chunks';

interface StoredList {
  id: string;
  name: string;
  comment?: string;
}

interface Stored {
  lists: StoredList[];
  activeId: string;
  assignment: Record<string, string>;
  /** Chunk selections of one file, keyed as `${root}\u0000${path}\u0000${listId}`: `ChunkSelection` as JSON. */
  chunks?: Record<string, string>;
}

const KEY = 'ideagittool.changelists';
export const DEFAULT_ID = 'default';
/** Name of the default changelist as stored (kept in English); shown translated, see changelistDisplayName. */
export const DEFAULT_CHANGELIST_NAME = 'Changes';

/** The name shown for a changelist: the default changelist's stored default name is translated. */
export function changelistDisplayName(name: string, id = DEFAULT_ID): string {
  return id === DEFAULT_ID && name === DEFAULT_CHANGELIST_NAME ? translate('Changes') : name;
}

/**
 * IntelliJ's ChangeListManager: named changelists, one of them active. New changes go to the active
 * changelist. Also keeps the commit inclusion (checked files), like the commit workflow handler.
 */
export class ChangeLists {
  private lists: StoredList[];
  private activeId: string;
  private assignment: Map<string, string>;
  private included = new Set<string>();
  /** Keys of changes seen in previous refreshes; new changes in the active list are included by default. */
  private seen = new Set<string>();
  /** Include new changes of the active changelist automatically. */
  autoInclude = false;
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;

  /** Chunk selections per file and changelist (JSON text), see `chunkKey`. */
  private chunks: Map<string, string>;

  constructor(private readonly memento: vscode.Memento) {
    const s = memento.get<Stored>(KEY);
    this.lists = s?.lists?.length ? s.lists : [{ id: DEFAULT_ID, name: DEFAULT_CHANGELIST_NAME }];
    this.activeId = s && this.lists.some(l => l.id === s.activeId) ? s.activeId : this.lists[0].id;
    this.assignment = new Map(Object.entries(s?.assignment ?? {}));
    this.chunks = new Map(Object.entries(s?.chunks ?? {}));
  }

  private stored(): Stored {
    return { lists: this.lists, activeId: this.activeId, assignment: Object.fromEntries(this.assignment), chunks: Object.fromEntries(this.chunks) };
  }

  private save() {
    void this.memento.update(KEY, this.stored());
    this.emitter.fire();
  }

  get active() {
    return this.lists.find(l => l.id === this.activeId)!;
  }

  all(): StoredList[] {
    return this.lists;
  }

  listOf(key: string): string {
    const id = this.assignment.get(key);
    return id && this.lists.some(l => l.id === id) ? id : this.activeId;
  }

  /** Synchronizes with the current local changes. Returns changelists with their changes. */
  sync(changes: Change[], unversioned: Change[], stagedKeys?: Set<string>): (ChangeListInfo & { changes: Change[] })[] {
    const keys = new Set<string>();
    let dirty = false;
    for (const c of changes) {
      const k = changeKey(c);
      keys.add(k);
      // IdeaGitTool starts with nothing included (no check marks), unless `ideagittool.commit.includeActiveChangelist`.
      if (!stagedKeys && this.autoInclude && !this.seen.has(k) && this.listOf(k) === this.activeId) this.included.add(k);
      // A change stays in its changelist when another list becomes active.
      const id = this.assignment.get(k);
      if (!id || !this.lists.some(l => l.id === id)) {
        this.assignment.set(k, this.activeId);
        dirty = true;
      }
    }
    for (const c of unversioned) keys.add(changeKey(c));
    for (const k of this.included) {
      if (stagedKeys) {
        if (!stagedKeys.has(k)) this.included.delete(k);
        continue;
      }
      const file = k.slice(0, k.lastIndexOf('\0'));
      if (!keys.has(k) && !(keys.has(file) && this.chunks.has(k))) this.included.delete(k);
    }
    this.seen = keys;
    for (const k of [...this.assignment.keys()]) {
      if (!keys.has(k)) {
        this.assignment.delete(k);
        dirty = true;
      }
    }
    this.pruneChunks(keys);
    if (dirty) void this.memento.update(KEY, this.stored());
    const byList = new Map<string, Change[]>(this.lists.map(l => [l.id, []]));
    for (const c of changes) byList.get(this.listOf(changeKey(c)))!.push(c);
    return this.lists.map(l => ({
      id: l.id,
      name: changelistDisplayName(l.name, l.id),
      comment: l.comment,
      isDefault: l.id === this.activeId,
      files: byList.get(l.id)!.map(changeKey),
      changes: byList.get(l.id)!,
    }));
  }

  getIncluded(): string[] {
    return [...this.included];
  }

  setIncluded(keys: string[], value: boolean) {
    for (const k of keys) {
      if (value) this.included.add(k);
      else this.included.delete(k);
    }
    this.emitter.fire();
  }

  setIncludedExactly(keys: string[]) {
    this.included = new Set(keys);
    this.emitter.fire();
  }

  add(name: string, comment?: string, makeActive = false): string {
    const id = `cl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    this.lists.push({ id, name, comment });
    if (makeActive) this.activeId = id;
    this.save();
    return id;
  }

  /** By stored or displayed name. */
  findByName(name: string) {
    return this.lists.find(l => l.name === name) ?? this.lists.find(l => changelistDisplayName(l.name, l.id) === name);
  }

  edit(id: string, name: string, comment?: string) {
    const l = this.lists.find(x => x.id === id);
    if (!l) return;
    l.name = name;
    l.comment = comment;
    this.save();
  }

  /** Removes a changelist; its changes move to the active one (or to the first other list). Chunk selections go with it. */
  remove(id: string) {
    if (this.lists.length <= 1) return;
    this.lists = this.lists.filter(l => l.id !== id);
    if (this.activeId === id) this.activeId = this.lists[0].id;
    for (const [k, v] of this.assignment) if (v === id) this.assignment.delete(k);
    for (const k of [...this.chunks.keys()]) if (k.endsWith(`\u0000${id}`)) this.chunks.delete(k);
    this.save();
  }

  setActive(id: string) {
    if (!this.lists.some(l => l.id === id)) return;
    this.activeId = id;
    this.save();
  }

  move(keys: string[], id: string) {
    for (const k of keys) this.assignment.set(k, id);
    this.save();
  }

  // ---- Chunks of one file in several changelists (IntelliJ: "Put changes into different changelists") ----

  private chunkKey(key: string, listId: string) {
    return `${key}\u0000${listId}`;
  }

  private decode(text: string | undefined): ChunkSelection | undefined {
    if (!text) return undefined;
    try {
      const v = JSON.parse(text);
      return typeof v?.version === 'string' && Array.isArray(v.selected) ? { version: v.version, selected: v.selected } : undefined;
    } catch {
      return undefined;
    }
  }

  /** Chunk selections of one file, by changelist id. Only selections with at least one selected row count. */
  chunkSelections(key: string): Map<string, ChunkSelection> {
    const out = new Map<string, ChunkSelection>();
    for (const l of this.lists) {
      const sel = this.decode(this.chunks.get(this.chunkKey(key, l.id)));
      if (sel) out.set(l.id, sel);
    }
    return out;
  }

  setChunkSelection(key: string, listId: string, sel: ChunkSelection | undefined) {
    const k = this.chunkKey(key, listId);
    if (sel && sel.selected.some(rows => rows.length)) this.chunks.set(k, JSON.stringify(sel));
    else this.chunks.delete(k);
    this.save();
  }

  /** Drops chunk selections of files that no longer have changes. */
  private pruneChunks(keys: Set<string>) {
    let dirty = false;
    for (const k of [...this.chunks.keys()]) {
      const file = k.slice(0, k.lastIndexOf('\0'));
      if (!keys.has(file)) {
        this.chunks.delete(k);
        dirty = true;
      }
    }
    if (dirty) void this.memento.update(KEY, this.stored());
  }
}
