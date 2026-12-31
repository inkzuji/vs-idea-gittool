import { configureSigning } from './signing';
import { autosquashSelected } from '../ops/engine';
import { pendingPickProblem, reportAutosquash } from '../ops/history';
import { ensureUnprotected } from '../ops/protection';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { translate } from '../../shared/l10n';
import { Ctx } from '../../context';
import { Repository } from '../../git/repository';
import { openChangeDiff, openMultiDiff, REV_INDEX, REV_EMPTY, shortHash, toGitUri } from '../../host/gitContent';
import { showDialog } from '../../host/dialog';
import { ask, notifySuccess, notifyWarning, withProgress } from '../../host/ui';
import { CancelledError, Handler, showError, WebviewConnection } from '../../host/webviewHost';
import { changeKey, ChunkEditorState, ChunkPick, CommitChunk, CommitOptionsState, CommitRepoInfo, CommitRequest, FixupTarget, CommitViewState, isStaged, stagedKey, StagedInfo, StashInfo, ViewSettings } from '../../shared/commitProtocol';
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
  verifyAmendHead,
  verifyAmendTarget,
} from './gitOps';
import { createPatchDialog, rebasePatchPaths, reversePatch } from './patchDialog';
import { Shelf } from './shelf';

const SETTINGS_KEY = 'ideagittool.commitView.settings';
const OPTIONS_KEY = 'ideagittool.commit.options';
const HISTORY_KEY = 'ideagittool.commit.messageHistory';
const DRAFT_KEY = 'ideagittool.commit.draft';

function unsupportedFile() {
  return new Error(translate('Select a modified UTF-8 text file without filters to edit individual changes.'));
}

const DEFAULT_SETTINGS: ViewSettings = { stagingArea: false, groupByDirectory: false, groupByRepository: true, showIgnored: false, doubleClick: 'diff', showDiffPreview: false, showRecycledShelves: false, stashPreview: true };

