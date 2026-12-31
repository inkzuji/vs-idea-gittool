import { IndexedLog } from './indexedLog';
import { logHash, logKey, logRoot } from '../../shared/logIdentity';
import { GraphLayout, Segment } from '../../git/graph';
import { LogStream } from '../../git/logStream';
import { Repository } from '../../git/repository';
import { Commit, GraphRow } from '../../shared/types';
import { filtersForRepo, HASH_RE, isStructureBroken, LogFilters, logArgs, LogOptions } from './filters';

export interface LogRow {
  commit: Commit;
  graph: GraphRow;
  /** Reachable from HEAD of its repository (current branch highlight). */
  inHead: boolean;
}

const PAGE = 500;

interface CommitSource {
  next(n: number): Promise<{ commits: Commit[]; done: boolean }>;
  dispose(): void;
}

/** Git topo-order emits a merged side before resuming the first parent. Keep one row
 * of lookahead so the last side commit can reconnect across a page boundary. */
class LinearizedLog implements CommitSource {
  private pending?: Commit;
  private readonly resume = new Set<string>();

  constructor(private source: CommitSource, private connect: (from: string, to: string) => void) {}

  async next(n: number) {
    const page = await this.source.next(this.pending ? n : n + 1);
    const commits = this.pending ? [this.pending, ...page.commits] : page.commits;
    for (let i = 0; i + 1 < commits.length; i++) {
      const c = commits[i];
      const next = commits[i + 1].hash;
      if (c.parents.length > 1 && c.parents.slice(1).includes(next)) {
        for (const parent of c.parents) if (parent !== next) this.resume.add(parent);
        this.connect(c.hash, next);
      } else if (this.resume.has(next)) {
        this.connect(c.hash, next);
      }
      this.resume.delete(next);
    }
    this.pending = !page.done || commits.length > n ? commits.pop() : undefined;
    return { commits, done: page.done && !this.pending };
  }

  dispose() { this.source.dispose(); }
}

/**
 * Merges the logs of several repositories by commit date, like IntelliJ's multi-root log.
 */
export class MergedStream implements CommitSource {
  private readonly buffers: Commit[][];
  private readonly finished: boolean[];

  constructor(private readonly streams: CommitSource[]) {
    this.buffers = streams.map(() => []);
    this.finished = streams.map(() => false);
  }

  private async fill(i: number) {
    if (this.finished[i] || this.buffers[i].length) return;
    const r = await this.streams[i].next(200);
    this.buffers[i].push(...r.commits);
    if (r.done) this.finished[i] = true;
  }

  async next(n: number): Promise<{ commits: Commit[]; done: boolean }> {
    const out: Commit[] = [];
    while (out.length < n) {
      await Promise.all(this.streams.map((_, i) => this.fill(i)));
      let best = -1;
      for (let i = 0; i < this.buffers.length; i++) {
        const c = this.buffers[i][0];
        if (c && (best < 0 || c.commitDate > this.buffers[best][0].commitDate)) best = i;
      }
      if (best < 0) break;
      out.push(this.buffers[best].shift()!);
    }
    const done = this.buffers.every((b, i) => !b.length && this.finished[i]);
    return { commits: out, done };
  }

  dispose() {
    this.streams.forEach(s => s.dispose());
  }
}

/**
 * Loaded part of the log for one tab: commits in display order plus their graph rows.
 * Loads lazily from LogStreams as the table scrolls. With several repositories the logs are merged.
 */
export class LogModel {
  rows: LogRow[] = [];
  done = false;
  error: string | undefined;
  private stream: CommitSource | undefined;
  private layout = new GraphLayout();
  /** Row index per repository and hash; -2 for commits hidden by Collapse Linear Branches. */
  private index = new Map<string, number>();
  private loading: Promise<void> | undefined;
  private generationValue = 0;
  /** Linear graph (file history with --follow), or no edges (text/user/date filters). */
  private graphMode: 'full' | 'linear' | 'none' = 'full';
  private pendingLinear: Commit | undefined;
  private headReach = new Set<string>();
  private heads = new Set<string>();
  private collapseLinear = false;

