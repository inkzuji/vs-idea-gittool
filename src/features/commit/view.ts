import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { translate } from '../../shared/l10n';
import { Ctx } from '../../context';
import { Repository } from '../../git/repository';
import { openChangeDiff, REV_EMPTY, REV_INDEX, shortHash, toGitUri } from '../../host/gitContent';
import { showDialog } from '../../host/dialog';
import { ask, notifySuccess, notifyWarning, withProgress } from '../../host/ui';
import { CancelledError, Handler, showError, WebviewConnection } from '../../host/webviewHost';
import { changeKey, ChunkEditorState, ChunkPick, CommitChunk, CommitOptionsState, CommitRepoInfo, CommitViewState, isStaged, StagedInfo, StashInfo, ViewSettings } from '../../shared/commitProtocol';
import { Change } from '../../shared/types';
import { AiCommitAssistant, AiResult } from './ai';
import { changelistDisplayName, ChangeLists, DEFAULT_CHANGELIST_NAME } from './changelists';
import { applyChunk, ChunkSelection, chunks, partialContent, readVersions, saveIndex, staleChunks, Versions } from './chunks';
import { configureCommitChecks, runAfterCommitChecks, runCommitChecks } from './commitChecks';
import { ConflictContext, ConflictsController } from './conflicts';
import {
  acceptSide,
  addFiles,
  addToGitignore,
  amendSpecificCommit,
  commitChanges,
  commitIndex,
  createPatch,
  lastCommitMessage,
  PartialFile,
  resolveSelectedFiles,
  rollbackChanges,
  stashFiles,
  StashFile,
  verifyAmendTarget,
} from './gitOps';
import { createPatchDialog, rebasePatchPaths, reversePatch } from './patchDialog';
import { Shelf } from './shelf';

const SETTINGS_KEY = 'ideagittool.commitView.settings';
const OPTIONS_KEY = 'ideagittool.commit.options';
const HISTORY_KEY = 'ideagittool.commit.messageHistory';
const DRAFT_KEY = 'ideagittool.commit.draft';
/** Editable documents of staged file versions ("Compare HEAD, Staged and Local Versions"). */
export const INDEX_SCHEME = 'ideagittool-index';

function indexUri(root: string, relPath: string): vscode.Uri {
  return vscode.Uri.file(path.join(root, relPath)).with({ scheme: INDEX_SCHEME, query: JSON.stringify({ root, path: relPath }) });
}

function unsupportedFile() {
  return new Error(translate('Select a modified UTF-8 text file without filters to edit individual changes.'));
}

const DEFAULT_SETTINGS: ViewSettings = { stagingArea: false, groupByDirectory: false, groupByRepository: true, showIgnored: false, doubleClick: 'diff', showDiffPreview: false, showRecycledShelves: false };

/** The index side of a staged change: what "Staged" shows in staging area mode. */
function stagedInfo(c: Change): StagedInfo {
  return { root: c.root, path: c.path, oldPath: c.oldPath, status: (c.index === 'A' ? 'A' : c.index === 'D' ? 'D' : c.index === 'R' ? 'R' : c.index === 'C' ? 'C' : 'M') as StagedInfo['status'] };
}

/**
 * The Commit tool window (IntelliJ's commit workflow in the "Commit" tool window with Commit / Shelf / Stash tabs).
 */
export class CommitView implements vscode.WebviewViewProvider {
  private conn: WebviewConnection | undefined;
  private view: vscode.WebviewView | undefined;
  readonly changelists: ChangeLists;
  readonly shelf: Shelf;
  readonly conflicts: ConflictsController;
  readonly ai: AiCommitAssistant;
  private changeByKey = new Map<string, Change>();
  private lastState: CommitViewState | undefined;
  private pushTimer: NodeJS.Timeout | undefined;
  /** Requested from "Commit File…": select these files once the view is ready. */
  private pendingInclude: string[] | undefined;