/** The index side of a staged change: what "Staged" shows in staging area mode. */
function stagedInfo(c: Change): StagedInfo {
  return { inclusionKey: stagedKey(c), root: c.root, path: c.path, oldPath: c.oldPath, status: (c.index === 'A' ? 'A' : c.index === 'D' ? 'D' : c.index === 'R' ? 'R' : c.index === 'C' ? 'C' : 'M') as StagedInfo['status'] };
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
  private fixup?: FixupTarget;

  async startFixup(target: FixupTarget) {
    this.fixup = target;
    this.buildState();
    const selected = this.changelists.getIncluded().filter(k => this.changeByKey.get(k)?.root === target.root);
    this.changelists.setIncludedExactly(selected);
    await this.reveal('commit');
    this.schedulePush();
  }

  private pendingInclude: string[] | undefined;

  constructor(private readonly ctx: Ctx) {
    const ext = ctx.extension;
    this.changelists = new ChangeLists(ext.workspaceState);
    const location = ext.workspaceState.get<string>('ideagittool.shelfStorage');
    this.shelf = new Shelf(location ? vscode.Uri.file(location) : ext.storageUri ?? ext.globalStorageUri, !!location);
    if (this.shelf.error) void vscode.window.showWarningMessage(this.shelf.error.message);
    this.conflicts = new ConflictsController(ctx);
    this.ai = new AiCommitAssistant(ctx, (n, d) => this.post(n, d), keys => this.changes(keys), changes => this.byRepo(changes));
    ctx.repos.onDidChangeRepository(() => this.schedulePush());
    ctx.repos.onDidChangeRepositories(() => this.schedulePush());
    this.changelists.onDidChange(() => this.schedulePush());
    this.shelf.onDidChange(() => this.schedulePush());
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('ideagittool')) this.schedulePush();
    });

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

  async openCommit() {
    const state = this.buildState();
    if (!this.fixup && !state.included.length) {
      const active = state.changelists.find(l => l.isDefault);
      const split = new Set(state.mixed?.map(key => key.slice(0, key.lastIndexOf('\0'))));
      const keys = state.settings.stagingArea ? state.staged.map(stagedKey) : active?.changes
        .filter(c => c.inclusionKey || !split.has(changeKey(c)))
        .map(c => c.inclusionKey ?? changeKey(c));
      if (keys?.length) this.changelists.setIncludedExactly(keys);
    }
    await this.reveal('commit');
    this.post('focusMessage');
  }

  async commitFiles(keys: string[]) {
    this.fixup = undefined;
    if (this.stagingArea) {
      const selected = new Set(keys);
      keys = this.buildState().staged.filter(c => selected.has(changeKey(c))).map(stagedKey);
    }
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
    const staging = this.stagingArea;
    const staged = staging ? nonConflict.filter(isStaged) : [];
    for (const c of staged) this.changeByKey.set(stagedKey(c), c);
    this.changelists.autoInclude = vscode.workspace.getConfiguration('ideagittool.commit').get<boolean>('includeActiveChangelist', false);
    // Changelists keep their files in staging mode too (IntelliJ keeps them when the mode is switched back).
    const changelists: CommitViewState['changelists'] = this.changelists.sync(nonConflict, unversioned, staging ? new Set(staged.map(stagedKey)) : undefined);
    const chunkSelections = this.chunkSelections(nonConflict);
    const mixed: string[] = [];
    // A file whose changes are split between changelists gets one extra row per changelist, with its own inclusion key.
    for (const [inclusionKey, selection] of Object.entries(chunkSelections)) {
      const separator = inclusionKey.lastIndexOf('\0');
      const c = this.changeByKey.get(inclusionKey.slice(0, separator));
      const list = changelists.find(l => l.id === inclusionKey.slice(separator + 1));
      if (!c || !list || !selection.selected.some(rows => rows.length)) continue;
      mixed.push(inclusionKey);
      this.changeByKey.set(inclusionKey, c);
      list.changes.push({ ...c, inclusionKey });
    }
    const stashes: StashInfo[] = repos.flatMap(r => r.stashes.map(s => ({ ...s, root: r.root, repoName: r.name })));
    this.lastState = {
      fixup: this.fixup,
      commitAllWhenEmpty: staging && vscode.workspace.getConfiguration('ideagittool.commit').get('allWhenEmpty', false),
      repos: repos.map(r => this.repoInfo(r)),
      changelists,
      unversioned,
      ignored: this.settings.showIgnored ? ignored : [],
      conflicts,
      mixed: mixed.length ? mixed : undefined,
      included: this.changelists.getIncluded(),
      chunkSelections,
      staged: staged.map(stagedInfo),
      settings: this.settings,
      options: this.options,
      shelves: this.shelf.list(),
      shelfError: this.shelf.error?.message,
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
      cancelFixup: () => {
        this.fixup = undefined;
        this.schedulePush();
      },
      commit: (p: CommitRequest) => this.commit(p),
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
      configureSigning: async () => {
        const repo = await this.ctx.repos.pick();
        if (repo) await configureSigning(repo);
      },

      // Chunks (IntelliJ "Select Changes to Commit" and the staging area)
      chunkDialog: (p: { key: string }) => this.chunkDialog(p.key),
      setChunkSelection: (p: { key: string; listId: string; selection: ChunkSelection | undefined }) => this.changelists.setChunkSelection(p.key, p.listId, p.selection),
      setCommitAll: async (enabled: boolean) => {
        await vscode.workspace.getConfiguration('ideagittool.commit').update('allWhenEmpty', enabled, vscode.ConfigurationTarget.Workspace);
        this.schedulePush();
      },
      stageAll: ({ tracked }: { tracked: boolean }) => this.stageAll(tracked),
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
      shelfLocation: async () => {
        const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, title: translate('Change Shelf Location…') });
        if (picked?.length) await this.shelf.relocate(picked[0], folder => this.ctx.extension.workspaceState.update('ideagittool.shelfStorage', folder));
      },
      stashPreview: async (f: StashFile) => {
        const repo = this.ctx.repos.get(f.root);
        if (!repo || !repo.stashes.some(s => f.right === s.hash || f.right === s.hash + '^3')) return '';
        const paths = f.oldPath ? [f.oldPath, f.path] : [f.path];
        const revisions = this.settings.stashCompareParent ? [f.left || REV_EMPTY, f.right] : [f.right];
        if (!f.left || (!this.settings.stashCompareParent && !fs.existsSync(repo.absPath(f.path)))) {
          const blob = await repo.show(f.right, f.path);
          return blob.includes(0) ? translate('Binary file') : blob.toString('utf8').slice(0, 200000);
        }
        const patch = await repo.execText(['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-color', ...revisions, '--', ...paths], { quiet: true });
        return patch.slice(0, 200000);
      },
      stashDiff: (p: { file: StashFile; withLocal?: 'after' | 'before' }) => this.stashDiff(p.file, p.withLocal),
      stashApply: (p: { root: string; ref: string; pop: boolean; index?: boolean }) => this.stashApply(p.root, p.ref, p.pop, !!p.index),
      stashDrop: (p: { root: string; ref: string; message: string }) => this.stashDrop(p.root, p.ref, p.message),
      stashClear: (p: { root: string }) => this.stashClear(p.root),
      unstashAs: (p: { root: string; ref: string }) => vscode.commands.executeCommand('ideagittool.unstash', { root: p.root, ref: p.ref }),
      stashChanges: (p?: { root?: string }) => vscode.commands.executeCommand('ideagittool.stash', { root: p?.root }),
    });
  }

  private diffSide(key: string) {
    const c = this.changeByKey.get(key);
    if (!c || c.status === '!') return;
    const head = this.ctx.repos.get(c.root)?.info.empty ? REV_EMPTY : 'HEAD';
    if (key === stagedKey(c)) return { change: stagedInfo(c), left: head, right: REV_INDEX };
    if (this.stagingArea && c.status !== 'U') {
      const status = c.status === '?' ? '?' : c.workTree === 'D' ? 'D' : 'M';
      const change: Change = { ...c, oldPath: undefined, status };
      return { change, left: REV_INDEX, right: 'WORKTREE' };
    }
    return { change: c, left: c.status === 'U' ? ':2' : head, right: 'WORKTREE' };
  }

  async showDiff(keys: string[]) {
    const sides = keys.map(k => this.diffSide(k)).filter(s => !!s);
    if (!sides.length) return;
    const { change, left, right } = sides[0];
    if (sides.length === 1) {
      await openChangeDiff(change, left, right);
      return;
    }
    const byChange = new Map<Change, typeof sides[number]>(sides.map(s => [s.change, s]));
    await openMultiDiff(translate('Local Changes'), sides.map(s => s.change), c => byChange.get(c)!.left, c => byChange.get(c)!.right);
  }

  async previewDiff(key: string) {
    const side = this.diffSide(key);
    if (side) await openChangeDiff(side.change, side.left, side.right, { preview: true, preserveFocus: true });
  }

  async openSource(keys: string[]) {
    for (const c of this.changes(keys)) {
      if (c.status === 'D') continue;
      await vscode.window.showTextDocument(vscode.Uri.file(path.join(c.root, c.path)), { preview: keys.length === 1 });
    }
  }

  private async checkAmend(repo: Repository, expectedHead?: string, hash?: string) {
    const head = await verifyAmendHead(repo, expectedHead);
    const target = hash && hash !== head ? await verifyAmendTarget(repo, hash) : head;
    if (target !== head) await ensureUnprotected(repo, [target]);
    return { head, target };
  }

  async commit(p: CommitRequest): Promise<{ ok: boolean; error?: string }> {
    const target = this.fixup;
    if (target?.hash !== p.fixupHash || (target && (p.push || p.amend))) {
      return { ok: false, error: translate('Branch changed. Refresh and retry.') };
    }
    const body = p.message.trimEnd();
    const prefix = target?.squash ? 'squash! ' : 'fixup! ';
    const message = target ? prefix + target.hash + (target.squash && body ? '\n\n' + body : '') : body;
    if (!!p.staging !== this.stagingArea) return { ok: false, error: translate('Branch changed. Refresh and retry.') };
    const staging = !!p.staging && !p.commitAll;
    if (p.commitAll) {
      if (!p.staging || p.amend || p.chunks?.length || target) return { ok: false, error: translate('The staging area changed. Review the files again.') };
      await Promise.all(this.ctx.repos.repositories.map(r => r.refresh()));
      const state = this.buildState();
      const current = new Set(state.changelists.flatMap(list => list.files));
      const changed = current.size !== p.keys.length || new Set(p.keys).size !== current.size || p.keys.some(key => !current.has(key));
      if (!state.commitAllWhenEmpty || state.staged.length || changed || state.conflicts.length) {
        return { ok: false, error: translate('The staging area changed. Review the files again.') };
      }
    }
    if (staging) {
      await Promise.all(this.ctx.repos.repositories.map(repo => repo.refresh()));
      const available = new Set(this.buildState().staged.map(stagedKey));
      if (p.chunks?.length || p.keys.some(k => !available.has(k))) {
        return { ok: false, error: translate('Stage the selected changes before committing.') };
      }
    }
    // Rows of split files (`file key \0 list id`) commit the chunk selection of that changelist. A checked
    // file row next to its split rows means the whole file.
    const keys: string[] = [];
    const picks: ChunkPick[] = [...(p.chunks ?? [])];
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
    const groups = this.byRepo(included);
    if (p.amend) {
      if (included.length !== new Set(keys).size || groups.length !== new Set(included.map(c => c.root)).size) {
        return { ok: false, error: translate('Branch changed. Refresh and retry.') };
      }
      if (!groups.length) {
        const repo = p.amendRoot ? this.ctx.repos.get(p.amendRoot) : this.ctx.repos.repositories[0];
        if (!repo) return { ok: false, error: translate('The repository is not available any more') };
        groups.push([repo, []]);
      }
      if ((p.amendRoot || p.amendHash) && (groups.length !== 1 || (p.amendRoot && groups[0][0].root !== p.amendRoot))) {
        return { ok: false, error: translate('Select changes only from the target repository') };
      }
    }
    for (const [repo] of groups) {
      const error = await pendingPickProblem(this.ctx, repo);
      if (error) return { ok: false, error };
    }
    if (target && (included.some(c => c.root !== target.root) || included.length !== new Set(keys).size)) {
      return { ok: false, error: translate('Select changes only from the target repository') };
    }
    if (!message.trim() && !included.length && !p.amend) return { ok: false, error: translate('Select files to commit and specify commit message') };
    if (!included.length && !p.amend) return { ok: false, error: translate('Select files to commit') };
    if (!message.trim()) return { ok: false, error: translate('Specify commit message') };
    // Commit checks can save files. Resolve and protect the entire batch before opening any write path.
    const amendments = new Map<Repository, { head: string; target: string }>();
    if (p.amend) {
      for (const [repo] of groups) {
        const expected = p.expectedHeads ? p.expectedHeads[repo.root] : p.expectedHead ?? repo.info.headHash;
        if (!expected) return { ok: false, error: translate('Branch changed. Refresh and retry.') };
        amendments.set(repo, await this.checkAmend(repo, expected, p.amendHash));
      }
    }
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
    const commitOptions = {
      amend: p.amend,
      author: o.author || undefined,
      signOff: o.signOff,
      extraMoveCommit: !target && o.extraMoveCommit,
      gpgSign: cfg.get<boolean>('gpgSign', false),
      runHooks: !cfg.get<boolean>('skipHooks', false),
    };
    const affected = groups.map(([repo]) => repo);
    if (picks.length && affected.some(repo => repo.detectOperation() !== 'none')) throw staleChunks();
    const warning = affected.filter(repo => repo.info.detached || repo.detectOperation() === 'rebase');
    if (warning.length && cfg.get<boolean>('warnDetached', true)) {
      const proceed = translate('Commit Anyway');
      const response = await vscode.window.showWarningMessage(translate('Committing in detached HEAD or during rebase'), {
        modal: true, detail: warning.map(r => r.name).join(', '),
      }, proceed);
      if (response !== proceed) return { ok: false };
    }
    const partial = picks.length > 0 || staging;
    if (target && groups.length !== 1) return { ok: false, error: translate('Select files to commit') };
    if (!(await runCommitChecks(included, p.push, partial))) return { ok: false };
    // Hooks and user decisions may have changed HEAD or protection since the initial check.
    if (amendments.size > 1) {
      for (const [repo, plan] of amendments) await this.checkAmend(repo, plan.head, plan.target);
    }
    const committed: Repository[] = [];
    // Chunk selections of every touched file before the commit: the other changelists' selections are re-based
    // on the new HEAD afterwards (chunk ids are local coordinates and survive the commit of other chunks).
    const splitBefore = new Map<string, { version: string; blocks: CommitChunk[] }>();
    try {
      const interrupted = await withProgress(
        translate('Committing…'),
        async () => {
          for (const [repo, list] of groups) {
            const signingKey = vscode.workspace.getConfiguration('ideagittool.commit', vscode.Uri.file(repo.root)).get<string>('signingKey', '');
            const plan = amendments.get(repo);
            const opts = { ...commitOptions, signingKey, expectedHead: plan?.head };
            const outcome = await repo.batch(async () => {
              if (target) {
                const head = (await repo.execText(['rev-parse', 'HEAD'], { quiet: true })).trim();
                const branch = (await repo.execText(['branch', '--show-current'], { quiet: true })).trim();
                if (target !== this.fixup || target.head !== head || target.branch !== branch || repo.detectOperation() !== 'none') {
                  throw new Error(translate('Branch changed. Refresh and retry.'));
                }
                await ensureUnprotected(repo, [target.hash]);
              }
              if (plan && plan.target !== plan.head) {
                return amendSpecificCommit(repo, plan.target, list, message, { ...opts, staging }, await this.partialFiles(repo, list, picks));
              } else if (staging) await commitIndex(repo, list, message, opts);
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
            if (outcome && outcome.kind !== 'success') return { repo, outcome };
            committed.push(repo);
          }
        },
        { location: 'window' },
      );
      if (interrupted) {
        await reportAutosquash(this.ctx, interrupted.repo, interrupted.outcome);
        return { ok: false };
      }
    } catch (e) {
      showError(e, translate('Commit failed'));
      return { ok: false };
    }
    if (target) {
      this.fixup = undefined;
      this.schedulePush();
      const repo = committed[0];
      const outcome = await withProgress(translate('Rebasing…'), () => repo.batch(() => autosquashSelected(repo, target.hash)), { location: 'window' });
      if (!(await reportAutosquash(this.ctx, repo, outcome))) return { ok: false };
      await this.rebaseChunkSelections(committed, splitBefore);
      await runAfterCommitChecks(included);
      void notifySuccess(translate('Rebase successful'), target.subject);
      return { ok: true };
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
      if (!pick.key.startsWith(repo.root + '\0')) continue;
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

  async stageAll(tracked: boolean) {
    const state = this.buildState();
    const keys = state.changelists.flatMap(l => l.changes)
      .filter(c => !c.inclusionKey && (!isStaged(c) || (c.workTree && c.workTree !== '.')))
      .map(changeKey);
    if (!tracked) keys.push(...state.unversioned.map(changeKey));
    if (keys.length) await this.stageFiles(keys);
    this.changelists.setIncluded(state.staged.map(stagedKey), true);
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
    if (this.stagingArea) this.changelists.setIncluded(staged.map(stagedKey), true);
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
    this.changelists.setIncluded(changes.map(stagedKey), false);
  }

  /** Staging area: Stage one chunk (work tree → index) or Unstage one (index → HEAD). Writes the index only. */
  async stageChunk(key: string, id: string) {
    await this.writeChunk(key, id, false);
  }

  async unstageChunk(key: string, id: string) {
    await this.writeChunk(key, id, true);
  }

  private async writeChunk(key: string, id: string, staged: boolean) {
    const { c, v } = await this.versions(key);
    const repo = this.ctx.repos.get(c.root)!;
    const text = applyChunk(v, staged, id);
    await repo.batch(() => saveIndex(repo, c, v.version, text));
  }

  async compareVersions(key: string) {
    const { c, v } = await this.versions(key);
    const repo = this.ctx.repos.get(c.root)!;
    await showDialog('commit.threeVersions', { path: c.path, head: v.head, index: v.index, local: v.local }, {
      title: translate('Compare HEAD, Staged and Local Versions'),
      validate: async ({ text }: { text: string }) => {
        if (text !== v.index) await repo.batch(() => saveIndex(repo, c, v.version, text));
        return true;
      },
    });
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

  async editLineChange(uri: vscode.Uri, line: number) {
    const repo = this.ctx.repos.getForFile(uri.fsPath);
    if (!repo) return;
    const document = vscode.workspace.textDocuments.find(d => d.uri.fsPath === uri.fsPath);
    const commit = translate('Commit This Change');
    const amend = translate('Amend');
    const move = translate('Move to Another Changelist');
    const choose = () => vscode.window.showQuickPick([commit, amend, move], { title: repo.relPath(uri.fsPath) });
    let action: string | undefined;
    let expectedHead: string | undefined;
    if (document?.isDirty && !this.stagingArea) {
      if (this.fixup || repo.detectOperation() !== 'none') throw new Error(translate('Another operation is in progress'));
      action = await choose();
      if (!action) return;
      if (action === amend) expectedHead = (await this.checkAmend(repo, repo.info.headHash)).head;
    }
    if (document?.isDirty && !(await document.save())) return;
    await repo.refresh();
    this.buildState();
    const key = changeKey({ root: repo.root, path: repo.relPath(uri.fsPath) });
    const state = await this.chunkEditor(key);
    const i = state.chunks.findIndex(c => {
      const count = c.rows.filter(r => r.after !== undefined).length;
      const start = Math.min(c.localStart, (document?.lineCount ?? Infinity) - 1);
      return line >= start && line < start + Math.max(1, count);
    });
    if (i < 0) return void vscode.window.showInformationMessage(translate('No change at this line'));
    if (state.staging) return this.stageChunk(key, state.chunks[i].id);
    if (this.fixup || repo.detectOperation() !== 'none') throw new Error(translate('Another operation is in progress'));
    expectedHead ??= repo.info.headHash;
    action ??= await choose();
    if (!action) return;
    const rows = state.chunks[i].rows.map((_, n) => n);
    if (action === move) {
      const id = await this.pickList();
      if (!id) return;
      if ((await this.versions(key)).v.version !== state.version) throw staleChunks();
      const owner = this.changelists.listOf(key);
      for (const list of this.changelists.all()) {
        const selected = state.chunks.map((block, j) => {
          if (j === i) return id === list.id ? rows : [];
          if (state.owners[j]) return state.owners[j] === list.id ? state.selected[j] : [];
          return owner === list.id ? block.rows.map((_, n) => n) : [];
        });
        this.changelists.setChunkSelection(key, list.id, { version: state.version, selected });
      }
      this.changelists.setIncluded([key], false);
      return;
    }
    const message = await vscode.window.showInputBox({ title: action, value: action === amend ? await lastCommitMessage(repo) : '', prompt: translate('Commit Message') });
    if (!message?.trim()) return;
    if (repo.detectOperation() !== 'none') throw staleChunks();
    const selected = state.chunks.map((_, j) => i === j ? rows : []);
    const result = await this.commit({ message, amend: action === amend, expectedHead, push: false, keys: [key], chunks: [{ key, version: state.version, selected }] });
    if (result.error) void vscode.window.showErrorMessage(result.error);
  }

  private async pickList() {
    const items: (vscode.QuickPickItem & { id?: string })[] = this.changelists.all().map(l => ({
      label: changelistDisplayName(l.name, l.id),
      description: l.id === this.changelists.active.id ? translate('active') : undefined,
      id: l.id,
    }));
    items.push({ label: `$(add) ${translate('New Changelist…')}` });
    const pick = await vscode.window.showQuickPick(items, { title: translate('Move to Another Changelist'), placeHolder: translate('Choose changelist') });
    if (!pick) return;
    return pick.id ?? this.newChangelist();
  }

  async moveToChangelist(keys: string[], listId?: string) {
    const id = listId ?? await this.pickList();
    if (id) this.changelists.move(keys, id);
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
    const files = [...st.changelists.flatMap(l => l.changes.filter(c => !c.inclusionKey)), ...st.unversioned];
    if (!files.length) {
      void vscode.window.showInformationMessage(translate('No changes to shelve'));
      return;
    }
    const available = new Set(files.map(changeKey));
    const selected = this.changes(keys.length ? keys : st.included).map(changeKey).filter(k => available.has(k));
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
    const changes = this.changes(keys.length ? keys : st.included);
    if (!changes.length) return;
    const list = st.changelists.find(l => l.changes.some(c => changes.includes(c)));
    // The stored name: the shelf keeps it, and unshelving finds the changelist by it.
    await this.doShelve(changes, this.changelists.all().find(l => l.id === list?.id)?.name ?? DEFAULT_CHANGELIST_NAME);
  }

  private async doShelve(changes: Change[], name: string, rollback = true) {
    changes = [...new Set(changes)].filter(c => !['!', 'U'].includes(c.status));
    if (!changes.length) return void vscode.window.showInformationMessage(translate('No changes to shelve'));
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
    if (withLocal === 'after' || (!withLocal && !this.settings.stashCompareParent)) await vscode.commands.executeCommand('vscode.diff', right, fs.existsSync(local.fsPath) ? local : toGitUri(f.root, f.path, REV_EMPTY), translate('{0} (Stash ↔ Local)', name));
    else if (withLocal === 'before') await vscode.commands.executeCommand('vscode.diff', left, local, translate('{0} (Before stash ↔ Local)', name));
    else await vscode.commands.executeCommand('vscode.diff', left, right, translate('{0} ({1} ↔ stash)', name, shortHash(f.left.replace(/\^\d$/, ''))), { preview: true });
  }

  async stashApply(root: string, ref: string, pop: boolean, index: boolean) {
    const repo = this.ctx.repos.get(root);
    if (!repo) return;
    const stash = repo.stashes.find(s => s.ref === ref);
    const files = stash && this.ctx.captureHistory ? await stashFiles(repo, stash.hash) : [];
    const recorded = this.ctx.captureHistory?.(files.map(c => repo.absPath(c.path)));
    const args = ['stash', pop ? 'pop' : 'apply', ...(index ? ['--index'] : []), ref];
    const r = await withProgress(translate('Unstashing…'), () => repo.batch(() => repo.exec(args, { allowFailure: true })), { location: 'window' });
    recorded?.();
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