  /** Each linear fragment: its newest commit -> all of its commits, newest first. */
  private fragments = new Map<string, string[]>();
  private fragmentOf = new Map<string, string>();
  /** Fragments whose folded state differs from the global option. */
  private overrides = new Set<string>();
  /** The newest commit of a linear run that may continue in the next page. */
  /** Commits and child links seen so far, used to recognise linear fragments across pages. */
  private seen: Commit[] = [];
  private children = new Map<string, string[]>();
  /** Linear commits whose parent has not been read yet; they may still turn out to be inside a fragment. */
  private deferred: string[] = [];
  hiddenCount = 0;

  private readonly displayParents = new Map<string, string[]>();

  constructor(private repos: Repository[], private readonly storage?: string) {}

  /** Bumped by every reset; rows sent to the webview carry it so stale rows are dropped. */
  get generation() {
    return this.generationValue;
  }

  get segments(): Segment[] {
    return this.layout.segments;
  }

  get repositories() {
    return this.repos;
  }

  setRepositories(repos: Repository[]) {
    this.repos = repos;
  }

  key(hash: string, root: string) {
    return logKey(hash, this.repos.length > 1 ? root : undefined);
  }

  private keyCommit(c: Commit): Commit {
    if (this.repos.length === 1) return c;
    return { ...c, hash: this.key(c.hash, c.root), parents: c.parents.map(p => this.key(p, c.root)) };
  }

  /** Restarts loading with new filters. Resolves after the first page is loaded. */
  async reset(filters: LogFilters, options: LogOptions, me?: string[]): Promise<void> {
    this.stream?.dispose();
    const gen = ++this.generationValue;
    this.stream = undefined;
    this.loading = undefined;
    this.rows = [];
    this.index.clear();
    this.displayParents.clear();
    this.done = false;
    this.error = undefined;
    this.layout = new GraphLayout();
    this.pendingLinear = undefined;
    this.fragments.clear();
    this.fragmentOf.clear();
    this.overrides = new Set(options.linearOverrides);
    this.seen = [];
    this.children = new Map();
    this.deferred = [];
    this.hiddenCount = 0;
    this.headReach = new Set(this.repos.flatMap(r => r.info.headHash ? [this.key(r.info.headHash, r.root)] : []));
    this.heads = new Set(this.headReach);
    this.graphMode = filters.follow || filters.lines ? 'linear' : isStructureBroken(filters) ? 'none' : 'full';
    this.collapseLinear = !!options.collapseLinear && this.graphMode === 'full';
    const resolved: LogFilters = { ...filters, users: filters.users.flatMap(u => (u === 'me' ? (me ?? []) : [u])) };
    const primary = this.repos[0]?.root ?? '';
    const plans = this.repos.flatMap(repo => {
      if (repo.info.empty) return [];
      const f = this.repos.length > 1 ? filtersForRepo(resolved, repo, primary) : resolved;
      return f ? [{ repo, filters: f }] : [];
    });
    // Do not publish streams or hash hits from an older filter request.
    const hits: Commit[] = [];
    for (const { repo, filters: f } of plans) {
      if (!f.text || !HASH_RE.test(f.text.trim())) continue;
      const r = await repo.exec(['rev-parse', '-q', '--verify', `${f.text.trim()}^{commit}`], { allowFailure: true, quiet: true });
      if (gen !== this.generationValue) return;
      if (r.exitCode !== 0) continue;
      const hit = new LogStream(repo.root, ['-1', r.stdout.trim(), '--']);
      try {
        const { commits } = await hit.next(1);
        if (gen !== this.generationValue) return;
        hits.push(...commits);
      } finally {
        hit.dispose();
      }
    }
    if (!plans.length) {
      this.done = true;
      return;
    }
    const sources = plans.map(({ repo, filters }) => {
      const args = logArgs(filters, options);
      const indexable = !isStructureBroken(filters) && !filters.paths.length && !filters.lines && !filters.branches.length && !repo.info.shallow;
      const source = this.storage && indexable ? new IndexedLog(this.storage, repo, args) : new LogStream(repo.root, args);
      if (options.sort !== 'linearize' || this.graphMode !== 'full' || options.firstParent || options.noMerges) return source;
      return new LinearizedLog(source, (hash, parent) => {
        if (gen === this.generationValue) this.displayParents.set(this.key(hash, repo.root), [this.key(parent, repo.root)]);
      });
    });
    this.stream = sources.length === 1 ? sources[0] : new MergedStream(sources);
    if (hits.length) this.append(hits);
    await this.ensure(PAGE);
  }

