import { doPush, outgoingCommits } from '../ops/remote';
import { commitChecks } from '../ops/github';
import { deletionGuard, ensureUnprotected } from '../ops/protection';
import { runRefAction } from '../ops/branches';
import { deleteBranches, type DeleteTarget } from '../ops/branchDeletion';
import { logHash } from '../../shared/logIdentity';
import { repositoryLabel } from '../../shared/repositoryLabel';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { translate } from '../../shared/l10n';
import { Ctx } from '../../context';
import { LONG_EDGE_SIZE, visualizeRow } from '../../git/graph';
import { Repository } from '../../git/repository';
import { openChangeDiff, openMultiDiff, REV_EMPTY, toGitUri } from '../../host/gitContent';
import { showDialog } from '../../host/dialog';
import { WebviewConnection } from '../../host/webviewHost';
import {
  ContextInfo,
  DEFAULT_LOG_SETTINGS,
  DetailsResult,
  FileDiffResult,
  LogInit,
  LogMode,
  LogRepo,
  LogUiSettings,
  RefreshEvent,
  RowData,
  RowsResult,
  SignatureInfo,
} from '../../shared/logProtocol';
import { Change, Ref } from '../../shared/types';
import { containingBranches, EMPTY_TREE, loadChanges, loadChangesToParents, loadDetails, parseNameStatus } from './details';
import { fileDiff } from './fileDiff';
import { filtersTitle, LogFilters, LogOptions } from './filters';
import { addCommitsToRemoteBranch, dropSelectedChanges, EditResult, extractSelectedChanges, InMemoryError, MergeConflictError, undoEdit } from './inMemory';
import { LogModel } from './model';
import { normalizeColumnOrder } from '../../shared/logColumns';

const SETTINGS_KEY = 'ideagittool.log.ui';

export function getLogSettings(ctx: Ctx): LogUiSettings {
  const s = ctx.extension.globalState.get<Partial<LogUiSettings>>(SETTINGS_KEY, {});
  return { ...DEFAULT_LOG_SETTINGS, ...s, columns: { ...DEFAULT_LOG_SETTINGS.columns, ...s.columns }, columnWidths: { ...DEFAULT_LOG_SETTINGS.columnWidths, ...s.columnWidths }, columnOrder: normalizeColumnOrder(s.columnOrder) };
}

/** Every open tab, so that settings changes reach all of them. */
const allTabs = new Set<LogTab>();

export interface LogTabState {
  root: string;
  mode: LogMode;
  filters: LogFilters;
  options: LogOptions;
  compare?: { ref: string; with: string };
  select?: string;
  /** Show all repositories of the workspace in one log (multi-root log). */
  multi?: boolean;
}

let tabCounter = 0;

/**
 * Host side of one log tab (main log, extra tab, file history or branch comparison).
 */
export class LogTab implements vscode.Disposable {
  readonly id = `log${++tabCounter}`;
  private model: LogModel;
  private repo: Repository;
  private readonly disposables: vscode.Disposable[] = [];
  private conn: WebviewConnection | undefined;
  private me = { name: '', email: '' };
  private onTitleEmitter = new vscode.EventEmitter<string>();
  readonly onTitle = this.onTitleEmitter.event;
  private refreshTimer: NodeJS.Timeout | undefined;
  /** In-flight model reset; row requests wait for it so that rows of two generations never mix. */
  private resetting: Promise<void> | undefined;

  constructor(
    private readonly ctx: Ctx,
    repo: Repository,
    public state: LogTabState,
    private readonly persistKey?: string,
  ) {
    this.repo = repo;
    this.model = new LogModel(this.tabRepos(), ctx.extension?.storageUri?.fsPath);
    allTabs.add(this);
    ctx.repos.onDidChangeRepository(
      e => {
        if (!e.refs || !this.model.repositories.includes(e.repo)) return;
        // Debounce: a rebase moves HEAD many times.
        clearTimeout(this.refreshTimer);
        this.refreshTimer = setTimeout(() => void this.refresh(), 400);
      },
      null,
      this.disposables,
    );
    ctx.repos.onDidChangeRepositories(
      () => {
        if (!this.state.multi) return;
        this.model.setRepositories(this.tabRepos());
        void this.refresh();
      },
      null,
      this.disposables,
    );
  }

  /** Repositories shown by this tab. */
  private tabRepos(): Repository[] {
    if (!this.state.multi) return [this.repo];
    const all = this.ctx.repos.repositories;
    if (!all.includes(this.repo) && all.length) this.repo = all[0];
    return all.includes(this.repo) ? [this.repo, ...all.filter(r => r !== this.repo)] : [];
  }

  private get multi() {
    return this.model.repositories.length > 1;
  }

  get title(): string {
    if (this.state.mode === 'history') return translate('History: {0}', filtersTitle(this.state.filters));
    if (this.state.mode === 'compare' && this.state.compare) return translate('{0} vs {1}', this.state.compare.ref, this.state.compare.with);
    const t = filtersTitle(this.state.filters);
    return t ? translate('Log: {0}', t) : translate('Log');
  }

  get root() {
    return this.repo.root;
  }

  /** An old selection must never silently resolve to a different repository. */
  private repoOf(key: string): Repository {
    return this.repoByRoot(this.model.rootOf(key));
  }

  private repoByRoot(root: string | undefined): Repository {
    const repo = this.model.repositories.find(r => r.root === root);
    if (!repo) throw new Error(translate('The repository is not available any more'));
    return repo;
  }

