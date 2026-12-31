import { commandScope } from '../../shared/logCommand';
import { logKey } from '../../shared/logIdentity';
import { repositoryName } from '../../shared/repositoryLabel';
import { useEffect, useState } from 'preact/hooks';
import type { DetailsResult, LogFiltersDto, LogInit, LogOptionsDto, LogRepo, LogUiSettings, RefreshEvent, RowData, RowsResult, SignatureInfo } from '../../shared/logProtocol';
import type { Change, Ref } from '../../shared/types';
import { boot, call, on } from '../lib/rpc';

const CHUNK = 200;

/** State of the log tab webview. Components subscribe with useStore(). */
class LogStore {
  init: LogInit = boot.initial as LogInit;
  settings: LogUiSettings = this.init.settings;
  filters: LogFiltersDto = this.init.filters;
  options: LogOptionsDto = this.init.options;
  refs: Ref[] = this.init.refs;
  head = this.init.head;
  repos: LogRepo[] = this.init.repos;
  title = this.init.title;
  /** Generation of the host model the cached rows belong to. */
  modelGen: number | undefined;
  /** GPG signature per hash (GPG Signature column). */
  signatures = new Map<string, SignatureInfo>();
  /** Not Cherry-Picked Commits highlighter: compared branch and the commits not picked yet. */
  cherryPick: { branch: string; nonPicked?: Set<string> } | undefined;
  /** Show My Branches: full ref names (prefixed with root and NUL in a multi-root log). */
  myBranches: Set<string> | undefined;
  /** File shown in the diff preview. */
  previewChange: Change | undefined;
  total = 0;
  done = false;
  error: string | undefined;
  loading = true;
  /** Bumped when the row cache is cleared, so stale fetches are dropped. */
  generation = 0;
  rows = new Map<number, RowData>();
  selection = new Set<string>();
  lead = -1;
  anchor = -1;
  details: DetailsResult | null = null;
  detailsLoading = false;
  showChangesToParents = false;
  /** Index to scroll to (consumed by the table). */
  scrollTo: number | undefined;
  private pending = new Set<number>();
  private listeners = new Set<() => void>();
  private version = 0;

  subscribe(l: () => void) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  emit() {
    this.version++;
    this.listeners.forEach(l => l());
  }

  get root() {
    return this.repos[0]?.root ?? this.init.root;
  }

  async start() {
    on('refresh', async (d: RefreshEvent) => {
      if (this.modelGen !== undefined && d.gen < this.modelGen) return;
      this.clearDetails();
      this.refs = d.refs;
      this.head = d.head;
      this.repos = d.repos;
      this.init.multi = d.repos.length > 1;
      const keep = [...this.selection];
      this.resetRows(d.total, d.done, d.gen);
      if (this.cherryPick) void this.loadCherryPicked(this.cherryPick.branch);
      if (this.myBranches) void this.loadMyBranches();
      await this.ensureRows(0, CHUNK);
      if (this.modelGen !== d.gen) return;
      this.loading = false;
      // Keep the selection on the same commits when they are still loaded.
      this.reselect(keep);
    });
    on('select', (d: { hash: string; index: number; total: number }) => {
      this.total = Math.max(this.total, d.total);
      void this.selectIndex(d.index, { hash: d.hash });
    });
    on('settings', (s: LogUiSettings) => {
      this.settings = s;
      this.emit();
    });
    on('optionsChanged', (d: { options: LogOptionsDto; total: number; done: boolean; gen: number }) => {
      this.options = d.options;
      this.resetRows(d.total, d.done, d.gen);
      this.emit();
    });
    await this.ensureRows(0, CHUNK);
    this.loading = false;
    if (this.init.select) {
      const r = [...this.rows.values()].find(x => x.h.startsWith(this.init.select!));
      if (r) await this.selectIndex(this.indexOfHash(r.k ?? r.h));
    } else if (this.rows.size && this.selection.size === 0) {
      // IntelliJ selects HEAD (or the first row) when the log opens.
      const headIdx = this.head.hash ? this.indexOfHash(this.key(this.head.hash, this.root)) : -1;
      await this.selectIndex(headIdx >= 0 ? headIdx : 0, { noScroll: headIdx < 0 });
    }
    this.emit();
  }

  private reselect(keep: string[]) {
    const indices = keep.map(h => this.indexOfHash(h)).filter(i => i >= 0);
    this.selection = new Set(indices.map(i => this.rows.get(i)!.k ?? this.rows.get(i)!.h));
    if (indices.length) this.lead = indices[0];
    else if (this.rows.size) {
      this.lead = 0;
      this.selection = new Set([this.rows.get(0)!.k ?? this.rows.get(0)!.h]);
    }
    this.emit();
    void this.loadDetails();
  }