  /** Makes sure at least `count` rows are loaded (or the log ended). */
  async ensure(count: number): Promise<void> {
    while (this.rows.length < count && !this.done && this.stream) {
      if (!this.loading) {
        const gen = this.generationValue;
        this.loading = (async () => {
          try {
            const { commits, done } = await this.stream!.next(Math.max(PAGE, count - this.rows.length));
            if (gen !== this.generationValue) return;
            this.append(commits);
            if (done) {
              this.done = true;
              this.flushLinear();
            }
          } catch (e) {
            if (gen !== this.generationValue) return;
            this.error = e instanceof Error ? e.message : String(e);
            this.done = true;
          } finally {
            if (gen === this.generationValue) this.loading = undefined;
          }
        })();
      }
      const gen = this.generationValue;
      await this.loading;
      if (gen !== this.generationValue) return;
    }
  }

  /**
   * Adds a page to the layout. Linear fragments are recognised first, because whether a commit is the
   * middle of one depends on the commits that follow it. A linear commit whose parent is not read yet
   * is deferred: it is laid out with the next page, once it is known whether it is the visible end of
   * its fragment or part of its hidden middle, so it is never shown and then hidden again.
   */
  private append(page: Commit[]) {
    const commits = this.repos.length > 1 ? page.map(c => this.keyCommit(c)) : page;
    // The commits an earlier page could not classify yet. This page decides what they are.
    const waiting = this.waiting();
    const hidden = this.graphMode === 'full' ? this.linearFragments(commits) : new Set<string>();
    const deferred = new Set(this.graphMode === 'full' ? this.deferred : []);
    const commitOf = new Map(this.seen.map(c => [c.hash, c]));
    for (const hash of waiting) {
      const c = commitOf.get(hash)!;
      if (hidden.has(hash)) this.hide(c);
      else this.push(c, this.graphMode === 'none' ? [] : c.parents);
    }
    for (const c of commits) {
      if (this.index.has(c.hash)) continue;
      if (this.graphMode === 'linear') {
        // Each commit links to the next one in the list: layout is done one commit late.
        if (this.pendingLinear) this.push(this.pendingLinear, [c.hash]);
        this.pendingLinear = c;
        this.index.set(c.hash, -1);
        continue;
      }
      if (hidden.has(c.hash)) {
        this.hide(c);
        continue;
      }
      if (deferred.has(c.hash)) continue;
      this.push(c, this.graphMode === 'none' ? [] : c.parents);
    }
  }

  /**
   * Collapse Linear Branches (IntelliJ): a linear fragment is a run of commits with one parent and one
   * child each. Its first and last commit stay visible and are joined by a dotted edge; the commits
   * between them are hidden. Children come before parents, so a fragment is complete once its last
   * commit is seen. A commit with a reference, a second parent or a second child ends the fragment.
   *
   * A fragment is folded when the global option and the fragment's own override agree that it is.
   * Recognition only reads the log; nothing is hidden here. A commit can be inside a fragment only
   * once its parent is known, so the last commits of a page stay deferred until the next page
   * arrives, and are classified together with it. Returns the commits to hide.
   */
  private linearFragments(commits: Commit[]): Set<string> {
    for (const c of commits) for (const p of c.parents) this.children.set(p, [...(this.children.get(p) ?? []), c.hash]);
    this.seen.push(...commits);
    const byHash = new Map(this.seen.map(c => [c.hash, c]));
    /** Newest first, like the log. */
    const kids = (hash: string) => this.children.get(hash) ?? [];
    /** Carries no reference and does not branch: it can be the end of a linear fragment. */
    const plain = (hash: string) => {
      const c = byHash.get(hash);
      return !!c && c.parents.length === 1 && c.refs.length === 0 && !this.heads.has(hash);
    };
    /** A linear member: plain, and the only child of its parent as far as the log knows. */
    const linear = (hash: string) => plain(hash) && kids(hash).length === 1;

    const hidden = new Set<string>();
    const pending = [...this.deferred, ...commits.map(c => c.hash)];
    this.deferred = [];
    for (const hash of pending) {
      if (!linear(hash)) continue;
      const c = byHash.get(hash)!;
      const parent = c.parents[0];
      if (!byHash.has(parent)) {
        // The parent has not been read yet: decide once the next page arrives.
        this.deferred.push(hash);
        continue;
      }
      // The middle of a fragment: a linear commit whose linear parent has it as its only child, and
      // which continues a fragment from above. A child that carries a reference or branches is the
      // visible end above it, so this commit is the visible newest end of its own fragment.
      const child = kids(hash)[0];
      if (!linear(parent) || kids(parent)[0] !== hash || !plain(child)) continue;
      const head = this.fragmentOf.get(child) ?? child;
      this.fragmentOf.set(hash, head);
      this.fragmentOf.set(parent, head);
      const members = this.fragments.get(head) ?? [head];
      if (!members.includes(parent)) members.push(parent);
      this.fragments.set(head, members);
      if (this.collapseLinear !== this.overrides.has(head)) hidden.add(hash);
    }
    return hidden;
  }