  /** Attaches the webview (panel or view). */
  attach(webview: vscode.Webview) {
    this.conn?.dispose();
    const conn = new WebviewConnection(webview, 'log', () => this.initData(), this.title);
    this.conn = conn;
    conn.handleAll({
      rows: (p: { start: number; count: number }) => this.rows(p.start, p.count),
      setFilters: (p: { filters: LogFilters; options: LogOptions }) => this.setFilters(p.filters, p.options),
      details: (p: { hashes: string[]; toParents?: boolean }) => this.details(p.hashes, p.toParents),
      containing: (hash: string) => this.containing(hash),
      contextInfo: (hashes: string[]) => this.contextInfo(hashes),
      saveSettings: (s: LogUiSettings) => this.saveSettings(s),
      authors: () => this.authors(),
      find: (query: string | { hash: string; root?: string }) => this.find(query),
      relatives: (p: { key: string; direction: 'parent' | 'child' }) => this.relatives(p.key, p.direction),
      commitAction: (p: { id: string; hashes: string[]; arg?: string }) => this.commitAction(p.id, p.hashes, p.arg),
      changeAction: (p: { id: string; changes: Change[]; left: string; right: string; hashes: string[] }) => this.changeAction(p.id, p.changes, p.left, p.right, p.hashes),
      branchAction: (p: { id: string; name: string; type: string; root?: string; roots?: string[] }) => this.branchAction(p.id, p.name, p.type, p.root, p.roots),
      deleteBranches: (targets: DeleteTarget[]) => deleteBranches(this.ctx, targets),
      command: (p: { id: string; args?: unknown }) => vscode.commands.executeCommand(p.id, p.args),
      pickPaths: () => this.pickPaths(),
      pickDate: (p: { which: 'since' | 'until' }) => this.pickDate(p.which),
      pickBranches: () => this.pickBranches(),
      copy: (text: string) => vscode.env.clipboard.writeText(text),
      newTab: (p?: { filters?: LogFilters }) => vscode.commands.executeCommand('ideagittool.log.newTab', { root: this.repo.root, filters: p?.filters, multi: this.state.multi }),
      input: (p: { title: string; prompt?: string; value?: string }) => vscode.window.showInputBox({ title: p.title, prompt: p.prompt, value: p.value }),
      refreshRepo: () => Promise.all(this.model.repositories.map(r => r.refresh())),
      openUrl: (url: string) => vscode.env.openExternal(vscode.Uri.parse(url)),
      checks: async (hashes: string[]) => {
        const statuses: Record<string, string> = {};
        for (const [repo, list] of this.groupByRepo(hashes)) {
          try {
            const results = await commitChecks(repo, list);
            for (const hash of list) statuses[this.model.key(hash, repo.root)] = results.get(hash) ?? translate('Unavailable');
          } catch {
            for (const hash of list) statuses[this.model.key(hash, repo.root)] = translate('Unavailable');
          }
        }
        return statuses;
      },
      signatures: (hashes: string[]) => this.signatures(hashes),
      cherryPicked: (p: { branch: string }) => this.cherryPicked(p.branch),
      myBranches: () => this.myBranches(),
      fileDiff: (p: { change: Change; left: string; right: string; context: number }) => this.fileDiff(p.change, p.left, p.right, p.context),
    });
    return conn;
  }

  private repoInfos(): LogRepo[] {
    const repos = this.model.repositories;
    return repos.map((r, i) => ({
      root: r.root,
      name: repositoryLabel(r, repos),
      head: { branch: r.info.branch, hash: r.info.headHash, detached: r.info.detached, operation: r.info.operation },
      color: i,
    }));
  }

  private allRefs(): Ref[] {
    const repos = this.multi ? this.model.repositories : [this.repo];
    return repos.flatMap(repo => {
      const blocked = deletionGuard(repo);
      return repo.refs.map(ref => ({ ...ref, root: this.multi ? repo.root : ref.root, deleteDisabled: blocked(ref) }));
    });
  }

  private head() {
    return { branch: this.repo.info.branch, hash: this.repo.info.headHash, detached: this.repo.info.detached, operation: this.repo.info.operation };
  }

  private initData(): LogInit {
    return {
      tabId: this.id,
      mode: this.state.mode,
      title: this.title,
      repos: this.repoInfos(),
      multi: this.multi,
      root: this.repo.root,
      refs: this.allRefs(),
      head: this.head(),
      filters: this.state.filters,
      options: this.state.options,
      settings: getLogSettings(this.ctx),
      me: this.me,
      compare: this.state.compare,
      select: this.state.select,
    };
  }

  async start() {
    const name = (await this.repo.getConfig('user.name')) ?? '';
    const email = (await this.repo.getConfig('user.email')) ?? '';
    this.me = { name, email };
    await this.reset();
  }

  private reset(): Promise<void> {
    const p = this.model.reset(this.state.filters, this.state.options, this.meAuthors());
    this.resetting = p;
    const finish = () => { if (this.resetting === p) this.resetting = undefined; };
    void p.then(finish, finish);
    return p;
  }

  private meAuthors() {
    return [this.me.email || this.me.name].filter(Boolean);
  }

  private toRow(i: number, showLongEdges: boolean): RowData {
    const { commit: c, graph, inHead } = this.model.rows[i];
    const g = visualizeRow(graph, i, this.model.segments, showLongEdges);
    for (const edge of g.edges) {
      if (edge.seg !== undefined && !edge.arrow) edge.fragment = this.model.segmentFragment(edge.seg);
    }
    const row: RowData = { h: c.hash, p: c.parents, s: c.subject, an: c.authorName, ae: c.authorEmail, at: c.authorDate, cn: c.committerName, ct: c.commitDate, refs: c.refs, g, b: inHead };
    if (this.multi) {
      row.r = this.model.repositories.findIndex(r => r.root === c.root);
      row.k = this.model.key(c.hash, c.root);
    }
    return row;
  }

  async rows(start: number, count: number): Promise<RowsResult> {
    while (this.resetting) await this.resetting;
    const gen = this.model.generation;
    const showLongEdges = getLogSettings(this.ctx).showLongEdges;
    // Load ahead so that the length of edges near the requested rows is known (long edges are cut).
    await this.model.ensure(start + count + (showLongEdges ? 1000 : LONG_EDGE_SIZE) + 3);
    if (gen !== this.model.generation) return this.rows(start, count);
    const end = Math.min(this.model.rows.length, start + count);
    const rows: RowData[] = [];
    for (let i = start; i < end; i++) rows.push(this.toRow(i, showLongEdges));
    return { start, rows, total: this.model.rows.length, done: this.model.done, error: this.model.error, gen };
  }