  constructor(private readonly ctx: Ctx) {
    const ext = ctx.extension;
    this.changelists = new ChangeLists(ext.workspaceState);
    this.shelf = new Shelf(ext.storageUri ?? ext.globalStorageUri);
    this.conflicts = new ConflictsController(ctx);
    this.ai = new AiCommitAssistant(ctx, (n, d) => this.post(n, d), keys => this.changes(keys), changes => this.byRepo(changes));
    ctx.repos.onDidChangeRepository(() => this.schedulePush());
    ctx.repos.onDidChangeRepositories(() => this.schedulePush());
    this.changelists.onDidChange(() => this.schedulePush());
    this.shelf.onDidChange(() => this.schedulePush());
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('ideagittool')) this.schedulePush();
    });
    const indexChanges = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
    ctx.extension.subscriptions.push(
      indexChanges,
      // Staged versions as editable documents: Save writes the text into the index (see compareVersions).
      vscode.workspace.registerFileSystemProvider(
        INDEX_SCHEME,
        {
          onDidChangeFile: indexChanges.event,
          stat: async uri => ({ type: vscode.FileType.File, ctime: 0, mtime: 0, size: (await this.readIndexDocument(uri)).length }),
          readFile: async uri => new TextEncoder().encode(await this.readIndexDocument(uri)),
          writeFile: async (uri, content) => {
            await this.writeIndexDocument(uri, content);
            indexChanges.fire([{ type: vscode.FileChangeType.Changed, uri }]);
          },
          watch: () => ({ dispose: () => undefined }),
          readDirectory: async () => [],
          createDirectory(): void {
            throw vscode.FileSystemError.NoPermissions();
          },
          delete(): void {
            throw vscode.FileSystemError.NoPermissions();
          },
          rename(): void {
            throw vscode.FileSystemError.NoPermissions();
          },
        } satisfies vscode.FileSystemProvider,
        { isCaseSensitive: true },
      ),
    );
  }

  get settings(): ViewSettings {
    const { stagingArea: _, ...stored } = this.ctx.extension.workspaceState.get<Partial<ViewSettings>>(SETTINGS_KEY, {});
    // The staging area is a workspace setting (Settings → Version Control → Git), so every view agrees on it.
    return { ...DEFAULT_SETTINGS, ...stored, stagingArea: this.stagingArea };
  }

  private get stagingArea() {
    return vscode.workspace.getConfiguration('ideagittool.commit').get<boolean>('stagingArea', DEFAULT_SETTINGS.stagingArea);
  }

  get options(): CommitOptionsState {
    return { author: '', signOff: false, extraMoveCommit: false, ...this.ctx.extension.workspaceState.get<Partial<CommitOptionsState>>(OPTIONS_KEY, {}) };
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.updateBadge();
    this.conn?.dispose();
    this.conn = new WebviewConnection(view.webview, 'commit', () => ({ state: this.buildState(), draft: this.ctx.extension.workspaceState.get<string>(DRAFT_KEY, '') }), translate('Commit'));
    this.registerHandlers(this.conn);
    this.conn.handleAll(this.extraHandlers);
    view.onDidDispose(() => {
      this.conn?.dispose();
      this.conn = undefined;
      this.view = undefined;
    });
    view.onDidChangeVisibility(() => view.visible && this.schedulePush());
  }

  post(name: string, data?: unknown) {
    this.conn?.post(name, data);
  }

  /** RPC handlers added by other features (the Branches tab of the ops feature). */
  private readonly extraHandlers: Record<string, Handler> = {};

  addHandlers(handlers: Record<string, Handler>) {
    Object.assign(this.extraHandlers, handlers);
    this.conn?.handleAll(handlers);
  }

  /** Tab to select when the webview starts (reveal() before the page has loaded). */
  private pendingTab: string | undefined;

  async reveal(tab?: 'commit' | 'shelf' | 'stash' | 'branches') {
    this.pendingTab = tab;
    await vscode.commands.executeCommand('ideagittool.commit.focus');
    if (tab) this.conn?.post('selectTab', tab);
  }

  /** Command palette entry: reveal the Commit tab and generate a message for the included changes. */
  async aiGenerateCommand(): Promise<AiResult> {
    await this.reveal('commit');
    return this.ai.generate(this.changelists.getIncluded());
  }


  schedulePush() {
    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => {
      this.pushTimer = undefined;
      this.updateBadge();
      this.conn?.post('state', this.buildState());
      if (this.pendingInclude && this.conn) {
        this.changelists.setIncludedExactly(this.pendingInclude);
        this.pendingInclude = undefined;
      }
    }, 50);
  }

  /** The activity bar badge with the number of changed files, like VS Code's Source Control view. */
  private updateBadge() {
    if (!this.view) return;
    const count = this.ctx.repos.repositories.reduce((n, r) => n + r.status.changes.length + r.status.unversioned.length, 0);
    this.view.badge = count > 0 ? { value: count, tooltip: translate('{0} changes', count) } : undefined;
  }

  /** Includes exactly these files into the commit and focuses the message (Commit File…). */
  async commitFiles(keys: string[]) {
    this.changelists.setIncludedExactly(keys);
    await this.reveal('commit');
    this.conn?.post('focusMessage');
  }

  buildState(): CommitViewState {
    const repos = this.ctx.repos.repositories;
    const changes: Change[] = [];
    const unversioned: Change[] = [];
    const ignored: Change[] = [];
    const conflicts: Change[] = [];
    this.changeByKey.clear();
    for (const r of repos) {
      changes.push(...r.status.changes);
      unversioned.push(...r.status.unversioned);
      ignored.push(...r.status.ignored);
      conflicts.push(...r.status.conflicts);
    }
    for (const c of [...changes, ...unversioned, ...ignored]) this.changeByKey.set(changeKey(c), c);
    const nonConflict = changes.filter(c => c.status !== 'U');
    this.changelists.autoInclude = vscode.workspace.getConfiguration('ideagittool.commit').get<boolean>('includeActiveChangelist', false);
    // Changelists keep their files in staging mode too (IntelliJ keeps them when the mode is switched back).
    const changelists: CommitViewState['changelists'] = this.changelists.sync(nonConflict, unversioned);
    const chunkSelections = this.chunkSelections(nonConflict);
    const mixed: string[] = [];
    // A file whose changes are split between changelists gets one extra row per changelist, with its own inclusion key.
    for (const l of changelists) {
      for (const c of [...l.changes]) {
        const k = changeKey(c);
        const sel = chunkSelections[`${k}\u0000${l.id}`];
        if (!sel) continue;
        const inclusionKey = `${k}\u0000${l.id}`;
        mixed.push(inclusionKey);
        this.changeByKey.set(inclusionKey, c);
        l.changes.push({ ...c, inclusionKey });
      }
    }
    const stashes: StashInfo[] = repos.flatMap(r => r.stashes.map(s => ({ ...s, root: r.root, repoName: r.name })));
    const staging = this.stagingArea;
    this.lastState = {
      repos: repos.map(r => this.repoInfo(r)),
      changelists,
      unversioned,
      ignored: this.settings.showIgnored ? ignored : [],
      conflicts,
      mixed: mixed.length ? mixed : undefined,
      included: this.changelists.getIncluded(),
      chunkSelections,
      staged: staging ? nonConflict.filter(isStaged).map(stagedInfo) : [],
      settings: this.settings,
      options: this.options,
      shelves: this.shelf.list(),
      stashes,
      messageHistory: this.ctx.extension.workspaceState.get<string[]>(HISTORY_KEY, []),
      loading: false,
    };
    return this.lastState;
  }

  /** Chunk selections of files that are split between changelists (changelist mode only). */
  private chunkSelections(changes: Change[]): Record<string, { version: string; selected: number[][] }> {
    if (this.stagingArea) return {};
    const out: Record<string, { version: string; selected: number[][] }> = {};
    for (const c of changes) {
      if (c.status !== 'M') continue;
      for (const [listId, sel] of this.changelists.chunkSelections(changeKey(c))) out[`${changeKey(c)}\u0000${listId}`] = sel;
    }
    return out;
  }

  private repoInfo(r: Repository): CommitRepoInfo {
    let target: string | undefined;
    const read = (f: string) => {
      try {
        return fs.readFileSync(path.join(r.gitDir, f), 'utf8').trim();
      } catch {
        return undefined;
      }
    };
    if (r.info.operation === 'rebase') target = read('rebase-merge/onto') ?? read('rebase-apply/onto');
    else if (r.info.operation === 'merge') {
      const msg = read('MERGE_MSG');
      target = /Merge (?:remote-tracking )?branch '([^']+)'/.exec(msg ?? '')?.[1] ?? read('MERGE_HEAD');
    } else if (r.info.operation === 'cherry-pick') target = read('CHERRY_PICK_HEAD');
    else if (r.info.operation === 'revert') target = read('REVERT_HEAD');
    return {
      root: r.root,
      name: r.name,
      branch: r.info.branch,
      headHash: r.info.headHash,
      operation: r.info.operation,
      rebaseHeadName: r.info.rebaseHeadName,
      operationTarget: target ? shortHash(target) : undefined,
    };
  }

  /** Changes for keys, from the last state. */
  changes(keys: string[]): Change[] {
    return keys.map(k => this.changeByKey.get(k)).filter((c): c is Change => !!c);
  }

  private byRepo(changes: Change[]): [Repository, Change[]][] {
    const map = new Map<string, Change[]>();
    for (const c of changes) {
      const list = map.get(c.root) ?? [];
      list.push(c);
      map.set(c.root, list);
    }
    return [...map].map(([root, list]) => [this.ctx.repos.get(root)!, list] as [Repository, Change[]]).filter(([r]) => !!r);
  }

  private registerHandlers(conn: WebviewConnection) {
    conn.handleAll({
      ready: () => {
        const tab = this.pendingTab;
        this.pendingTab = undefined;
        return { state: this.buildState(), draft: this.ctx.extension.workspaceState.get<string>(DRAFT_KEY, ''), tab };
      },
      refresh: async () => {
        await this.ctx.repos.scan();
        await Promise.all(this.ctx.repos.repositories.map(r => r.refresh()));
      },
      setIncluded: (p: { keys: string[]; value: boolean }) => this.changelists.setIncluded(p.keys, p.value),
      setIncludedExactly: (p: { keys: string[] }) => this.changelists.setIncludedExactly(p.keys),
      saveDraft: (p: { message: string }) => this.ctx.extension.workspaceState.update(DRAFT_KEY, p.message),
      setSettings: async (p: Partial<ViewSettings>) => {
        const { stagingArea, ...rest } = p;
        await this.ctx.extension.workspaceState.update(SETTINGS_KEY, { ...this.settings, ...rest });
        if (p.showIgnored !== undefined) {
          await vscode.workspace.getConfiguration('ideagittool').update('showIgnoredFiles', p.showIgnored, vscode.ConfigurationTarget.Workspace);
        }
        if (stagingArea !== undefined) {
          await vscode.workspace.getConfiguration('ideagittool.commit').update('stagingArea', stagingArea, vscode.ConfigurationTarget.Workspace);
        }
        this.schedulePush();
      },
      setOptions: async (p: Partial<CommitOptionsState>) => {
        await this.ctx.extension.workspaceState.update(OPTIONS_KEY, { ...this.options, ...p });
        this.schedulePush();
      },
      defaultAuthor: async () => {
        const r = this.ctx.repos.repositories[0];
        if (!r) return '';
        const name = await r.getConfig('user.name');
        const email = await r.getConfig('user.email');
        return name ? `${name} <${email ?? ''}>` : '';
      },
      showDiff: (p: { keys: string[] }) => this.showDiff(p.keys),
      previewDiff: (p: { key: string }) => this.previewDiff(p.key),
      openSource: (p: { keys: string[] }) => this.openSource(p.keys),
      commit: (p: { message: string; amend: boolean; amendHash?: string; amendRoot?: string; staging?: boolean; push: boolean; keys: string[] }) => this.commit(p),
      amendMessage: async (p: { root?: string; hash?: string }) => {
        const repo = p.root ? this.ctx.repos.get(p.root) : this.ctx.repos.repositories[0];
        return repo ? lastCommitMessage(repo, p.hash ?? 'HEAD') : '';
      },
      // Commits to amend: of the repository the checked files belong to (the first one with a selection).
      amendCandidates: async (p?: { keys?: string[] }) => {
        const repo = this.repoOfKeys(p?.keys ?? this.changelists.getIncluded());
        if (!repo || repo.info.empty) return [];
        const out = await repo.execText(['log', '-10', '--format=%H%x00%s%x00%an%x00%at'], { quiet: true });
        return out
          .split('\n')
          .filter(Boolean)
          .map(l => {
            const [hash, subject, author, date] = l.split('\0');
            return { hash, subject, author, date: +date, root: repo.root };
          });
      },
      configureCommitChecks: () => configureCommitChecks(),

      // Chunks (IntelliJ "Select Changes to Commit" and the staging area)
      chunkDialog: (p: { key: string }) => this.chunkDialog(p.key),
      setChunkSelection: (p: { key: string; listId: string; selection: ChunkSelection | undefined }) => this.changelists.setChunkSelection(p.key, p.listId, p.selection),
      stageFiles: (p: { keys: string[] }) => this.stageFiles(p.keys),
      unstageFiles: (p: { keys: string[] }) => this.unstageFiles(p.keys),
      stageChunk: (p: { key: string; id: string }) => this.stageChunk(p.key, p.id),
      unstageChunk: (p: { key: string; id: string }) => this.unstageChunk(p.key, p.id),
      compareVersions: (p: { key: string }) => this.compareVersions(p.key),
      aiGenerate: (p: { keys: string[] }) => this.ai.generate(p.keys),
      rollback: (p: { keys: string[] }) => this.rollbackDialog(p.keys),
      deleteFiles: (p: { keys: string[] }) => this.deleteFiles(p.keys),
      addToVcs: async (p: { keys: string[] }) => {
        for (const [repo, list] of this.byRepo(this.changes(p.keys))) await repo.batch(() => addFiles(repo, list.map(c => c.path)));
      },
      ignore: (p: { keys: string[] }) => this.ignore(p.keys),
      moveToChangelist: (p: { keys: string[]; listId?: string }) => this.moveToChangelist(p.keys, p.listId),
      newChangelist: (p: { keys?: string[] }) => this.newChangelist(p.keys),
      editChangelist: (p: { id: string }) => this.editChangelist(p.id),
      removeChangelist: (p: { id: string }) => this.removeChangelist(p.id),
      setActiveChangelist: (p: { id: string }) => this.changelists.setActive(p.id),
      shelve: (p: { keys: string[] }) => this.shelveDialog(p.keys),
      shelveSilently: (p: { keys: string[] }) => this.shelveSilently(p.keys),
      createPatch: (p: { keys: string[] }) => this.createPatchFile(this.changes(p.keys)),
      copyPatch: (p: { keys: string[] }) => this.copyPatch(this.changes(p.keys)),
      copyPath: (p: { keys: string[]; kind: CopyPathKind }) => this.copyPath(p.keys, p.kind),
      removeFromVcs: (p: { keys: string[] }) => this.removeFromVcs(p.keys),
      revertResolved: (p: { keys?: string[] }) => this.revertResolved(p.keys),
      localHistory: (p: { key: string; action: 'show' | 'selection' | 'project' | 'label' | 'recent' }) => {
        const c = this.changeByKey.get(p.key);
        const uri = c ? vscode.Uri.file(path.join(c.root, c.path)) : undefined;
        const cmd = { show: 'showHistory', selection: 'showSelectionHistory', project: 'showProjectHistory', label: 'putLabel', recent: 'recentChanges' }[p.action];
        return vscode.commands.executeCommand(`ideagittool.localHistory.${cmd}`, uri);
      },
      showHistory: (p: { key: string }) => {
        const c = this.changeByKey.get(p.key);
        if (c) return vscode.commands.executeCommand('ideagittool.showFileHistory', { root: c.root, path: c.path });
      },
      annotate: (p: { key: string }) => {
        const c = this.changeByKey.get(p.key);
        if (c) return vscode.commands.executeCommand('ideagittool.annotate', vscode.Uri.file(path.join(c.root, c.path)));
      },
      resolveConflicts: (p: { root?: string }) => this.conflicts.show(p.root),
      acceptYours: (p: { keys: string[] }) => this.accept(p.keys, true),
      acceptTheirs: (p: { keys: string[] }) => this.accept(p.keys, false),
      mergeConflict: (p: { key: string }) => {
        const c = this.lastState?.conflicts.find(x => changeKey(x) === p.key);
        if (c) return this.conflicts.openMergeEditor(c);
      },
      operation: (p: { action: 'continue' | 'abort' | 'skip'; root: string }) =>
        vscode.commands.executeCommand(p.action === 'continue' ? 'ideagittool.continueOperation' : p.action === 'abort' ? 'ideagittool.abortOperation' : 'ideagittool.skipCommit', { root: p.root }),
      gitCommand: (p: { command: string; args?: { $uri?: string } }) =>
        vscode.commands.executeCommand(p.command, p.args?.$uri ? vscode.Uri.file(p.args.$uri) : p.args),
      activeFileKey: () => {
        const uri = vscode.window.activeTextEditor?.document.uri;
        if (!uri || uri.scheme !== 'file') return undefined;
        const repo = this.ctx.repos.getForFile(uri.fsPath);
        return repo ? changeKey({ root: repo.root, path: repo.relPath(uri.fsPath) }) : undefined;
      },

      // Shelf
      unshelve: (p: { id: string; paths?: string[] }) => this.unshelveDialog(p.id, p.paths),
      unshelveSilently: (p: { ids: string[]; paths?: string[] }) => this.unshelveSilently(p.ids, p.paths),
      shelfDiff: (p: { id: string; path: string }) => this.shelfDiff(p.id, p.path, false),
      shelfCompareWithLocal: (p: { id: string; path: string }) => this.shelfDiff(p.id, p.path, true),
      renameShelf: async (p: { id: string }) => {
        const s = this.shelf.get(p.id);
        if (!s) return;
        const name = await vscode.window.showInputBox({ title: translate('Rename Shelved Changelist'), prompt: translate('New name:'), value: s.name, ignoreFocusOut: true });
        if (name?.trim()) this.shelf.rename(p.id, name.trim());
      },
      deleteShelves: (p: { ids: string[] }) => this.deleteShelves(p.ids),
      deleteShelfFiles: (p: { id: string; paths: string[] }) => this.shelf.deleteFiles(p.id, p.paths),
      restoreShelves: (p: { ids: string[] }) => this.shelf.restore(p.ids),
      cleanShelves: async () => {
        const a = await ask(
          translate('Delete all already unshelved changelists?'),
          translate('Applied shelved changes in "Recently Deleted" are removed permanently.'),
          translate('Delete'),
        );
        if (a) this.shelf.cleanDeleted();
      },
      shelfCreatePatch: (p: { id: string; paths?: string[] }) => this.shelfCreatePatch(p.id, p.paths),
      shelfCopyPatch: async (p: { id: string; paths?: string[] }) => {
        await vscode.env.clipboard.writeText(this.shelf.patchFor(p.id, p.paths));
        void notifySuccess(translate('Patch copied to clipboard'));
      },
      importPatches: () => this.importPatches(),

      // Stash
      stashFiles: async (p: { root: string; hash: string }) => {
        const repo = this.ctx.repos.get(p.root);
        return repo ? stashFiles(repo, p.hash) : [];
      },
      stashDiff: (p: { file: StashFile; withLocal?: 'after' | 'before' }) => this.stashDiff(p.file, p.withLocal),
      stashApply: (p: { root: string; ref: string; pop: boolean; index?: boolean }) => this.stashApply(p.root, p.ref, p.pop, !!p.index),
      stashDrop: (p: { root: string; ref: string; message: string }) => this.stashDrop(p.root, p.ref, p.message),
      stashClear: (p: { root: string }) => this.stashClear(p.root),
      unstashAs: (p: { root: string; ref: string }) => vscode.commands.executeCommand('ideagittool.unstash', { root: p.root, ref: p.ref }),
      stashChanges: (p?: { root?: string }) => vscode.commands.executeCommand('ideagittool.stash', { root: p?.root }),
    });
  }

  async showDiff(keys: string[]) {
    const changes = this.changes(keys);
    if (!changes.length) return;
    if (changes.length > 1) {
      await vscode.commands.executeCommand(
        'vscode.changes',
        translate('Local Changes'),
        changes.map(c => {
          const left = c.status === 'A' || c.status === '?' ? undefined : toGitUri(c.root, c.oldPath ?? c.path, c.status === 'U' ? ':2' : 'HEAD');
          const right = c.status === 'D' ? undefined : vscode.Uri.file(path.join(c.root, c.path));
          return [vscode.Uri.file(path.join(c.root, c.path)), left, right];
        }),
      );
      return;
    }
    const c = changes[0];
    const repo = this.ctx.repos.get(c.root);
    const left = repo?.info.empty ? REV_EMPTY : 'HEAD';
    await openChangeDiff(c, left, 'WORKTREE');
  }

  /** Show Diff Preview: shows the selected file in the preview editor and keeps the keyboard focus in the changes tree. */
  async previewDiff(key: string) {
    const c = this.changes([key])[0];
    if (!c || c.status === '!') return;
    const left = this.ctx.repos.get(c.root)?.info.empty ? REV_EMPTY : 'HEAD';
    await openChangeDiff(c, left, 'WORKTREE', { preview: true, preserveFocus: true });
  }

  async openSource(keys: string[]) {
    for (const c of this.changes(keys)) {
      if (c.status === 'D') continue;
      await vscode.window.showTextDocument(vscode.Uri.file(path.join(c.root, c.path)), { preview: keys.length === 1 });
    }
  }

  async commit(p: { message: string; amend: boolean; amendHash?: string; amendRoot?: string; staging?: boolean; push: boolean; keys: string[] }): Promise<{ ok: boolean; error?: string }> {
    const message = p.message.replace(/\s+$/, '');
    const staging = !!p.staging && this.stagingArea;
    // Rows of split files (`file key \0 list id`) commit the chunk selection of that changelist. A checked
    // file row next to its split rows means the whole file.
    const keys: string[] = [];
    const picks: ChunkPick[] = [];
    for (const k of p.keys) {
      const sel = this.lastState?.chunkSelections?.[k];
      const fileKey = k.slice(0, k.lastIndexOf('\0'));
      if (sel && fileKey !== k && this.changeByKey.has(fileKey)) {
        if (!p.keys.includes(fileKey)) {
          keys.push(fileKey);
          // Several changelists of one file in one commit: the union of their chunks (a chunk is in one list only).
          const existing = picks.find(x => x.key === fileKey);
          if (existing) existing.selected = existing.selected.map((rows, i) => (rows.length ? rows : sel.selected[i] ?? []));
          else picks.push({ key: fileKey, version: sel.version, selected: sel.selected });
        }
      } else keys.push(k);
    }
    const included = this.changes([...new Set(keys)]);
    if (!message.trim() && !included.length && !p.amend) return { ok: false, error: translate('Select files to commit and specify commit message') };
    if (!included.length && !p.amend) return { ok: false, error: translate('Select files to commit') };
    if (!message.trim()) return { ok: false, error: translate('Specify commit message') };
    const conflicted = included.filter(c => c.status === 'U');
    if (conflicted.length) {
      const resolve = translate('Resolve…');
      const a = await ask(
        translate('Commit with unresolved conflicts?'),
        translate('{0} file(s) have unresolved merge conflicts.', conflicted.length),
        resolve,
        translate('Commit Anyway'),
      );
      if (a === resolve) {
        await this.conflicts.show();
        return { ok: false };
      }
      if (!a) return { ok: false };
    }
    const o = this.options;
    const cfg = vscode.workspace.getConfiguration('ideagittool.commit');
    const opts = {
      amend: p.amend,
      author: o.author || undefined,
      signOff: o.signOff,
      extraMoveCommit: o.extraMoveCommit,
      gpgSign: cfg.get<boolean>('gpgSign', false),
      runHooks: !cfg.get<boolean>('skipHooks', false),
    };
    const partial = picks.length > 0 || staging;
    // Every check and every validation below happens before the first write to any repository.
    if (!(await runCommitChecks(included, p.push, partial))) return { ok: false };
    // F6: an older commit is amended in the repository the selection belongs to, never in all of them.
    const amendRepo = p.amend && p.amendHash ? (p.amendRoot ? this.ctx.repos.get(p.amendRoot) : this.ctx.repos.get(included[0]?.root)) : undefined;
    const groups = this.byRepo(p.amend && amendRepo ? included.filter(c => c.root === amendRepo.root) : included);
    if (!groups.length && p.amend) {
      const repo = amendRepo ?? this.ctx.repos.repositories[0];
      if (repo) groups.push([repo, []]);
    }
    const older = p.amend && p.amendHash ? p.amendHash : undefined;
    // Validate every target before writing anything: a bad target must not leave a fixup commit behind.
    for (const [repo] of groups) if (older && repo.info.headHash !== older) await verifyAmendTarget(repo, older);
    const committed: Repository[] = [];
    // Chunk selections of every touched file before the commit: the other changelists' selections are re-based
    // on the new HEAD afterwards (chunk ids are local coordinates and survive the commit of other chunks).
    const splitBefore = new Map<string, { version: string; blocks: CommitChunk[] }>();
    try {
      await withProgress(
        translate('Committing…'),
        async () => {
          for (const [repo, list] of groups) {
            await repo.batch(async () => {
              if (older && repo.info.headHash !== older) await amendSpecificCommit(repo, older, list, message, opts, await this.partialFiles(repo, list, picks));
              else if (staging) await commitIndex(repo, list, message, opts);
              else {
                for (const c of list) {
                  if (this.changelists.chunkSelections(changeKey(c)).size) {
                    const v = await readVersions(repo, c);
                    splitBefore.set(changeKey(c), { version: v.version, blocks: chunks(v.head, v.local) });
                  }
                }
                await commitChanges(repo, list, message, opts, await this.partialFiles(repo, list, picks));
              }
            });
            committed.push(repo);
          }
        },
        { location: 'window' },
      );
    } catch (e) {
      showError(e, translate('Commit failed'));
      return { ok: false };
    }
    await this.rebaseChunkSelections(committed, splitBefore);
    await this.rememberMessage(message);
    await this.ctx.extension.workspaceState.update(DRAFT_KEY, '');
    const n = included.length;
    const subject = message.split('\n')[0];
    void notifySuccess(n === 0 ? translate('No files committed') : n === 1 ? translate('1 file committed') : translate('{0} files committed', n), subject);
    // After-commit checks (IDEA "Run advanced checks after a commit is done"): the same selection, after every repository succeeded.
    await runAfterCommitChecks(included);
    if (p.push) {
      // "Commit and Push" honours `push.showDialogForCommitAndPush`: the dialog can be skipped for a branch
      // that is pushed to its own upstream. The command checks that itself before it pushes anything.
      for (const repo of committed) await vscode.commands.executeCommand('ideagittool.push', { root: repo.root, commitAndPush: true });
    }
    return { ok: true };
  }

  /**
   * After a commit, the chunk selections of the other changelists of a split file are re-based on the new
   * HEAD: chunk ids are local coordinates, so a surviving chunk keeps its selected rows. Chunks that were
   * committed (or merged into a neighbour) lose their selection; a file without changes left loses all.
   */
  private async rebaseChunkSelections(repos: Repository[], before: Map<string, { version: string; blocks: CommitChunk[] }>) {
    for (const [key, old] of before) {
      const assignments = this.changelists.chunkSelections(key);
      if (!assignments.size) continue;
      const root = key.slice(0, key.indexOf('\0'));
      const repo = repos.find(r => r.root === root);
      const c = this.changeByKey.get(key);
      let next: { version: string; blocks: CommitChunk[] } | undefined;
      try {
        if (repo && c) {
          await repo.refresh();
          const fresh = repo.status.changes.find(x => changeKey(x) === key) ?? c;
          const v = await readVersions(repo, fresh);
          next = { version: v.version, blocks: chunks(v.head, v.local) };
        }
      } catch {
        // Not a text file with modifications any more (or gone): every selection is dropped below.
      }
      const index = new Map(next?.blocks.map((b, i) => [b.id, i] as [string, number]));
      for (const [listId, sel] of assignments) {
        if (sel.version !== old.version) continue;
        const selected = next?.blocks.map(() => [] as number[]) ?? [];
        if (selected.length) {
          old.blocks.forEach((b, i) => {
            const j = index.get(b.id);
            if (j !== undefined && sel.selected[i]?.length) selected[j] = [...sel.selected[i]];
          });
        }
        this.changelists.setChunkSelection(key, listId, selected.some(r => r.length) ? { version: next!.version, selected } : undefined);
      }
    }
  }

  /** Chunk selections of one repository as content for the temporary-index commit. Validates that nothing changed since the editor opened. */
  private async partialFiles(repo: Repository, list: Change[], picks: ChunkPick[]): Promise<PartialFile[]> {
    const out: PartialFile[] = [];
    for (const pick of picks) {
      const c = list.find(x => changeKey(x) === pick.key && x.root === repo.root);
      if (!c) throw staleChunks();
      const v = await readVersions(repo, c);
      const { commit, index } = partialContent(v, pick);
      out.push({ change: c, mode: v.mode, content: commit, index });
    }
    return out;
  }

  /** The repository of the first selected file (checked or, failing that, included). */
  private repoOfKeys(keys: string[]): Repository | undefined {
    const first = this.changes(keys)[0] ?? this.changes(this.changelists.getIncluded())[0];
    return first ? this.ctx.repos.get(first.root) : this.ctx.repos.repositories[0];
  }

  // ---- Chunks: per-chunk / per-line commit, chunks in several changelists, staging area ----

  /**
   * "Select Changes to Commit…" of one modified file. The dialog returns the selected rows per change and
   * the changelist of each change; they are stored with the file (workspace state). The Commit button then
   * commits exactly those changes, the rest stays in the working tree.
   */
  async chunkDialog(key: string) {
    const state = await this.chunkEditor(key);
    const res = await showDialog<{ picks: { rows: number[]; list?: string }[] }>('commit.chunks', { state }, {
      title: state.staging ? translate('Staged and Local Changes') : translate('Select Changes to Commit'),
      handlers: {
        stage: async (p: { id: string }) => {
          await this.stageChunk(key, p.id);
          return this.chunkEditor(key);
        },
        unstage: async (p: { id: string }) => {
          await this.unstageChunk(key, p.id);
          return this.chunkEditor(key);
        },
      },
      validate: v => {
        if (state.staging) return true;
        return Array.isArray(v?.picks) && v.picks.some((p: { rows: number[] }) => p.rows?.length) ? true : translate('Select changes to commit');
      },
    });
    if (!res || state.staging) return;
    // Every changelist gets the full row selection (chunks it does not own stay empty), so a chunk is in one list only.
    const byList = new Map<string, number[][]>();
    res.picks.forEach((p, i) => {
      if (!p.rows?.length || !p.list) return;
      const sel = byList.get(p.list) ?? state.chunks.map(() => []);
      sel[i] = [...p.rows].sort((a, b) => a - b);
      byList.set(p.list, sel);
    });
    for (const l of state.lists) {
      const sel = byList.get(l.id);
      this.changelists.setChunkSelection(key, l.id, sel ? { version: state.version, selected: sel } : undefined);
    }
    // The file is checked (its selected chunks go into the next commit of each list).
    this.changelists.setIncluded([key], true);
  }

  private async versions(key: string): Promise<{ c: Change; v: Versions }> {
    const c = this.changeByKey.get(key);
    const repo = c ? this.ctx.repos.get(c.root) : undefined;
    if (!c || !repo) throw unsupportedFile();
    return { c, v: await readVersions(repo, c) };
  }

  /** State of the chunk editor dialog: HEAD ↔ local chunks with their changelist, or index ↔ local in staging mode. */
  async chunkEditor(key: string): Promise<ChunkEditorState> {
    const { v } = await this.versions(key);
    const staging = this.stagingArea;
    const lists = this.changelists.all().map(l => ({ id: l.id, name: changelistDisplayName(l.name, l.id) }));
    const blocks = chunks(v.head, v.local);
    const assignments = this.changelists.chunkSelections(key);
    const owners: (string | undefined)[] = blocks.map(() => undefined);
    const selected: number[][] = blocks.map(() => []);
    // Every chunk belongs to at most one changelist; the first assignment that selects rows of it wins.
    for (const [listId, sel] of assignments) {
      if (sel.version !== v.version || sel.selected.length !== blocks.length) continue;
      blocks.forEach((_, i) => {
        if (owners[i] === undefined && sel.selected[i]?.length) {
          owners[i] = listId;
          selected[i] = [...sel.selected[i]];
        }
      });
    }
    return {
      path: v.path,
      head: v.head,
      index: v.index,
      local: v.local,
      version: v.version,
      staging,
      chunks: staging ? chunks(v.index, v.local) : blocks,
      staged: staging ? chunks(v.head, v.index) : [],
      lists,
      activeList: this.changelists.active.id,
      owners: staging ? [] : owners,
      selected: staging ? [] : selected,
    };
  }

  /** Staging area: Stage (work tree → index) of whole files. */
  async stageFiles(keys: string[]) {
    const staged: Change[] = [];
    for (const [repo, list] of this.byRepo(this.changes(keys))) {
      await repo.batch(async () => {
        // Untracked files are added; modified ones staged at their work tree state.
        await repo.exec(['--literal-pathspecs', 'add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { env: { GIT_LITERAL_PATHSPECS: '1' }, input: list.map(c => c.path).join('\0') + '\0' });
        staged.push(...list);
      });
    }
    return staged;
  }

  /** Staging area: Unstage (index → HEAD) of whole files. The work tree is untouched. */
  async unstageFiles(keys: string[]) {
    const changes = this.changes(keys).filter(c => c.status !== '?' && c.status !== '!');
    for (const [repo, list] of this.byRepo(changes)) {
      const head = repo.info.empty;
      await repo.batch(async () => {
        const paths = list.flatMap(c => (c.oldPath ? [c.oldPath, c.path] : [c.path]));
        if (head) await repo.exec(['--literal-pathspecs', 'rm', '--cached', '-q', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: paths.join('\0') + '\0' });
        else await repo.exec(['--literal-pathspecs', 'reset', '-q', 'HEAD', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: paths.join('\0') + '\0' });
      });
    }
  }

  /** Staging area: Stage one chunk (work tree → index) or Unstage one (index → HEAD). Writes the index only. */
  async stageChunk(key: string, id: string, stage = true) {
    const { c, v } = await this.versions(key);
    const repo = this.ctx.repos.get(c.root)!;
    const text = applyChunk(v, stage, id);
    await repo.batch(() => saveIndex(repo, c, v.version, text));
  }

  async unstageChunk(key: string, id: string) {
    await this.stageChunk(key, id, false);
  }

  /**
   * "Compare HEAD, Staged and Local Versions": HEAD ↔ staged (editable, saved into the index) next to
   * staged ↔ local. VS Code has no three-way diff editor, so the two comparisons open side by side.
   */
  async compareVersions(key: string) {
    const { c, v } = await this.versions(key);
    const repo = this.ctx.repos.get(c.root)!;
    const name = path.posix.basename(c.path);
    const head = toGitUri(c.root, c.path, 'HEAD');
    const staged = indexUri(c.root, c.path);
    const local = vscode.Uri.file(path.join(c.root, c.path));
    this.indexVersions.set(staged.toString(), { repo, c, version: v.version });
    await vscode.commands.executeCommand('vscode.diff', head, staged, translate('{0} (HEAD ↔ Staged)', name), { viewColumn: vscode.ViewColumn.Two });
    await vscode.commands.executeCommand('vscode.diff', staged, local, translate('{0} (Staged ↔ Local)', name), { viewColumn: vscode.ViewColumn.Three });
  }

  /** Editable index documents opened by compareVersions, by URI: saving writes the text back into the index. */
  private readonly indexVersions = new Map<string, { repo: Repository; c: Change; version: string }>();

  /** Text of the staged version for the index document provider. */
  async readIndexDocument(uri: vscode.Uri): Promise<string> {
    const q = JSON.parse(uri.query) as { root: string; path: string };
    const repo = this.ctx.repos.get(q.root) ?? (await this.ctx.repos.open(q.root));
    return repo ? (await repo.show(REV_INDEX, q.path)).toString('utf8') : '';
  }

  /** Save of an index document: the staged version becomes the edited text (the work tree is untouched). */
  async writeIndexDocument(uri: vscode.Uri, content: Uint8Array) {
    const entry = this.indexVersions.get(uri.toString());
    if (!entry) throw new Error(translate('The staged version changed. Reopen the comparison and try again.'));
    const { repo, c, version } = entry;
    await repo.batch(() => saveIndex(repo, c, version, Buffer.from(content).toString('utf8')));
  }

  private async rememberMessage(message: string) {
    const list = this.ctx.extension.workspaceState.get<string[]>(HISTORY_KEY, []).filter(m => m !== message);
    list.unshift(message);
    await this.ctx.extension.workspaceState.update(HISTORY_KEY, list.slice(0, 25));
  }

  async rollbackDialog(keys: string[], all = false) {
    const st = this.lastState ?? this.buildState();
    const files = [...st.changelists.flatMap(l => l.changes), ...st.conflicts];
    const selected = all || !keys.length ? files.map(changeKey) : keys.filter(k => files.some(f => changeKey(f) === k));
    if (!files.length) {
      void vscode.window.showInformationMessage(translate('No changes to roll back'));
      return;
    }
    const res = await showDialog<{ keys: string[]; deleteAdded: boolean }>(
      'commit.rollback',
      { files, selected, groupByDirectory: this.settings.groupByDirectory },
      { title: translate('Rollback Changes') },
    );
    if (!res || !res.keys.length) return;
    for (const [repo, list] of this.byRepo(this.changes(res.keys))) {
      await repo.batch(() => rollbackChanges(repo, list, res.deleteAdded));
    }
  }

  async deleteFiles(keys: string[]) {
    const changes: Change[] = [];
    for (const [repo, list] of this.byRepo(this.changes(keys).filter(c => c.status !== 'D'))) {
      changes.push(...await resolveSelectedFiles(repo, list));
    }
    if (!changes.length) return;
    const a = await ask(
      changes.length === 1 ? translate('Delete "{0}"?', path.basename(changes[0].path)) : translate('Delete {0} files?', changes.length),
      undefined,
      translate('Delete'),
    );
    if (!a) return;
    for (const c of changes) await vscode.workspace.fs.delete(vscode.Uri.file(path.join(c.root, c.path)), { useTrash: true, recursive: false });
  }

  async ignore(keys: string[]) {
    for (const [repo, list] of this.byRepo(this.changes(keys))) addToGitignore(repo, list.map(c => c.path));
  }

  async moveToChangelist(keys: string[], listId?: string) {
    if (!listId) {
      const items: (vscode.QuickPickItem & { id?: string })[] = this.changelists.all().map(l => ({
        label: changelistDisplayName(l.name, l.id),
        description: l.id === this.changelists.active.id ? translate('active') : undefined,
        id: l.id,
      }));
      items.push({ label: `$(add) ${translate('New Changelist…')}` });
      const pick = await vscode.window.showQuickPick(items, { title: translate('Move to Another Changelist'), placeHolder: translate('Choose changelist') });
      if (!pick) return;
      listId = pick.id ?? (await this.newChangelist());
      if (!listId) return;
    }
    this.changelists.move(keys, listId);
  }

  async newChangelist(keys?: string[]): Promise<string | undefined> {
    const res = await showDialog<{ name: string; comment: string; makeActive: boolean }>(
      'commit.changelist',
      { mode: 'new', name: '', comment: '', makeActive: false, existing: this.changelists.all().flatMap(l => [l.name, changelistDisplayName(l.name, l.id)]) },
      { title: translate('New Changelist') },
    );
    if (!res) return undefined;
    const id = this.changelists.add(res.name, res.comment, res.makeActive);
    if (keys?.length) this.changelists.move(keys, id);
    return id;
  }

  async editChangelist(id: string) {
    const l = this.changelists.all().find(x => x.id === id);
    if (!l) return;
    const shown = changelistDisplayName(l.name, l.id);
    const res = await showDialog<{ name: string; comment: string; makeActive: boolean }>(
      'commit.changelist',
      {
        mode: 'edit',
        name: shown,
        comment: l.comment ?? '',
        makeActive: this.changelists.active.id === id,
        existing: this.changelists.all().filter(x => x.id !== id).flatMap(x => [x.name, changelistDisplayName(x.name, x.id)]),
      },
      { title: translate('Edit Changelist') },
    );
    if (!res) return;
    // The default name stays stored in English when it was not changed.
    this.changelists.edit(id, res.name === shown ? l.name : res.name, res.comment);
    if (res.makeActive) this.changelists.setActive(id);
  }

  async removeChangelist(id: string) {
    const l = this.changelists.all().find(x => x.id === id);
    if (!l || this.changelists.all().length <= 1) return;
    const hasFiles = this.lastState?.changelists.find(x => x.id === id)?.changes.length;
    if (hasFiles) {
      const a = await ask(
        translate('Delete changelist "{0}"?', changelistDisplayName(l.name, l.id)),
        translate('Its changes will be moved to the active changelist.'),
        translate('Delete'),
      );
      if (!a) return;
    }
    this.changelists.remove(id);
  }

  async shelveDialog(keys: string[]) {
    const st = this.lastState ?? this.buildState();
    const files = [...st.changelists.flatMap(l => l.changes), ...st.unversioned];
    if (!files.length) {
      void vscode.window.showInformationMessage(translate('No changes to shelve'));
      return;
    }
    const selected = keys.length ? keys : st.included;
    const active = st.changelists.find(l => l.isDefault);
    const res = await showDialog<{ keys: string[]; name: string; keep?: boolean }>(
      'commit.shelve',
      { files, selected, name: active && active.name !== changelistDisplayName(DEFAULT_CHANGELIST_NAME) ? active.name : '', groupByDirectory: this.settings.groupByDirectory },
      { title: translate('Shelve Changes'), validate: v => (v.keys.length ? undefined : translate('Select files to shelve')) },
    );
    if (!res) return;
    // "Save to Shelf" (IntelliJ): the patch is stored, the local changes stay in the work tree.
    await this.doShelve(this.changes(res.keys), res.name, !res.keep);
  }

  async shelveSilently(keys: string[]) {
    const st = this.lastState ?? this.buildState();
    let changes = this.changes(keys);
    if (!changes.length) changes = this.changes(st.included);
    if (!changes.length) return;
    const list = st.changelists.find(l => l.changes.some(c => changes.includes(c)));
    // The stored name: the shelf keeps it, and unshelving finds the changelist by it.
    await this.doShelve(changes, this.changelists.all().find(l => l.id === list?.id)?.name ?? DEFAULT_CHANGELIST_NAME);
  }

  private async doShelve(changes: Change[], name: string, rollback = true) {
    await withProgress(
      translate('Shelving changes…'),
      async () => {
        for (const [repo, list] of this.byRepo(changes)) await this.shelf.shelve(repo, list, name || translate('Shelved changes'), rollback);
      },
      { location: 'window' },
    );
    void notifySuccess(rollback ? translate('Changes shelved successfully') : translate('Changes saved to shelf'), undefined, { label: translate('Show Shelf'), run: () => this.reveal('shelf') });
  }

  async unshelveDialog(id: string, paths?: string[]) {
    const s = this.shelf.list().find(x => x.id === id);
    if (!s) return;
    const res = await showDialog<{ paths: string[]; changelist: string; removeApplied: boolean }>(
      'commit.unshelve',
      { shelf: s, selected: paths ?? s.files.map(f => f.path), changelists: this.changelists.all().map(l => changelistDisplayName(l.name, l.id)), changelist: changelistDisplayName(s.name) },
      { title: translate('Unshelve Changes') },
    );
    if (!res || !res.paths.length) return;
    await this.doUnshelve(id, res.paths, res.removeApplied, res.changelist);
  }

  async unshelveSilently(ids: string[], paths?: string[]) {
    for (const id of ids) await this.doUnshelve(id, paths, true, undefined);
  }

  private async doUnshelve(id: string, paths: string[] | undefined, removeApplied: boolean, changelist: string | undefined) {
    const s = this.shelf.get(id);
    if (!s) return;
    const repo = this.ctx.repos.get(s.root) ?? (await this.ctx.repos.open(s.root));
    if (!repo) throw new Error(translate('Repository {0} is not available', s.root));
    const files = s.files.filter(f => !paths || paths.includes(f.path));
    const { conflicts } = await withProgress(translate('Unshelving changes…'), () => this.shelf.unshelve(repo, id, paths, removeApplied), { location: 'window' });
    // By stored or displayed name (the dialog shows the default changelist translated).
    const target = changelist ? this.changelists.findByName(changelist) : undefined;
    if (changelist && target?.id !== this.changelists.active.id) {
      const listId = target?.id ?? this.changelists.add(changelist);
      this.changelists.move(
        files.map(f => changeKey({ root: s.root, path: f.path })),
        listId,
      );
    }
    if (conflicts) {
      // The shelf entry stays active (conflicted) until every conflict is resolved; then it is archived as requested.
      void this.resolveRestoreConflicts(repo.root, {
        description: translate('Conflicts during unshelving {0}', s.name),
        left: [{ text: translate('Local changes') }],
        right: [{ text: translate('Changes from shelf') }],
        reverse: false,
      }, translate('Conflicts were not resolved during unshelve'), translate('Unshelve is not complete, you have unresolved merges in your working tree.'), async () => {
        await repo.refresh();
        const remaining = repo.status.conflicts.map(c => c.path);
        if (remaining.length) return;
        await this.shelf.markResolved(id, paths, removeApplied);
      });
    }
  }

  async deleteShelves(ids: string[]) {
    const items = ids.map(id => this.shelf.get(id)).filter(Boolean);
    if (!items.length) return;
    const permanent = items.every(s => s!.deleted);
    if (permanent) {
      const a = await ask(
        items.length === 1 ? translate("Delete the '{0}' changelist permanently?", items[0]!.name) : translate('Delete {0} changelists permanently?', items.length),
        undefined,
        translate('Delete'),
      );
      if (!a) return;
    }
    this.shelf.delete(ids);
    if (!permanent) {
      const text =
        items.length === 1
          ? translate("the '{0}' changelist deleted from shelf successfully", items[0]!.name)
          : translate('{0} changelists deleted from shelf successfully', items.length);
      void notifySuccess(text, undefined, {
        label: translate('Undo Shelf Deletion'),
        run: () => this.shelf.restore(ids),
      });
    }
  }

  async shelfDiff(id: string, file: string, withLocal: boolean) {
    const s = this.shelf.get(id);
    const f = s?.files.find(x => x.path === file);
    if (!s || !f) return;
    const repo = this.ctx.repos.get(s.root);
    const exists = async (blob?: string) => !blob || !repo || (await repo.exec(['cat-file', '-e', blob], { allowFailure: true, quiet: true })).exitCode === 0;
    const name = path.posix.basename(f.path);
    if (!(await exists(f.oldBlob)) || !(await exists(f.newBlob))) {
      // Objects were garbage collected: show the patch instead.
      const doc = await vscode.workspace.openTextDocument({ content: this.shelf.patchFor(id, [file]), language: 'diff' });
      await vscode.window.showTextDocument(doc, { preview: true });
      return;
    }
    const shelved = f.newBlob ? toGitUri(s.root, f.path, `blob:${f.newBlob}`) : toGitUri(s.root, f.path, REV_EMPTY);
    if (withLocal) {
      await vscode.commands.executeCommand('vscode.diff', shelved, vscode.Uri.file(path.join(s.root, f.path)), translate('{0} (Shelved version ↔ Local)', name));
      return;
    }
    const base = f.oldBlob ? toGitUri(s.root, f.oldPath ?? f.path, `blob:${f.oldBlob}`) : toGitUri(s.root, f.path, REV_EMPTY);
    await vscode.commands.executeCommand('vscode.diff', base, shelved, translate('Shelved: {0} — {1}', s.name, name), { preview: true });
  }

  async stashDiff(f: StashFile, withLocal?: 'after' | 'before') {
    const name = path.posix.basename(f.path);
    const right = f.status === 'D' ? toGitUri(f.root, f.path, REV_EMPTY) : toGitUri(f.root, f.path, f.right);
    const left = !f.left || f.status === 'A' ? toGitUri(f.root, f.path, REV_EMPTY) : toGitUri(f.root, f.oldPath ?? f.path, f.left);
    const local = vscode.Uri.file(path.join(f.root, f.path));
    if (withLocal === 'after') await vscode.commands.executeCommand('vscode.diff', right, local, translate('{0} (Stash ↔ Local)', name));
    else if (withLocal === 'before') await vscode.commands.executeCommand('vscode.diff', left, local, translate('{0} (Before stash ↔ Local)', name));
    else await vscode.commands.executeCommand('vscode.diff', left, right, translate('{0} ({1} ↔ stash)', name, shortHash(f.left.replace(/\^\d$/, ''))), { preview: true });
  }

  async stashApply(root: string, ref: string, pop: boolean, index: boolean) {
    const repo = this.ctx.repos.get(root);
    if (!repo) return;
    const args = ['stash', pop ? 'pop' : 'apply', ...(index ? ['--index'] : []), ref];
    const r = await withProgress(translate('Unstashing…'), () => repo.batch(() => repo.exec(args, { allowFailure: true })), { location: 'window' });
    if (r.exitCode !== 0) {
      if (/conflict/i.test(r.stdout + r.stderr)) {
        // UnstashConflictResolver: the Conflicts dialog right away, a notification only when conflicts are left.
        void this.resolveRestoreConflicts(root, {
          description: translate('Conflicts during unstashing {0}', ref),
          left: [{ text: translate('Local changes') }],
          right: [{ text: translate('Changes from stash') }],
          reverse: false,
        }, translate('Conflicts were not resolved during unstash'), translate('Unstash is not complete, you have unresolved merges in your working tree.'));
      } else showError(new Error(r.stderr.trim() || r.stdout.trim()), translate('Unstash failed'));
      return;
    }
    void notifySuccess(translate('Stash successfully applied'));
  }

  /** Shows the Conflicts dialog for conflicts of unstashed / unshelved changes, then notifies about the ones left. `resolved` runs when none are left. */
  private async resolveRestoreConflicts(root: string, context: ConflictContext, title: string, message: string, resolved?: () => Promise<void>) {
    const { remaining } = await this.conflicts.show(root, undefined, context);
    if (remaining) void notifyWarning(title, message, { label: translate('Resolve conflicts…'), run: () => this.conflicts.show(root) });
    else await resolved?.();
  }

  async stashDrop(root: string, ref: string, message: string) {
    const repo = this.ctx.repos.get(root);
    if (!repo) return;
    const a = await ask(translate('Remove Stash {0}?', ref), translate('Do you want to remove {0}?\n"{1}"', ref, message), translate('Remove'));
    if (!a) return;
    await repo.batch(() => repo.exec(['stash', 'drop', ref]));
  }

  async stashClear(root: string) {
    const repo = this.ctx.repos.get(root);
    if (!repo) return;
    const a = await ask(translate('Remove All Stashes?'), translate('Remove all stashes? This cannot be undone.'), translate('Remove'));
    if (!a) return;
    await repo.batch(() => repo.exec(['stash', 'clear']));
  }

  async accept(keys: string[], yours: boolean) {
    const conflicts = (this.lastState?.conflicts ?? []).filter(c => keys.includes(changeKey(c)));
    for (const [repo, list] of this.byRepo(conflicts)) {
      const reversed = repo.info.operation === 'rebase';
      const side = yours !== reversed ? 'ours' : 'theirs';
      await repo.batch(() => acceptSide(repo, list, side));
    }
  }

  async copyPatch(changes: Change[]) {
    if (!changes.length) return;
    let text = '';
    for (const [repo, list] of this.byRepo(changes)) text += (await createPatch(repo, list)).patch;
    await vscode.env.clipboard.writeText(text);
    void notifySuccess(translate('Patch copied to clipboard'));
  }

  /**
   * Create Patch from Local Changes…: the Create Patch dialog with all local changes, the given ones checked.
   */
  async createPatchFile(changes: Change[]) {
    const st = this.lastState ?? this.buildState();
    const all = [...st.changelists.flatMap(l => l.changes), ...st.unversioned];
    if (!all.length) {
      void vscode.window.showInformationMessage(translate('No changes to create a patch from'));
      return;
    }
    const basePath = this.ctx.repos.repositories.length === 1 ? this.ctx.repos.repositories[0].root : (vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? all[0].root);
    await createPatchDialog({
      files: all.map(c => ({ ...c, key: changeKey(c) })),
      selected: (changes.length ? changes : this.changes(st.included)).map(changeKey),
      name: this.changelists.active.name === DEFAULT_CHANGELIST_NAME ? 'Local_Changes' : this.changelists.active.name,
      basePath,
      produce: async (keys, opts) => {
        let text = '';
        for (const [repo, list] of this.byRepo(this.changes(keys))) text += rebasePatchPaths((await createPatch(repo, list, { reverse: opts.reverse })).patch, repo.root, opts.basePath);
        return text;
      },
    });
  }

  /** Create Patch… of a shelved changelist. */
  async shelfCreatePatch(id: string, paths?: string[]) {
    const s = this.shelf.list().find(x => x.id === id);
    if (!s) return;
    await createPatchDialog({
      files: s.files.map(f => ({ ...f, key: f.path })),
      selected: paths,
      name: s.name,
      basePath: s.root,
      rootLabel: s.name,
      produce: async (keys, opts) => {
        let text = rebasePatchPaths(this.shelf.patchFor(id, keys), s.root, opts.basePath);
        if (opts.reverse) text = reversePatch(text);
        return text;
      },
    });
  }

  async importPatches() {
    const uris = await vscode.window.showOpenDialog({ canSelectMany: true, title: translate('Import Patches'), filters: { [translate('Patch')]: ['patch', 'diff'] } });
    if (!uris?.length) return;
    const repo = await this.ctx.repos.pick();
    if (!repo) return;
    for (const u of uris) this.shelf.importPatch(repo.root, path.basename(u.fsPath).replace(/\.(patch|diff)$/, ''), Buffer.from(await vscode.workspace.fs.readFile(u)).toString('utf8'));
  }

  async copyPath(keys: string[], kind: CopyPathKind) {
    await copyPaths(
      this.changes(keys).map(c => path.join(c.root, c.path)),
      kind,
      this.ctx,
    );
  }

  /** Remove from VCS: `git rm --cached`, the files stay on disk (deleted files are removed from the index). */
  async removeFromVcs(keys: string[]) {
    // Unchanged tracked files are not in the changes map: build them from the key (root \0 path).
    const changes = keys
      .map(k => this.changeByKey.get(k) ?? ({ root: k.split('\0')[0], path: k.split('\0')[1], status: 'M' } as Change))
      .filter(c => c.status !== '?' && c.status !== '!');
    if (!changes.length) return;
    const question =
      changes.length === 1
        ? translate("Remove '{0}' from version control?", path.posix.basename(changes[0].path))
        : translate('Remove {0} files from version control?', changes.length);
    const a = await ask(question, translate('The files are kept on disk and become unversioned.'), translate('Remove'));
    if (!a) return;
    for (const [repo, list] of this.byRepo(changes)) {
      await repo.batch(() => repo.exec(['--literal-pathspecs', 'rm', '--cached', '-r', '-q', '--ignore-unmatch', '--', ...list.map(c => c.path)]));
    }
  }

  /**
   * Revert Resolved: brings back the merge conflict of files that were resolved during the ongoing
   * merge, rebase, cherry-pick or revert (`git checkout -m`, uses the resolve-undo information).
   */
  async revertResolved(keys?: string[]) {
    const selected = keys ? this.changes(keys) : [];
    let done = 0;
    for (const repo of this.ctx.repos.repositories) {
      if (repo.info.operation === 'none') continue;
      const undo = await revertableResolvedFiles(repo);
      const paths = selected.length ? selected.filter(c => c.root === repo.root && undo.includes(c.path)).map(c => c.path) : undo;
      if (!paths.length) continue;
      await repo.batch(() => repo.exec(['--literal-pathspecs', 'checkout', '-m', '--', ...paths]));
      done += paths.length;
    }
    if (!done) void vscode.window.showInformationMessage(translate('There are no resolved files to revert'));
  }

  /** Shelves all local changes of one repository (Update Project with "Shelve"). Returns the shelf id. */
  async shelveAll(root: string, name: string): Promise<string | undefined> {
    const repo = this.ctx.repos.get(root);
    if (!repo) throw new Error(translate('Repository {0} is not available', root));
    await repo.refresh();
    // Like IntelliJ's VcsShelveChangesSaver: only tracked changes are shelved, unversioned files stay in place.
    const changes = repo.status.changes.filter(c => c.status !== 'U');
    if (!changes.length) return undefined;
    const item = await this.shelf.shelve(repo, changes, name);
    return item.id;
  }

  /**
   * Applies a whole shelf silently (Update Project's "Clean working tree using Shelve"). On success the shelf
   * moves to Recently Deleted; on conflicts the entry stays active (conflicted) until the conflicts are resolved
   * and the user unshelves again — no follow-up is needed here.
   */
  async unshelveAll(id: string): Promise<{ ok: boolean; conflicts: string[] }> {
    const s = this.shelf.get(id);
    if (!s) return { ok: false, conflicts: [] };
    const repo = this.ctx.repos.get(s.root) ?? (await this.ctx.repos.open(s.root));
    if (!repo) return { ok: false, conflicts: [] };
    const { conflicts } = await this.shelf.unshelve(repo, id, undefined, true);
    await repo.refresh();
    const conflicted = conflicts ? repo.status.conflicts.map(c => c.path) : [];
    return { ok: !conflicts, conflicts: conflicted };
  }
}

export type CopyPathKind = 'absolute' | 'name' | 'lineNumber' | 'contentRoot' | 'repo' | 'reference';

/** Copy Path/Reference… actions. `line` is 1-based, used by "Path with Line Number" and "Copy Reference". */
export async function copyPaths(files: string[], kind: CopyPathKind, ctx: Ctx, line?: number) {
  const contentRoot = (f: string) => {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(f));
    return folder ? path.relative(folder.uri.fsPath, f).replace(/\\/g, '/') : f;
  };
  const repoRel = (f: string) => {
    const repo = ctx.repos.getForFile(f);
    return repo ? repo.relPath(f) : contentRoot(f);
  };
  const text = files
    .map(f => {
      switch (kind) {
        case 'absolute':
          return f;
        case 'name':
          return path.basename(f);
        case 'lineNumber':
          return line ? `${contentRoot(f)}:${line}` : contentRoot(f);
        case 'contentRoot':
          return contentRoot(f);
        case 'repo':
          return repoRel(f);
        case 'reference':
          return line ? `${repoRel(f)}:${line}` : repoRel(f);
      }
    })
    .join('\n');
  await vscode.env.clipboard.writeText(text);
  void vscode.window.setStatusBarMessage(translate('Copied: {0}', `${text.split('\n')[0]}${files.length > 1 ? ` (+${files.length - 1})` : ''}`), 3000);
}

/** Files resolved during the ongoing operation that still have resolve-undo information. */
export async function revertableResolvedFiles(repo: Repository): Promise<string[]> {
  const out = await repo.execText(['ls-files', '--resolve-undo', '-z'], { quiet: true, allowFailure: true });
  const unresolved = new Set(repo.status.conflicts.map(c => c.path));
  const paths = new Set<string>();
  for (const rec of out.split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab > 0) paths.add(rec.slice(tab + 1));
  }
  return [...paths].filter(p => !unresolved.has(p));
}