  /**
   * The deferred commits of earlier pages that are still waiting, in log order. They are laid out
   * before the next page, once `linearFragments` has classified them.
   */
  private waiting(): string[] {
    return this.deferred;
  }

  /** The complete, foldable linear fragment that `key` belongs to. */
  fragment(key: string): string | undefined {
    const head = this.fragmentOf.get(key);
    return head && this.fragments.has(head) ? head : undefined;
  }

  /** The linear fragment an edge lies on, when both ends belong to it. */
  segmentFragment(id: number): string | undefined {
    const edge = this.segments[id];
    if (!edge) return undefined;
    const head = this.fragmentOf.get(edge.from);
    return head && this.fragmentOf.get(edge.to) === head ? head : undefined;
  }

  /** Children of a commit, newest first, whether or not they are visible rows. */
  childrenOf(key: string): string[] {
    return this.children.get(key) ?? [];
  }

  /** Reachability from HEAD carries through hidden commits, so the branch highlight stays continuous. */
  private reach(c: Commit) {
    if (this.headReach.has(c.hash)) for (const p of c.parents) this.headReach.add(p);
  }

  private hide(c: Commit) {
    this.index.set(c.hash, -2);
    this.hiddenCount++;
    this.reach(c);
    this.layout.collapse(c.hash, this.displayParents.get(c.hash)?.[0] ?? c.parents[0]);
  }

  private flushLinear() {
    if (this.pendingLinear) {
      this.push(this.pendingLinear, []);
      this.pendingLinear = undefined;
    }
  }

  private push(c: Commit, parents: string[]) {
    this.index.set(c.hash, this.rows.length);
    const inHead = this.headReach.has(c.hash);
    this.reach(c);
    const commit = logRoot(c.hash) ? { ...c, hash: logHash(c.hash), parents: c.parents.map(logHash) } : c;
    this.rows.push({ commit, graph: this.layout.add(c.hash, this.displayParents.get(c.hash) ?? parents), inHead });
  }

  indexOf(hash: string): number {
    const i = this.index.get(hash);
    return i === undefined || i < 0 ? -1 : i;
  }

  /** True when the commit was loaded but hidden by Collapse Linear Branches. */
  isHidden(hash: string): boolean {
    if (this.index.get(hash) === -2) return true;
    if (logHash(hash).length >= 40) return false;
    for (const [h, i] of this.index) if (i === -2 && logRoot(hash) === logRoot(h) && h.startsWith(logHash(hash))) return true;
    return false;
  }

  /** Repository of a loaded commit. */
  rootOf(hash: string): string | undefined {
    return this.rows[this.indexOf(hash)]?.commit.root;
  }

  /** Resolve through the host stream even when the target is outside the Webview cache. */
  async find(key: string, maxRows = Infinity, cancelled: () => boolean = () => false): Promise<number> {
    const gen = this.generationValue;
    const hash = logHash(key);
    const root = logRoot(key);
    let scanned = 0;
    while (gen === this.generationValue && !cancelled()) {
      const exact = this.indexOf(key);
      if (exact >= 0) return exact;
      if (hash.length < 40) {
        for (; scanned < this.rows.length; scanned++) {
          const c = this.rows[scanned].commit;
          if ((!root || c.root === root) && c.hash.startsWith(hash)) return scanned;
        }
      }
      if (this.done || !this.stream || this.rows.length >= maxRows || this.index.get(key) === -2) break;
      await this.ensure(Math.min(maxRows, this.rows.length + PAGE * 4));
    }
    return -1;
  }

  dispose() {
    this.generationValue++;
    this.stream?.dispose();
    this.stream = undefined;
  }
}