  async setFilters(filters: LogFilters, options: LogOptions) {
    this.historyPaths = undefined;
    this.state = { ...this.state, filters, options };
    this.persist();
    await this.reset();
    this.onTitleEmitter.fire(this.title);
    return { total: this.model.rows.length, done: this.model.done, title: this.title, gen: this.model.generation, hidden: this.model.hiddenCount };
  }

  private persist() {
    if (this.persistKey) void this.ctx.extension.workspaceState.update(this.persistKey, { filters: this.state.filters, options: this.state.options });
  }

  async refresh() {
    this.historyPaths = undefined;
    const reset = this.reset();
    const gen = this.model.generation;
    await reset;
    if (gen !== this.model.generation) return;
    const event: RefreshEvent = {
      refs: this.allRefs(),
      head: this.head(),
      repos: this.repoInfos(),
      total: this.model.rows.length,
      done: this.model.done,
      gen: this.model.generation,
    };
    this.conn?.post('refresh', event);
  }

  /** Selects a commit in this tab (navigates). Returns false when not found in the log. */
  async select(hash: string, root = this.repo.root): Promise<boolean> {
    if (!this.model.repositories.some(r => r.root === root)) return false;
    const i = await this.findIndex(this.model.key(hash, root));
    if (i < 0) return false;
    const commit = this.model.rows[i]?.commit;
    if (!commit || commit.root !== root || !commit.hash.startsWith(hash)) return false;
    this.conn?.post('select', { hash: this.model.key(commit.hash, root), index: i, total: this.model.rows.length });
    return true;
  }