  resetRows(total: number, done: boolean, modelGen?: number) {
    this.checks.clear();
    this.generation++;
    this.modelGen = modelGen;
    this.rows = new Map();
    this.pending.clear();
    this.total = total;
    this.done = done;
    this.error = undefined;
  }

  key(hash: string, root: string) {
    return logKey(hash, this.repos.length > 1 ? root : undefined);
  }

  indexOfHash(hash: string): number {
    for (const [i, r] of this.rows) if ((r.k ?? r.h) === hash) return i;
    return -1;
  }

  /** Loads rows [start, end) that are not cached yet. */
  async ensureRows(start: number, end: number) {
    const gen = this.generation;
    const first = Math.floor(Math.max(0, start) / CHUNK);
    const last = Math.floor(Math.max(0, end - 1) / CHUNK);
    const tasks: Promise<void>[] = [];
    for (let c = first; c <= last; c++) {
      if (this.pending.has(c) || this.rows.has(c * CHUNK)) continue;
      if (this.done && c * CHUNK >= this.total) continue;
      this.pending.add(c);
      tasks.push(
        call<RowsResult>('rows', { start: c * CHUNK, count: CHUNK })
          .then(res => {
            if (gen !== this.generation) return;
            // Rows of another host model generation (a refresh happened meanwhile) must not be mixed in.
            if (this.modelGen === undefined) this.modelGen = res.gen;
            else if (res.gen !== this.modelGen) return;
            res.rows.forEach((r, i) => this.rows.set(res.start + i, r));
            this.total = res.total;
            this.done = res.done;
            this.error = res.error;
          })
          .finally(() => {
            if (gen === this.generation) this.pending.delete(c);
          }),
      );
    }
    if (tasks.length) {
      await Promise.all(tasks);
      if (gen === this.generation) this.emit();
    }
  }

  async toggleFragment(anchor: string) {
    const overrides = new Set(this.options.linearOverrides);
    if (!overrides.delete(anchor)) overrides.add(anchor);
    const gen = this.filterRequest + 1;
    await this.setFilters(this.filters, { ...this.options, linearOverrides: [...overrides] });
    if (gen !== this.filterRequest) return;
    const result = await call<{ index: number; hash: string } | null>('find', { hash: anchor });
    if (result && gen === this.filterRequest) await this.selectIndex(result.index, { hash: result.hash });
  }

  get commandScope() {
    return this.filters.command ? commandScope(this.filters.command) : undefined;
  }

  private filterRequest = 0;

  async setFilters(filters: LogFiltersDto, options: LogOptionsDto = this.options) {
    const request = ++this.filterRequest;
    this.filters = filters;
    this.options = options;
    this.loading = true;
    this.clearDetails();
    this.resetRows(0, false);
    this.emit();
    const res = await call<{ total: number; done: boolean; title: string; gen: number }>('setFilters', { filters, options });
    if (request !== this.filterRequest || (this.modelGen !== undefined && res.gen < this.modelGen)) return;
    this.title = res.title;
    this.resetRows(res.total, res.done, res.gen);
    if (this.cherryPick && !(filters.branches.length === 1 && filters.branches[0] === this.cherryPick.branch)) this.cherryPick = undefined;
    await this.ensureRows(0, CHUNK);
    if (request !== this.filterRequest || this.modelGen !== res.gen) return;
    this.loading = false;
    const keep = [...this.selection];
    this.reselect(keep);
  }

  updateSettings(patch: Partial<LogUiSettings>) {
    const longEdges = 'showLongEdges' in patch && patch.showLongEdges !== this.settings.showLongEdges;
    this.settings = { ...this.settings, ...patch };
    const saved = call('saveSettings', this.settings);
    if (longEdges) {
      // Graph rows are laid out on the host with the long edge setting: reload them.
      void saved.then(() => {
        this.resetRows(this.total, this.done, this.modelGen);
        void this.ensureRows(Math.max(0, this.lead - CHUNK), this.lead + CHUNK);
      });
    }
    if ('columns' in patch && this.settings.columns.signature) void this.loadSignatures([...this.rows.values()].map(r => r.k ?? r.h));
    this.emit();
  }

  readonly checks = new Map<string, string>();
  private checksPending = new Set<string>();