  /** Finds a commit; expands collapsed linear branches when the commit is hidden by them. */
  private async findIndex(hash: string): Promise<number> {
    while (this.resetting) await this.resetting;
    const gen = this.model.generation;
    const cached = this.model.indexOf(hash);
    if (cached >= 0) return cached;
    // Ordinary branch clicks stay silent. Offer cancellation only for a deep scan.
    let i = await this.model.find(hash, this.model.rows.length + 2000);
    if (i < 0 && gen === this.model.generation && !this.model.done && !this.model.isHidden(hash)) i = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: translate('Locating commit…'), cancellable: true },
      (_, token) => this.model.find(hash, Infinity, () => token.isCancellationRequested),
    );
    if (gen !== this.model.generation) return -1;
    // A hidden commit is inside a folded fragment: unfold that fragment so the commit can be shown.
    const anchor = i < 0 ? this.model.fragment(hash) : undefined;
    if (anchor) {
      const options = this.state.options;
      const overrides = new Set(options.linearOverrides);
      // Folded = global option XOR override. The fragment is folded, so flipping its override unfolds it.
      if (!overrides.delete(anchor)) overrides.add(anchor);
      await this.setFilters(this.state.filters, { ...options, linearOverrides: [...overrides] });
      this.conn?.post('optionsChanged', { options: this.state.options, total: this.model.rows.length, done: this.model.done, gen: this.model.generation });
      i = await this.model.find(hash);
    }
    return i;
  }

  /** Parents and children come from the host graph, independent of the Webview's current page. */
  private async relatives(key: string, direction: 'parent' | 'child') {
    const gen = this.model.generation;
    const index = this.model.indexOf(key);
    if (index < 0) return;
    const { commit } = this.model.rows[index];
    const candidates = direction === 'parent'
      ? commit.parents.map(h => this.model.key(h, commit.root))
      : this.model.childrenOf(key);
    if (!candidates.length) return;
    let hash = candidates[0];
    if (candidates.length > 1) {
      const picked = await vscode.window.showQuickPick(candidates.map(id => ({
        id, label: logHash(id).slice(0, 8), description: this.model.rows[this.model.indexOf(id)]?.commit.subject,
      })), { title: direction === 'parent' ? translate('Select Parent to Navigate') : translate('Select Child to Navigate') });
      if (!picked || gen !== this.model.generation) return;
      hash = picked.id;
    }
    return this.find({ hash });
  }

  private groupByRepo(hashes: string[]): Map<Repository, string[]> {
    const groups = new Map<Repository, string[]>();
    for (const h of hashes) {
      const repo = this.repoOf(h);
      const list = groups.get(repo) ?? [];
      list.push(logHash(h));
      groups.set(repo, list);
    }
    return groups;
  }

  private async details(hashes: string[], toParents?: boolean): Promise<DetailsResult> {
    const ordered = [...hashes].sort((a, b) => this.model.indexOf(a) - this.model.indexOf(b));
    const groups = this.groupByRepo(ordered);
    const details = [];
    const changes: Change[] = [];
    const revs: NonNullable<DetailsResult['revs']> = {};
    let toParentsResult: DetailsResult['toParents'];
    for (const [repo, list] of groups) {
      const parentsOf = (h: string) => this.model.rows[this.model.indexOf(this.model.key(h, repo.root))]?.commit.parents;
      details.push(...(await loadDetails(repo, list.slice(0, 50))));
      const result = await loadChanges(repo, list, parentsOf);
      changes.push(...result.changes);
      revs[repo.root] = { left: result.left, right: result.right };
      const parents = ordered.length === 1 && toParents ? parentsOf(list[0]) : undefined;
      if (parents && parents.length > 1) toParentsResult = await loadChangesToParents(repo, list[0], parents);
    }
    const index = (c: { root: string; hash: string }) => this.model.indexOf(this.model.key(c.hash, c.root));
    details.sort((a, b) => index(a) - index(b));
    const first = Object.values(revs)[0];
    return { details, changes, ...first, revs: groups.size > 1 ? revs : undefined, toParents: toParentsResult };
  }

  private async containing(key: string): Promise<string[]> {
    const repo = this.repoOf(key);
    const hash = logHash(key);
    const branches = await containingBranches(repo, hash);
    const inHead = await repo.exec(['merge-base', '--is-ancestor', hash, 'HEAD'], { allowFailure: true, quiet: true });
    if (inHead.exitCode === 0) branches.unshift('HEAD');
    return branches;
  }

  private async contextInfo(keys: string[]): Promise<ContextInfo> {
    const repo = this.repoOf(keys[0]);
    const mixedRoots = this.groupByRepo(keys).size > 1;
    const hashes = keys.map(logHash);
    const isAncestor = async (a: string, b: string) => (await repo.exec(['merge-base', '--is-ancestor', a, b], { allowFailure: true, quiet: true })).exitCode === 0;
    let inHead = !repo.info.empty && !mixedRoots;
    let pushed = false;
    let hasMerges = false;
    for (const key of keys) {
      const h = logHash(key);
      if (inHead && !(await isAncestor(h, 'HEAD'))) inHead = false;
      if (!mixedRoots && repo.info.upstream && (await isAncestor(h, '@{upstream}'))) pushed = true;
      if ((this.model.rows[this.model.indexOf(key)]?.commit.parents.length ?? 0) > 1) hasMerges = true;
    }
    const refs = hashes.length === 1 ? repo.refs.filter(r => r.hash === hashes[0]).map(r => ({ ...r, root: repo.root, deleteDisabled: deletionGuard(repo)(r) })) : [];
    return {
      inHead,
      pushed,
      hasMerges,
      isHead: hashes.length === 1 && hashes[0] === repo.info.headHash,
      refs,
      webUrl: hashes.length === 1 ? webCommitUrl(repo, hashes[0]) : undefined,
      operation: repo.info.operation,
      mixedRoots,
      hasRemoteBranches: repo.refs.some(r => r.type === 'remote'),
    };
  }

  private async saveSettings(s: LogUiSettings) {
    await this.ctx.extension.globalState.update(SETTINGS_KEY, s);
    for (const t of allTabs) if (t !== this) t.conn?.post('settings', s);
  }

  private async authors(): Promise<string[]> {
    const seen = new Set<string>();
    for (const repo of this.model.repositories) {
      const out = await repo.execText(['shortlog', '-sne', '--all', '--no-merges', '-n'], { allowFailure: true, quiet: true, input: '' });
      for (const l of out.split('\n')) {
        const a = l.replace(/^\s*\d+\s+/, '').trim();
        if (a) seen.add(a);
      }
    }
    return [...seen];
  }

  private async resolveCommit(q: string): Promise<string | undefined> {
    for (const repo of this.model.repositories) {
      if (this.state.filters.roots?.length && !this.state.filters.roots.includes(repo.root)) continue;
      const ref = repo.refs.find(r => r.name === q || r.fullName === q);
      if (ref?.hash) return this.model.key(ref.hash, repo.root);
      const r = await repo.exec(['rev-parse', '-q', '--verify', `${q}^{commit}`], { allowFailure: true, quiet: true });
      if (r.exitCode === 0) return this.model.key(r.stdout.trim(), repo.root);
    }
    void vscode.window.showWarningMessage(translate('{0} not found', q));
    return undefined;
  }

  /** A valid commit outside the current filters is a silent miss. */
  private async find(query: string | { hash: string; root?: string }): Promise<{ index: number; hash: string } | undefined> {
    if (typeof query !== 'string' && query.root && !this.model.repositories.some(r => r.root === query.root)) return;
    const hash = typeof query === 'string' ? await this.resolveCommit(query) : query.root ? this.model.key(query.hash, query.root) : query.hash;
    if (!hash) return undefined;
    const index = await this.findIndex(hash);
    return index >= 0 && this.model.indexOf(hash) === index ? { index, hash } : undefined;
  }

  // ------------------------------------------------------------------ highlighters and columns

  /** The last single-file diff opened from this log, followed by single clicks in the changes tree. */
  private diffTab?: { original: vscode.Uri; modified: vscode.Uri };

  /** The editor tab showing that diff, when it is open and the active tab of its group. */
  private shownDiffTab(d: { original: vscode.Uri; modified: vscode.Uri }): vscode.Tab | undefined {
    return vscode.window.tabGroups.all
      .map(g => g.activeTab)
      .find(t => t?.input instanceof vscode.TabInputTextDiff && t.input.original.toString() === d.original.toString() && t.input.modified.toString() === d.modified.toString());
  }

  private signatureCache = new Map<string, SignatureInfo>();

  /** GPG Signature column: %G? for the visible commits, loaded lazily like IntelliJ. */
  private async signatures(hashes: string[]): Promise<Record<string, SignatureInfo>> {
    const out: Record<string, SignatureInfo> = {};
    const missing = hashes.filter(h => {
      const c = this.signatureCache.get(h);
      if (c) out[h] = c;
      return !c;
    });
    for (const [repo, list] of this.groupByRepo(missing)) {
      const text = await repo.execText(['show', '-s', '--format=%H%x00%G?%x00%GS%x00%GK%x01', ...list, '--'], { quiet: true, allowFailure: true });
      for (const rec of text.split('\x01')) {
        const [h, status, signer, key] = rec.replace(/^\n/, '').split('\0');
        if (!h || !status) continue;
        const info: SignatureInfo = { status, signer: signer || undefined, key: key || undefined };
        const id = this.model.key(h, repo.root);
        this.signatureCache.set(id, info);
        out[id] = info;
      }
    }
    return out;
  }

  /**
   * Not Cherry-Picked Commits highlighter: commits of `branch` whose changes are not in the current
   * branch yet (`git cherry`-like comparison by patch id). Returns those hashes; the other commits are dimmed.
   */
  private async cherryPicked(branch: string): Promise<{ nonPicked: string[] }> {
    const nonPicked: string[] = [];
    for (const repo of this.model.repositories) {
      if (!repo.refs.some(r => r.name === branch || r.fullName === branch)) continue;
      const target = repo.info.branch ?? 'HEAD';
      const out = await repo.execText(['rev-list', '--cherry-pick', '--right-only', '--no-merges', `${target}...${branch}`], { quiet: true });
      nonPicked.push(...out.split('\n').filter(Boolean).map(h => this.model.key(h, repo.root)));
    }
    return { nonPicked };
  }

  /** Show My Branches: local branches whose exclusive commits are all made by the current Git author. */
  private async myBranches(): Promise<string[]> {
    const mine: string[] = [];
    for (const repo of this.model.repositories) {
      const email = (await repo.getConfig('user.email')) ?? this.me.email;
      const name = (await repo.getConfig('user.name')) ?? this.me.name;
      for (const ref of repo.refs.filter(r => r.type === 'local')) {
        const args = ['log', '--format=%ae%x00%an', ref.fullName, '--not', `--exclude=${ref.fullName}`];
        if (ref.upstream) args.push(`--exclude=refs/remotes/${ref.upstream}`);
        args.push('--branches', '--remotes', '--tags', '--');
        const out = await repo.execText(args, { quiet: true, allowFailure: true });
        const authors = out.split('\n').filter(Boolean);
        if (authors.length && authors.every(a => a.split('\0')[0] === email || a.split('\0')[1] === name)) mine.push(this.multi ? `${repo.root}\0${ref.fullName}` : ref.fullName);
      }
    }
    return mine;
  }

  private fileDiff(change: Change, left: string, right: string, context: number): Promise<FileDiffResult> {
    const repo = this.repoByRoot(change.root);
    return fileDiff(repo, change, left === REV_EMPTY ? EMPTY_TREE : left, right, context);
  }

  // ------------------------------------------------------------------ actions

  private async commitAction(id: string, hashes: string[], arg?: string) {
    if (!hashes.length) return;
    const keys = [...hashes].sort((a, b) => this.model.indexOf(a) - this.model.indexOf(b));
    const ordered = keys.map(logHash);
    if (id === 'copy') return vscode.env.clipboard.writeText(ordered.join(' '));
    const repo = this.repoOf(keys[0]);
    if (keys.some(key => this.repoOf(key) !== repo)) throw new Error(translate('Select commits from one repository'));
    const root = repo.root;
    const run = (cmd: string, args: unknown) => vscode.commands.executeCommand(cmd, args);
    switch (id) {
      case 'createPatch':
        return run('ideagittool.createPatch', { root, hashes: ordered });
      case 'cherryPick':
        // Oldest first.
        return run('ideagittool.cherryPick', { root, hashes: [...ordered].reverse() });
      case 'checkoutRevision':
        return run('ideagittool.checkoutRevision', { root, hash: ordered[0] });
      case 'checkoutBranch':
        return run('ideagittool.branch.checkout', { root, name: arg, type: arg?.includes('/') && repo.refs.some(r => r.type === 'remote' && r.name === arg) ? 'remote' : 'local' });
      case 'showRepositoryAtRevision':
        return run('ideagittool.showRepositoryAtRevision', { root, hash: ordered[0] });
      case 'compareVersions': {
        const [a, b] = [ordered[ordered.length - 1], ordered[0]];
        return this.compareCommits(repo, a, b);
      }
      case 'compareWithLocal':
        return this.compareWithLocal(repo, ordered[0]);
      case 'reset':
        return run('ideagittool.resetHead', { root, hash: ordered[0] });
      case 'revert':
        return run('ideagittool.revertCommits', { root, hashes: ordered });
      case 'undo':
        return run('ideagittool.undoCommit', { root, hash: ordered[ordered.length - 1] });
      case 'reword':
        return run('ideagittool.rewordCommit', { root, hash: ordered[0] });
      case 'fixup':
        return run('ideagittool.fixupCommit', { root, hash: ordered[0] });
      case 'squashInto':
        return run('ideagittool.fixupCommit', { root, hash: ordered[0], squash: true });
      case 'drop':
        return run('ideagittool.dropCommits', { root, hashes: ordered });
      case 'squash':
        return run('ideagittool.squashCommits', { root, hashes: ordered });
      case 'interactiveRebase':
        return run('ideagittool.interactiveRebase', { root, hash: ordered[0] });
      case 'pushUpTo':
        return run('ideagittool.push', { root, upTo: ordered[0] });
      case 'pushSelected':
        return this.addToRemoteBranch(repo, ordered, true);
      case 'addToRemote':
        return this.addToRemoteBranch(repo, ordered);
      case 'newBranch':
        return run('ideagittool.createBranch', { root, startPoint: ordered[0] });
      case 'newTag':
        return run('ideagittool.createTag', { root, hash: ordered[0] });
      case 'showDiff':
        return this.showCommitDiff(repo, ordered);
      case 'showInLog':
        return run('ideagittool.log.selectCommit', { root, hash: ordered[0] });
      case 'historyGet':
      case 'historyShowFile':
      case 'historyCompareWithLocal':
      case 'historyDiff':
      case 'historyAnnotate':
        return this.historyAction(id, ordered);
      case 'openInBrowser': {
        const url = webCommitUrl(repo, ordered[0]);
        if (url) await vscode.env.openExternal(vscode.Uri.parse(url));
        return;
      }
    }
  }

  /** Add Commits to Remote Branch… (GitAddCommitToRemoteBranchAction): pick a remote branch, cherry-pick in memory, push. */
  private async addToRemoteBranch(repo: Repository, hashes: string[], selected = false) {
    const remotes = repo.refs.filter(r => r.type === 'remote');
    const tracked = selected && remotes.find(r => r.name === repo.info.upstream);
    const picked = tracked ? { ref: tracked } : await vscode.window.showQuickPick(
      remotes.map(r => ({ label: r.name, description: r.name === repo.info.upstream ? translate('tracked') : undefined, ref: r })),
      { title: hashes.length === 1 ? translate('Select Remote Branch for Commit') : translate('Select Remote Branch for Commits'), placeHolder: translate('Search remote branches'), matchOnDescription: true },
    );
    if (!picked) return;
    const remote = picked.ref.remote ?? picked.ref.name.split('/')[0];
    const branch = picked.ref.name.slice(remote.length + 1);
    const n = hashes.length;
    try {
      const tip = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: n === 1 ? translate('Adding commit to {0}', branch) : translate('Adding commits to {0}', branch), cancellable: false },
        p => addCommitsToRemoteBranch(repo, hashes, remote, branch, text => p.report({ message: text })),
      );
      if (!tip) {
        void vscode.window.showInformationMessage(translate('Nothing to add: All selected commits are already present on {0}', picked.ref.name));
        return;
      }
      const preview = await outgoingCommits(repo, tip, remote, branch, n + 1);
      if (preview.isNew || !preview.commits.length || preview.commits.length > n) throw new Error(translate('The push target has changed. Review the commits again.'));
      const count = preview.commits.length;
      const push = translate('Push');
      const ok = await vscode.window.showInformationMessage(
        count === 1 ? translate('Push {0} commit to {1} : {2}?', count, remote, branch) : translate('Push {0} commits to {1} : {2}?', count, remote, branch),
        { modal: true, detail: [translate('{0} will become the new head of {1}.', tip.slice(0, 8), picked.ref.name), ...preview.commits.map(c => `${c.hash.slice(0, 8)} ${c.subject}`)].join('\n') },
        push,
      );
      if (ok !== push) return;
      // An immutable source must never trigger a retry that updates the checked-out branch.
      await doPush(this.ctx, repo, { remote, target: branch, source: tip, upTo: true }, false);
    } catch (e) {
      if (e instanceof MergeConflictError) void vscode.window.showErrorMessage(translate('Cherry-pick conflict: Failed to cherry-pick commits onto {0}:\n{1}', picked.ref.name, e.files.join('\n')));
      else void vscode.window.showErrorMessage(translate('Add to remote branch failed: {0}', e instanceof Error ? e.message : String(e)));
    }
  }

  private historyPaths: Map<string, { path: string; oldPath?: string; status: string }> | undefined;

  /** File path at each revision of a file history (follows renames). */
  private async pathsInHistory() {
    if (this.historyPaths) return this.historyPaths;
    const file = this.state.filters.lines?.path ?? this.state.filters.paths[0];
    const start = this.state.filters.branches[0] ?? 'HEAD';
    const map = new Map<string, { path: string; oldPath?: string; status: string }>();
    const out = await this.repo.execText(['--literal-pathspecs', 'log', '--follow', '--name-status', '-z', '--format=%x01%H', start, '--', file], { quiet: true, allowFailure: true });
    for (const rec of out.split('\x01').filter(Boolean)) {
      const [head, ...rest] = rec.split('\0').map(s => s.replace(/^\n/, ''));
      const status = rest[0]?.[0] ?? 'M';
      if (status === 'R' || status === 'C') map.set(head.trim(), { status, oldPath: rest[1], path: rest[2] });
      else map.set(head.trim(), { status, path: rest[1] ?? file });
    }
    this.historyPaths = map;
    return map;
  }

  private async historyAction(id: string, ordered: string[]) {
    const root = this.repo.root;
    const file = this.state.filters.lines?.path ?? this.state.filters.paths[0];
    const paths = await this.pathsInHistory();
    const at = (h: string) => paths.get(h) ?? { path: file, status: 'M' };
    const hash = ordered[0];
    const info = at(hash);
    const change: Change = { root, path: info.path, oldPath: info.oldPath, status: info.status as Change['status'] };
    switch (id) {
      case 'historyGet': {
        const ok = await vscode.window.showWarningMessage(translate('Get revision {0} of {1}? Local changes will be overwritten.', hash.slice(0, 8), info.path), { modal: true }, translate('Get'));
        if (ok) await this.repo.exec(['--literal-pathspecs', 'checkout', hash, '--', info.path]);
        return;
      }
      case 'historyShowFile':
        return vscode.window.showTextDocument(toGitUri(root, info.path, change.status === 'D' ? `${hash}^` : hash), { preview: false });
      case 'historyCompareWithLocal':
        return openChangeDiff({ ...change, oldPath: info.path !== file ? info.path : undefined, path: file, status: 'M' }, hash, 'WORKTREE');
      case 'historyAnnotate':
        return vscode.commands.executeCommand('ideagittool.annotateRevision', { root, hash, path: info.path });
      case 'historyDiff': {
        if (ordered.length >= 2) {
          const older = ordered[ordered.length - 1];
          return openChangeDiff({ root, path: info.path, oldPath: at(older).path !== info.path ? at(older).path : undefined, status: 'M' }, older, hash);
        }
        const parent = this.model.rows[this.model.indexOf(hash)]?.commit.parents[0];
        return openChangeDiff(change, parent ?? REV_EMPTY, hash);
      }
    }
  }

  private async showCommitDiff(repo: Repository, hashes: string[]) {
    const { changes, left, right } = await loadChanges(repo, hashes, h => this.model.rows[this.model.indexOf(this.model.key(h, repo.root))]?.commit.parents);
    await openMultiDiff(`${right.slice(0, 8)}`, changes, () => left, () => right);
  }

  private async compareCommits(repo: Repository, older: string, newer: string) {
    const out = await repo.execText(['diff', '--name-status', '-z', '-M', older, newer, '--'], { quiet: true });
    const changes = parseNameStatus(repo.root, out);
    await openMultiDiff(`${older.slice(0, 8)} ↔ ${newer.slice(0, 8)}`, changes, () => older, () => newer);
  }

  private async compareWithLocal(repo: Repository, hash: string) {
    const out = await repo.execText(['diff', '--name-status', '-z', '-M', hash, '--'], { quiet: true });
    const changes = parseNameStatus(repo.root, out);
    if (!changes.length) {
      void vscode.window.showInformationMessage(translate('No differences'));
      return;
    }
    await openMultiDiff(translate('{0} ↔ Local', hash.slice(0, 8)), changes, () => hash, () => 'WORKTREE');
  }

  private async changeAction(id: string, changes: Change[], left: string, right: string, hashes: string[]) {
    if (!changes.length) return;
    const repo = this.model.repositories.find(r => r.root === changes[0].root);
    if (!repo || changes.some(c => c.root !== repo.root)) throw new Error(translate('Select files from one repository'));
    const root = repo.root;
    const leftRev = left === EMPTY_TREE ? REV_EMPTY : left;
    switch (id) {
      case 'diff':
        if (changes.length === 1) {
          this.diffTab = await openChangeDiff(changes[0], leftRev, right);
          return;
        }
        return openMultiDiff(`${right.slice(0, 8)}`, changes, () => leftRev, () => right);
      case 'followDiff': {
        // Single click: the diff this log opened follows the selected file while it is still shown, like IntelliJ's
        // diff preview tab. Without one, a click only selects.
        const tab = changes.length === 1 && this.diffTab ? this.shownDiffTab(this.diffTab) : undefined;
        if (tab) this.diffTab = await openChangeDiff(changes[0], leftRev, right, { viewColumn: tab.group.viewColumn, preserveFocus: true });
        return;
      }
      case 'compareWithLocal':
        for (const c of changes) await openChangeDiff({ ...c, status: c.status === 'D' ? 'D' : 'M' }, right, 'WORKTREE', { preview: changes.length === 1 });
        return;
      case 'compareBeforeWithLocal':
        for (const c of changes) await openChangeDiff({ ...c, status: c.status === 'A' ? 'A' : 'M' }, leftRev, 'WORKTREE', { preview: changes.length === 1 });
        return;
      case 'editSource':
        for (const c of changes) if (c.status !== 'D') await vscode.window.showTextDocument(vscode.Uri.file(path.join(root, c.path)), { preview: false });
        return;
      case 'openRepositoryVersion':
        for (const c of changes) await vscode.window.showTextDocument(toGitUri(root, c.status === 'D' ? (c.oldPath ?? c.path) : c.path, c.status === 'D' ? leftRev : right), { preview: false });
        return;
      case 'revertSelected':
      case 'applySelected': {
        const paths = changes.flatMap(c => (c.oldPath ? [c.oldPath, c.path] : [c.path]));
        const diff = await repo.exec(['--literal-pathspecs', 'diff', '--binary', leftRev === REV_EMPTY ? EMPTY_TREE : left, right, '--', ...paths], { quiet: true });
        if (!diff.stdout.trim()) return;
        const args = ['apply', '--3way', '--whitespace=nowarn'];
        if (id === 'revertSelected') args.push('-R');
        const r = await repo.exec([...args, '-'], { input: diff.stdout, allowFailure: true });
        await repo.refresh();
        if (r.exitCode !== 0) {
          const res = await vscode.commands.executeCommand<{ remaining?: number } | undefined>('ideagittool.resolveConflicts', { root });
          const text =
            id === 'revertSelected'
              ? translate('Revert of selected changes finished with conflicts: {0}', r.stderr.trim())
              : translate('Cherry-pick of selected changes finished with conflicts: {0}', r.stderr.trim());
          if (res?.remaining !== 0) void vscode.window.showWarningMessage(text);
        } else if (id === 'applySelected') {
          await vscode.commands.executeCommand('ideagittool.assignPickedChanges', { root, paths });
          void vscode.window.showInformationMessage(translate('Selected changes applied'));
        } else void vscode.window.showInformationMessage(translate('Selected changes reverted'));
        return;
      }
      case 'dropSelected':
        return this.dropSelected(repo, hashes[0], changes);
      case 'extractSelected':
        return this.extractSelected(repo, hashes[0], changes);
      case 'createPatch':
        return vscode.commands.executeCommand('ideagittool.createPatch', { root, hashes, changes });
      case 'get': {
        const get = translate('Get');
        const question =
          changes.length === 1
            ? translate("Get '{0}' from revision {1}? Local changes will be overwritten.", changes[0].path, right.slice(0, 8))
            : translate('Get {0} files from revision {1}? Local changes will be overwritten.', changes.length, right.slice(0, 8));
        const answer = await vscode.window.showWarningMessage(question, { modal: true }, get);
        if (answer !== get) return;
        const existing = changes.filter(c => c.status !== 'D').map(c => c.path);
        const deleted = changes.filter(c => c.status === 'D').map(c => c.path);
        if (existing.length) await repo.exec(['--literal-pathspecs', 'checkout', right, '--', ...existing]);
        if (deleted.length) await repo.exec(['--literal-pathspecs', 'rm', '-f', '--ignore-unmatch', '--', ...deleted]);
        await repo.refresh();
        return;
      }
      case 'historyUpToHere':
        return vscode.commands.executeCommand('ideagittool.showFileHistory', { root, path: changes[0].path, revision: right });
      case 'copyPath':
        return vscode.env.clipboard.writeText(changes.map(c => c.path).join('\n'));
      case 'copyAbsolutePath':
        return vscode.env.clipboard.writeText(changes.map(c => path.join(c.root, c.path)).join('\n'));
    }
  }

  /** Drop Selected Changes (GitDropSelectedChangesAction). */
  private async dropSelected(repo: Repository, hash: string, changes: Change[]) {
    if (repo.info.operation !== 'none') {
      void vscode.window.showErrorMessage(translate('Could Not Drop Selected Changes: Another operation is in progress'));
      return;
    }
    await ensureUnprotected(repo, [hash]);
    await this.runEdit(
      repo,
      'drop selected changes',
      {
        progress: translate('Drop selected changes…'),
        success: translate('Selected changes dropped'),
        failure: translate('Could Not Drop Selected Changes'),
        cannotUndo: translate('Cannot undo drop selected changes: the repository has changed'),
        undoFailed: (msg: string) => translate('Undo drop selected changes failed: {0}', msg),
      },
      () => dropSelectedChanges(repo, hash, changes),
    );
  }

  /** Extract Selected Changes to Separate Commit… (GitExtractSelectedChangesAction). */
  private async extractSelected(repo: Repository, hash: string, changes: Change[]) {
    if (repo.info.operation !== 'none') {
      void vscode.window.showErrorMessage(translate('Could Not Extract Selected Changes: Another operation is in progress'));
      return;
    }
    const all = (await this.details([this.model.key(hash, repo.root)])).changes;
    if (changes.length >= all.length) {
      void vscode.window.showWarningMessage(translate('Unable to extract all changes from the commit'));
      return;
    }
    const d = (await loadDetails(repo, [hash]))[0];
    const message = await showDialog<{ message: string }>(
      'log.newCommitMessage',
      { label: translate('Changes extracted from commit {0} by {1}', hash.slice(0, 8), d?.authorName ?? ''), message: d?.body ?? '', okText: translate('OK') },
      { title: translate('New Commit Message'), validate: (v: { message: string }) => (v.message.trim() ? true : translate('Specify commit message')) },
    );
    if (!message) return;
    await ensureUnprotected(repo, [hash]);
    await this.runEdit(
      repo,
      'extract selected changes',
      {
        progress: translate('Extract selected changes…'),
        success: translate('Changes extracted'),
        failure: translate('Could Not Extract Selected Changes'),
        cannotUndo: translate('Cannot undo extract selected changes: the repository has changed'),
        undoFailed: (msg: string) => translate('Undo extract selected changes failed: {0}', msg),
      },
      () => extractSelectedChanges(repo, hash, changes, message.message),
    );
  }

  /** `operation` goes to the reflog (not translated); `text` holds the messages shown to the user. */
  private async runEdit(
    repo: Repository,
    operation: string,
    text: { progress: string; success: string; failure: string; cannotUndo: string; undoFailed: (msg: string) => string },
    fn: () => Promise<EditResult>,
  ) {
    let result: EditResult;
    try {
      result = await repo.batch(async () => vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: text.progress }, fn));
    } catch (e) {
      const msg = e instanceof InMemoryError || e instanceof Error ? e.message : String(e);
      void vscode.window.showErrorMessage(translate('{0}: {1}', text.failure, msg));
      return;
    }
    await this.refresh();
    void this.select(result.focus, repo.root);
    const undo = translate('Undo');
    const picked = await vscode.window.showInformationMessage(text.success, undo);
    if (picked !== undo) return;
    try {
      await repo.refresh();
      if (repo.info.headHash !== result.newHead) {
        void vscode.window.showErrorMessage(text.cannotUndo);
        return;
      }
      await repo.batch(() => undoEdit(repo, result, operation));
    } catch (e) {
      void vscode.window.showErrorMessage(text.undoFailed(e instanceof Error ? e.message : String(e)));
    }
  }

  /**
   * With `roots` (a branch merged by name across repositories) the action is a synchronous branch
   * operation: every repository is checked before the first one is touched, and a partial failure can be undone.
   */
  private async branchAction(id: string, name: string, type: string, root?: string, roots?: string[]) {
    if (id === 'filter') return; // handled in the webview
    // `root` is the first repository of a merged ref; without one the tab's repository stands in.
    const first = root ?? roots?.[0] ?? this.repo.root;
    const repo = this.model.repositories.find(r => r.root === first);
    if (!repo) return;
    // The ref is looked up in the repository it was clicked in; the other roots are validated by runRefAction.
    const prefix = type === 'local' ? 'refs/heads/' : type === 'remote' ? 'refs/remotes/' : 'refs/tags/';
    const ref = repo.refs.find(r => r.name === name && r.type === type) ?? { name, type, fullName: `${prefix}${name}`, hash: '' };
    return runRefAction(this.ctx, repo, ref as Ref, `ideagittool.${type === 'tag' ? 'tag' : 'branch'}.${id}`, roots?.length ? roots : undefined);
  }

  private async pickPaths(): Promise<string[] | undefined> {
    const uris = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: true, canSelectMany: true, defaultUri: vscode.Uri.file(this.repo.root), openLabel: translate('Select') });
    if (!uris) return undefined;
    // In a multi-root log paths are absolute; each repository gets the paths inside it.
    if (this.multi) return uris.map(u => u.fsPath);
    return uris.map(u => this.repo.relPath(u.fsPath)).filter(p => !p.startsWith('..'));
  }

  private async pickDate(which: 'since' | 'until'): Promise<number | undefined> {
    const v = await vscode.window.showInputBox({
      title: translate('Select Period'),
      prompt: which === 'since' ? translate('Show commits made since (YYYY-MM-DD or "2 weeks ago")') : translate('Show commits made until (YYYY-MM-DD)'),
      placeHolder: new Date().toISOString().slice(0, 10),
      validateInput: s => (parseDate(s) === undefined ? translate('Enter a date like 2026-06-01 or a relative period like "3 days ago"') : undefined),
    });
    return v === undefined ? undefined : parseDate(v);
  }

  private async pickBranches(): Promise<string[] | undefined> {
    const seen = new Set<string>();
    const items = this.allRefs()
      .filter(r => !seen.has(r.name) && seen.add(r.name))
      .map(r => ({ label: r.name, description: r.type === 'tag' ? translate('tag') : r.type === 'remote' ? translate('remote') : translate('local') }));
    const picked = await vscode.window.showQuickPick([{ label: 'HEAD', description: '' }, ...items], { canPickMany: true, title: translate('Filter by Branch'), placeHolder: translate('Select branches, tags or revisions') });
    return picked?.map(p => p.label);
  }

  dispose() {
    allTabs.delete(this);
    this.model.dispose();
    this.conn?.dispose();
    this.disposables.forEach(d => d.dispose());
    this.onTitleEmitter.dispose();
  }
}