  async loadChecks(hashes: string[]) {
    const missing = hashes.filter(h => !this.checks.has(h) && !this.checksPending.has(h));
    if (!missing.length) return;
    missing.forEach(h => this.checksPending.add(h));
    try {
      const results = await call<Record<string, string>>('checks', missing);
      for (const [hash, status] of Object.entries(results)) this.checks.set(hash, status);
    } finally {
      missing.forEach(h => this.checksPending.delete(h));
      this.emit();
    }
  }

  private sigPending = new Set<string>();

  /** Loads GPG signatures of the given commits (GPG Signature column). */
  async loadSignatures(hashes: string[]) {
    const missing = hashes.filter(h => !this.signatures.has(h) && !this.sigPending.has(h));
    if (!missing.length) return;
    missing.forEach(h => this.sigPending.add(h));
    try {
      const res = await call<Record<string, SignatureInfo>>('signatures', missing);
      for (const [h, info] of Object.entries(res)) this.signatures.set(h, info);
    } finally {
      missing.forEach(h => this.sigPending.delete(h));
      this.emit();
    }
  }

  async loadCherryPicked(branch: string) {
    this.cherryPick = { branch };
    this.emit();
    const res = await call<{ nonPicked: string[] }>('cherryPicked', { branch });
    if (this.cherryPick?.branch === branch) {
      this.cherryPick = { branch, nonPicked: new Set(res.nonPicked) };
      this.emit();
    }
  }

  async loadMyBranches() {
    this.myBranches = new Set(await call<string[]>('myBranches'));
    this.emit();
  }

  repositoryLabel(root: string) {
    return this.repos.find(r => r.root === root)?.name ?? repositoryName(root);
  }

  /** Repository of a row (multi-root log). */
  repoOf(r: RowData): LogRepo | undefined {
    return r.r !== undefined ? this.repos[r.r] : undefined;
  }

  async selectIndex(i: number, opts: { hash?: string; shift?: boolean; toggle?: boolean; noScroll?: boolean } = {}) {
    if (i < 0) return;
    const gen = this.generation;
    if (!this.rows.has(i)) await this.ensureRows(i - CHUNK / 2, i + CHUNK / 2);
    const row = this.rows.get(i);
    // The filter may have changed while the host was locating this commit.
    if (gen !== this.generation || !row || (opts.hash && (row.k ?? row.h) !== opts.hash)) return;
    if (opts.shift && this.anchor >= 0) {
      const sel = new Set<string>();
      await this.ensureRows(Math.min(this.anchor, i), Math.max(this.anchor, i) + 1);
      if (gen !== this.generation) return;
      for (let j = Math.min(this.anchor, i); j <= Math.max(this.anchor, i); j++) {
        const r = this.rows.get(j);
        if (r) sel.add(r.k ?? r.h);
      }
      this.selection = sel;
    } else if (opts.toggle) {
      const sel = new Set(this.selection);
      if (sel.has(row.k ?? row.h)) sel.delete(row.k ?? row.h);
      else sel.add(row.k ?? row.h);
      this.selection = sel;
      this.anchor = i;
    } else {
      this.selection = new Set([row.k ?? row.h]);
      this.anchor = i;
    }
    this.lead = i;
    if (!opts.noScroll) this.scrollTo = i;
    this.scheduleDetails();
    this.emit();
  }

  private detailsTimer: number | undefined;
  private detailsGen = 0;

  private clearDetails() {
    clearTimeout(this.detailsTimer);
    this.detailsGen++;
    this.details = null;
    this.previewChange = undefined;
    this.detailsLoading = !!this.selection.size;
  }

  scheduleDetails() {
    this.clearDetails();
    this.detailsTimer = window.setTimeout(() => void this.loadDetails(), 80);
  }

  async loadDetails() {
    this.clearDetails();
    const hashes = [...this.selection];
    const gen = this.detailsGen;
    if (!hashes.length) {
      this.emit();
      return;
    }
    this.emit();
    try {
      const d = await call<DetailsResult>('details', { hashes, toParents: this.showChangesToParents });
      if (gen !== this.detailsGen) return;
      this.details = d;
    } catch {
      if (gen === this.detailsGen) this.details = null;
    } finally {
      if (gen === this.detailsGen) {
        this.detailsLoading = false;
        this.emit();
      }
    }
  }

  selectedRows(): RowData[] {
    const out: RowData[] = [];
    for (const [, r] of [...this.rows].sort((a, b) => a[0] - b[0])) if (this.selection.has(r.k ?? r.h)) out.push(r);
    return out;
  }

  get currentBranch() {
    return this.head.detached ? undefined : this.head.branch;
  }
}

export const store = new LogStore();

export function useStore() {
  const [, set] = useState(0);
  useEffect(() => store.subscribe(() => set(v => v + 1)), []);
  return store;
}