/** Parses absolute (YYYY-MM-DD) and simple relative ("3 days ago") dates. */
export function parseDate(s: string): number | undefined {
  const t = s.trim();
  if (!t) return undefined;
  const rel = /^(\d+)\s*(minute|hour|day|week|month|year)s?\s*(ago)?$/i.exec(t);
  if (rel) {
    const unit: Record<string, number> = { minute: 60, hour: 3600, day: 86400, week: 604800, month: 2592000, year: 31536000 };
    return Math.floor(Date.now() / 1000) - +rel[1] * unit[rel[2].toLowerCase()];
  }
  const d = Date.parse(t);
  return isNaN(d) ? undefined : Math.floor(d / 1000);
}

/** Commit URL on the hosting service of the first remote (Git.Hosting.Open.In.Browser.Group). */
export function webCommitUrl(repo: Repository, hash: string): string | undefined {
  const remote = repo.remotes.find(r => r.name === 'origin') ?? repo.remotes[0];
  if (!remote) return undefined;
  const base = remoteWebUrl(remote.fetchUrl);
  if (!base) return undefined;
  if (base.includes('bitbucket.org')) return `${base}/commits/${hash}`;
  if (base.includes('gitlab')) return `${base}/-/commit/${hash}`;
  return `${base}/commit/${hash}`;
}

export function remoteWebUrl(url: string): string | undefined {
  let m = /^(?:ssh:\/\/)?git@([^:/]+)[:/](.+?)(?:\.git)?\/?$/.exec(url);
  if (m) return `https://${m[1]}/${m[2]}`;
  m = /^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(url);
  if (m) return `https://${m[1]}/${m[2]}`;
  return undefined;
}
