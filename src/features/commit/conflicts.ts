import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { translate } from '../../shared/l10n';
import { Ctx } from '../../context';
import { Repository } from '../../git/repository';
import { showDialog } from '../../host/dialog';
import { shortHash, toGitUri } from '../../host/gitContent';
import { confirmDialog } from '../../host/ui';
import { WebviewConnection } from '../../host/webviewHost';
import { changeKey } from '../../shared/commitProtocol';
import { joinText, MergeModel, splitText } from '../../shared/mergeModel';
import { MergeFinish, TitleParts } from '../../shared/mergeProtocol';
import { Change } from '../../shared/types';
import { addFiles, conflictKind } from './gitOps';
import { isBinary, MergeTool } from './mergeTool';

/** A row of the Conflicts dialog. */
export interface ConflictRow {
  key: string;
  root: string;
  repoName: string;
  path: string;
  kind: string;
  /** Displayed "Modified" / "Deleted". */
  yours: string;
  theirs: string;
  /** "resolved/total" badge, shown once the file has a merge model. */
  badge?: { resolved: number; total: number };
  /** All changes resolved: shown in the "Resolved" group, staged by "Accept and Finish". */
  resolved: boolean;
  /** Can be merged in the three-pane window (text on both sides). */
  mergeable: boolean;
  reviewed: boolean;
  side?: 'yours' | 'theirs';
}

export interface ConflictsPayload {
  rows: ConflictRow[];
  text: string;
  yours: string;
  theirs: string;
  /** After "Resolve All Simple Conflicts" pressed once, the Resolved group is shown even when empty. */
  showResolvedGroup: boolean;
  status: string;
  /** Every file is resolved and was reviewed: "All conflicts have been resolved". */
  allResolvedAndReviewed: boolean;
  canFinish: boolean;
  canResolveAutomatically: boolean;
  /** "Resolve All Simple Conflicts" is running: the table is disabled. */
  busy: boolean;
}

/**
 * What the conflicts come from when git does not record an operation (MergeDialogCustomizer and
 * GitConflictResolver.Params.setReverse): restoring stashed or shelved changes after Smart Merge / Checkout /
 * Update, or Unstash / Unshelve.
 */
export interface ConflictContext {
  /** Text above the table, e.g. "Uncommitted changes that were saved before merge have conflicts with files from feature". */
  description: string;
  /** Titles of the left and right panes of the merge window. */
  left: TitleParts;
  right: TitleParts;
  /** "Yours" is git's "theirs" (stage 3): the saved changes are applied onto the result of the operation. */
  reverse: boolean;
}

/** Result of the Conflicts dialog: conflicts left in the repositories it was shown for. */
export interface ConflictsResult {
  remaining: number;
}

/**
 * Merge model of a file in the iterative flow (MergeConflictModel kept by MergeConflictIterativeDataHolder):
 * the result written to the work tree file and the per-change state.
 */
interface FileModel {
  model: MergeModel;
  crlf: boolean;
  wasReviewed: boolean;
  file: MergeSessionFile;
}

function changed(file: string) {
  return new Error(translate('File changed during merge: {0}', file));
}

/** Git's conflict stages cannot reconstruct manual edits made before this session. */
export class MergeSessionFile {
  private readonly original: Buffer | undefined;
  private readonly mode: number | undefined;
  private lastWrite?: Buffer;

  constructor(private readonly file: string, allowMissing = false) {
    this.mode = fs.lstatSync(file, { throwIfNoEntry: false })?.mode;
    this.original = this.read();
    if (!allowMissing && !this.original) throw changed(file);
  }

  private read() {
    const st = fs.lstatSync(this.file, { throwIfNoEntry: false });
    if (st?.mode !== this.mode || (st && !st.isFile()) || vscode.workspace.textDocuments?.some(d => d.isDirty && d.uri.fsPath === this.file)) {
      throw changed(this.file);
    }
    return st && fs.readFileSync(this.file);
  }

  checkUnchanged() {
    const bytes = this.read();
    const expected = this.lastWrite ?? this.original;
    if (bytes ? !expected || !bytes.equals(expected) : expected) throw changed(this.file);
  }

  save(text: string) {
    this.checkUnchanged();
    if (!this.original) throw changed(this.file);
    const bytes = Buffer.from(text);
    fs.writeFileSync(this.file, bytes);
    this.lastWrite = bytes;
  }

  restore() {
    if (!this.lastWrite || !this.original) return;
    this.checkUnchanged();
    fs.writeFileSync(this.file, this.original);
    this.lastWrite = undefined;
  }

  get saved() {
    return this.lastWrite !== undefined;
  }
}

/** Compare exact mode, object id and stage for each path, including add/delete conflicts. */
async function conflictStages(repo: Repository) {
  const stages = new Map<string, string>();
  const raw = await repo.execText(['ls-files', '-u', '-z'], { quiet: true });
  for (const entry of raw.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    const file = entry.slice(tab + 1);
    stages.set(file, (stages.get(file) ?? '') + entry.slice(0, tab) + '\n');
  }
  return stages;
}

interface ConflictSnapshot {
  stages: string;
  file: MergeSessionFile;
  reverse: boolean;
  choice?: 'ours' | 'theirs' | 'editor';
}

/**
 * The Conflicts dialog (MultipleFileMergeDialog) in the iterative flow (registry
 * `vcs.merge.conflict.iterative.resolution`, on in IdeaGitTool) and the three-pane merge window.
 */
export class ConflictsController {
  /**
   * Files open in VS Code's merge editor (setting `ideagittool.merge.useVsCodeMergeEditor`), with the file content
   * when the editor was opened. A file is marked resolved when its merge editor is closed with a changed,
   * saved result without conflict markers.
   */
  private readonly pending = new Map<string, { root: string; path: string; initial: string }>();
  private dialog: WebviewConnection | undefined;
  private readonly mergeTool: MergeTool;
  private readonly models = new Map<string, FileModel>();
  private readonly snapshots = new Map<string, ConflictSnapshot>();
  private generation = 0;
  /** Keys of the files the dialog was opened for. */
  private files: string[] = [];
  private resolvePressedOnce = false;
  private status = '';
  private busy = false;
  /**
   * Context of the conflicts of a repository without an ongoing operation, kept while the conflicts remain, so
   * that the dialog and the merge window opened later (notification, editor, Commit tool window) show the same texts.
   */
  private readonly contexts = new Map<string, ConflictContext>();

  constructor(private readonly ctx: Ctx) {
    this.mergeTool = new MergeTool(ctx);
    ctx.extension.subscriptions.push(
      vscode.window.tabGroups.onDidChangeTabs(e => {
        for (const tab of e.closed) {
          const result = mergeResult(tab.input);
          if (result) void this.onMergeEditorClosed(result);
        }
      }),
      ctx.repos.onDidChangeRepository(() => this.pushRows()),
    );
  }

  private conflicts(root?: string): Change[] {
    return this.ctx.repos.repositories.filter(r => !root || r.root === root).flatMap(r => r.status.conflicts);
  }

  /** The context of a repository's conflicts; forgotten when they are resolved or an operation starts. */
  private context(repo: Repository | undefined): ConflictContext | undefined {
    if (!repo) return undefined;
    const c = this.contexts.get(repo.root);
    if (c && (repo.info.operation !== 'none' || !repo.status.conflicts.length)) {
      this.contexts.delete(repo.root);
      return undefined;
    }
    return c;
  }

  /** Whether "yours" is git's "theirs": during a rebase git's "ours" is the branch being rebased onto. */
  private reversed(repo: Repository | undefined) {
    return this.context(repo)?.reverse ?? repo?.info.operation === 'rebase';
  }

  private sides(c: Change) {
    const repo = this.ctx.repos.get(c.root);
    const xy = `${c.index}${c.workTree}`;
    const oursDeleted = xy === 'DU' || xy === 'DD' || xy === 'UA';
    const theirsDeleted = xy === 'UD' || xy === 'DD' || xy === 'AU';
    const rev = this.reversed(repo);
    return { yoursDeleted: rev ? theirsDeleted : oursDeleted, theirsDeleted: rev ? oursDeleted : theirsDeleted };
  }

  private current(): Change[] {
    const all = this.conflicts();
    return this.files.length ? all.filter(c => this.files.includes(changeKey(c))) : all;
  }

  private row(c: Change): ConflictRow {
    const repo = this.ctx.repos.get(c.root);
    const key = changeKey(c);
    const s = this.sides(c);
    const m = this.models.get(key);
    const snapshot = this.snapshots.get(key);
    const choice = snapshot?.choice;
    return {
      key,
      root: c.root,
      repoName: repo?.name ?? path.basename(c.root),
      path: c.path,
      kind: conflictKind(`${c.index}${c.workTree}`),
      yours: s.yoursDeleted ? translate('Deleted') : translate('Modified'),
      theirs: s.theirsDeleted ? translate('Deleted') : translate('Modified'),
      badge: m ? { resolved: m.model.resolvedCount(), total: m.model.changes.length } : undefined,
      resolved: !!choice || (!!m?.file.saved && m.model.unresolved.length === 0),
      side: choice && choice !== 'editor' ? ((choice === 'ours') !== snapshot!.reverse ? 'yours' : 'theirs') : undefined,
      mergeable: !s.yoursDeleted && !s.theirsDeleted,
      reviewed: !!choice || !!m?.wasReviewed,
    };
  }

  /** "Merging branch feature into branch master" and the like. */
  description(): { text: string; yours: string; theirs: string } {
    const repo = this.ctx.repos.repositories.find(r => r.status.conflicts.length) ?? this.ctx.repos.repositories[0];
    if (!repo) return { text: '', yours: translate('Yours'), theirs: translate('Theirs') };
    const read = (f: string) => {
      try {
        return fs.readFileSync(path.join(repo.gitDir, f), 'utf8').trim();
      } catch {
        return undefined;
      }
    };
    const context = this.context(repo);
    if (context) return { text: context.description, yours: translate('Yours'), theirs: translate('Theirs') };
    const branch = repo.info.branch ?? repo.info.rebaseHeadName ?? shortHash(repo.info.headHash ?? '');
    switch (repo.info.operation) {
      case 'merge': {
        const other = /Merge (?:remote-tracking )?branch '([^']+)'/.exec(read('MERGE_MSG') ?? '')?.[1] ?? shortHash(read('MERGE_HEAD') ?? '');
        return { text: translate('Merging branch {0} into branch {1}', other, branch), yours: translate('Yours ({0})', branch), theirs: translate('Theirs ({0})', other) };
      }
      case 'rebase': {
        const onto = shortHash(read('rebase-merge/onto') ?? read('rebase-apply/onto') ?? '');
        const head = repo.info.rebaseHeadName;
        return {
          text: head ? translate('Rebasing branch {0} onto {1}', head, onto) : translate('Rebasing onto {0}', onto),
          yours: head ? translate('Yours ({0})', head) : translate('Yours'),
          theirs: translate('Theirs ({0})', onto),
        };
      }
      case 'cherry-pick': {
        const h = read('CHERRY_PICK_HEAD') ?? '';
        return { text: translate('Conflicts during cherry-picking commit {0}', shortHash(h)), yours: translate('Yours'), theirs: translate('Theirs ({0})', shortHash(h)) };
      }
      case 'revert': {
        const h = read('REVERT_HEAD') ?? '';
        return { text: translate('Conflicts during reverting commit {0}', shortHash(h)), yours: translate('Yours'), theirs: translate('Theirs') };
      }
      default: {
        const n = this.current().length;
        return { text: n === 1 ? translate('The following file has conflicts:') : translate('The following files have conflicts:'), yours: translate('Yours'), theirs: translate('Theirs') };
      }
    }
  }

  private payload(): ConflictsPayload {
    const rows = this.current().map(c => this.row(c));
    const iterative = rows.filter(r => r.mergeable);
    const allResolved = rows.length > 0 && rows.every(r => r.resolved);
    return {
      rows,
      ...this.description(),
      showResolvedGroup: this.resolvePressedOnce,
      status: this.status,
      allResolvedAndReviewed: allResolved && rows.every(r => r.reviewed),
      canFinish: !this.busy && rows.length > 0 && rows.every(r => r.resolved),
      canResolveAutomatically: this.canResolveAutomatically(rows, iterative),
      busy: this.busy,
    };
  }

  /** IterativeMergeFlowDelegate.updateButtonsState for "Resolve All Simple Conflicts". */
  private canResolveAutomatically(rows: ConflictRow[], iterative: ConflictRow[]): boolean {
    if (this.busy) return false;
    const autoResolvable = [...this.models.values()].some(m => m.model.hasAutoResolvableChanges());
    if (autoResolvable) return true;
    if (rows.every(r => r.resolved)) return false;
    if (!this.resolvePressedOnce) return iterative.length > 0;
    return false;
  }

  private pushRows() {
    this.dialog?.post('rows', this.payload());
  }

  // ---------------------------------------------------------------- models

  private snapshot(c: Change): ConflictSnapshot {
    const snapshot = this.snapshots.get(changeKey(c));
    if (!snapshot) throw changed(c.path);
    return snapshot;
  }

  private async capture(files: Change[]) {
    const roots = new Set(files.map(c => c.root));
    for (const root of roots) {
      const repo = this.ctx.repos.get(root)!;
      const stages = await conflictStages(repo);
      for (const c of files.filter(x => x.root === root)) {
        const entries = stages.get(c.path);
        if (!entries) throw changed(c.path);
        this.snapshots.set(changeKey(c), { stages: entries, file: new MergeSessionFile(repo.absPath(c.path), true), reverse: this.reversed(repo) });
      }
    }
  }

  private async check(files: Change[]) {
    for (const root of new Set(files.map(c => c.root))) {
      const repo = this.ctx.repos.get(root);
      if (!repo) throw changed(root);
      const stages = await conflictStages(repo);
      for (const c of files.filter(x => x.root === root)) {
        const snapshot = this.snapshot(c);
        if (stages.get(c.path) !== snapshot.stages || this.reversed(repo) !== snapshot.reverse) throw changed(c.path);
      }
    }
    for (const c of files) this.snapshot(c).file.checkUnchanged();
  }

  private async revisions(c: Change) {
    const repo = this.ctx.repos.get(c.root)!;
    const { reverse, stages } = this.snapshot(c);
    // Read the captured objects. A failed read must never masquerade as an empty file.
    const read = async (stage: number) => {
      const entry = stages.split('\n').find(line => line.endsWith(` ${stage}`));
      if (!entry && stage === 1) return Buffer.alloc(0);
      if (!entry) throw changed(c.path);
      const result = await repo.exec(['cat-file', 'blob', entry.split(' ')[1]], { binary: true, quiet: true });
      return result.buffer!;
    };
    const [base, yours, theirs] = await Promise.all([read(1), read(reverse ? 3 : 2), read(reverse ? 2 : 3)]);
    return { base, yours, theirs };
  }

  /** MergeConflictIterativeDataHolder.prepareModelIfSupported: text files only. */
  private async prepareModel(c: Change): Promise<FileModel | undefined> {
    const key = changeKey(c);
    const existing = this.models.get(key);
    if (existing) return existing;
    if (!this.row(c).mergeable) return undefined;
    const snapshot = this.snapshot(c);
    const r = await this.revisions(c);
    if (snapshot !== this.snapshot(c)) throw changed(c.path);
    if (isBinary(r.base) || isBinary(r.yours) || isBinary(r.theirs)) return undefined;
    const b = splitText(r.base.toString('utf8'));
    const l = splitText(r.yours.toString('utf8'));
    const t = splitText(r.theirs.toString('utf8'));
    const model = MergeModel.create(b.lines, l.lines, t.lines, this.mergeTool.settings().ignore);
    const fm: FileModel = { model, crlf: l.crlf || t.crlf || b.crlf, wasReviewed: false, file: snapshot.file };
    this.models.set(key, fm);
    return fm;
  }

  /** Writes the model result to the work tree file (FileDocumentManager.saveDocument). */
  private save(fm: FileModel) {
    fm.file.save(joinText(fm.model.lines, fm.crlf));
  }

  // ---------------------------------------------------------------- dialog

  /**
   * Shows the Conflicts dialog and resolves when it is closed. `keys` limits it to some files (Merge… in the
   * changes view); `context` describes conflicts without an ongoing git operation (see ConflictContext).
   */
  async show(root?: string, keys?: string[], context?: ConflictContext, opts: { openMerge?: boolean } = {}): Promise<ConflictsResult> {
    await this.ctx.repos.ready();
    await Promise.all(this.ctx.repos.repositories.map(r => r.refresh()));
    if (context && root) this.contexts.set(root, context);
    const conflicts = this.conflicts(root);
    if (!conflicts.length) {
      void vscode.window.showInformationMessage(translate('No conflicts to resolve'));
      return { remaining: 0 };
    }
    if (this.dialog) {
      this.dialog.post('reveal');
      const open = opts.openMerge && keys ? this.current().filter(c => keys.includes(changeKey(c))) : [];
      if (open.length) await this.resolveManually(open.map(c => changeKey(c)));
      return { remaining: conflicts.length };
    }
    this.files = conflicts.map(c => changeKey(c)).filter(k => !keys || keys.includes(k));
    if (!this.files.length) return { remaining: conflicts.length };
    this.models.clear();
    this.snapshots.clear();
    await this.capture(this.current());
    const generation = ++this.generation;
    this.resolvePressedOnce = false;
    this.status = '';
    let finished = false;
    let finishing: Promise<void> | undefined;
    await showDialog('commit.conflicts', this.payload(), {
      title: translate('Conflicts'),
      onOpen: conn => {
        this.dialog = conn;
        // Resolve Conflicts… in the editor: the merge window of the file opens over the dialog.
        if (opts.openMerge) setTimeout(() => {
          if (this.generation === generation) void this.resolveManually(this.files).catch(error => vscode.window.showWarningMessage(String(error)));
        }, 0);
      },
      handlers: {
        load: () => this.payload(),
        open: (p: { keys: string[] }) => this.resolveManually(p.keys),
        accept: (p: { keys: string[]; yours: boolean }) => this.accept(p.keys, p.yours),
        revert: (p: { keys: string[] }) => this.revertResolution(p.keys),
        resolveAutomatically: () => this.resolveAutomatically(),
        acceptAndFinish: async () => {
          if (!this.payload().canFinish || finishing) return;
          this.setBusy(true);
          try {
            finishing = this.finishResolution();
            await finishing;
            finished = true;
            this.dialog?.post('close');
          } finally {
            finishing = undefined;
            this.setBusy(false);
          }
        },
        close: async () => {
          if (this.busy) return false;
          if ([...this.snapshots.values()].some(s => s.choice || s.file.saved)) {
            const discard = translate('Discard Changes');
            const a = await vscode.window.showWarningMessage(
              translate('Discard Changes?'),
              { modal: true, detail: translate('Closing will discard the merge results and pending choices in this dialog.') },
              discard,
              translate('Continue Merge'),
            );
            if (a !== discard || this.generation !== generation) return false;
          }
          this.dialog?.post('close');
          return true;
        },
      },
    });
    // The window's X and Close both cancel. Only an explicit finish can stage files.
    try {
      if (finishing) await finishing;
    } finally {
      this.generation++;
      if (!finished) this.discard();
      this.dialog = undefined;
      this.models.clear();
      this.snapshots.clear();
      this.pending.clear();
      this.files = [];
      this.busy = false;
      await Promise.all(this.ctx.repos.repositories.map(r => r.refresh()));
    }
    return { remaining: this.conflicts(root).length };
  }

  private discard() {
    for (const snapshot of this.snapshots.values()) {
      try {
        snapshot.file.restore();
      } catch (error) {
        void vscode.window.showWarningMessage(error instanceof Error ? error.message : String(error));
      }
    }
  }

  private async finishResolution() {
    const files = this.current();
    if (!files.length || files.length !== this.files.length || files.some(c => !this.row(c).resolved)) throw new Error(translate('The conflicts have changed. Reopen the dialog.'));
    await this.check(files);
    for (const root of new Set(files.map(c => c.root))) {
      const repo = this.ctx.repos.get(root)!;
      const list = files.filter(c => c.root === root);
      await repo.batch(async () => {
        for (const c of list) {
          const snapshot = this.snapshot(c);
          const side = snapshot.choice;
          if (!side || side === 'editor') continue;
          await this.check([c]);
          const stage = side === 'ours' ? 2 : 3;
          if (snapshot.stages.includes(` ${stage}\n`)) {
            await repo.exec(['--literal-pathspecs', 'checkout', `--${side}`, '--', c.path]);
          } else if (fs.existsSync(repo.absPath(c.path))) {
            await vscode.workspace.fs.delete(vscode.Uri.file(repo.absPath(c.path)), { useTrash: true, recursive: false });
          }
          snapshot.file = new MergeSessionFile(repo.absPath(c.path), true);
        }
        await this.check(list);
        await addFiles(repo, list.map(c => c.path), true);
        for (const c of list) this.snapshots.delete(changeKey(c));
      });
    }
  }

  private setBusy(busy: boolean) {
    this.busy = busy;
    this.pushRows();
  }

  /** getFilesToOpen: selected files, then unresolved ones, then resolved ones not reviewed yet. */
  private filesToOpen(selected: string[]): Change[] {
    const current = this.current();
    const rows = new Map(current.map(c => [changeKey(c), this.row(c)]));
    const sel = current.filter(c => selected.includes(changeKey(c)));
    const unresolved = current.filter(c => !rows.get(changeKey(c))!.resolved);
    const notReviewed = current.filter(c => rows.get(changeKey(c))!.resolved && !rows.get(changeKey(c))!.reviewed);
    const out: Change[] = [];
    for (const c of [...sel, ...unresolved, ...notReviewed]) if (!out.includes(c)) out.push(c);
    return out;
  }

  /** "Resolve Manually" / "Review Changes" / double click: opens the merge window file after file. */
  async resolveManually(selected: string[]) {
    const generation = this.generation;
    for (const c of this.filesToOpen(selected)) {
      if (generation !== this.generation || this.busy) return;
      const r = await this.openMerge(c);
      this.pushRows();
      if (r === 'CANCEL') return;
    }
  }

  /** Opens one file; returns the merge result. */
  private async openMerge(c: Change): Promise<MergeFinish['result']> {
    const repo = this.ctx.repos.get(c.root);
    if (!repo) return 'CANCEL';
    await this.check([c]);
    const fm = await this.prepareModel(c);
    if (!fm) return this.chooseSide(c);
    if (vscode.workspace.getConfiguration('ideagittool').get<boolean>('merge.useVsCodeMergeEditor', false)) {
      await this.openVsCodeMergeEditor(c);
      return 'CANCEL';
    }
    const r = await this.revisions(c);
    const context = this.context(repo);
    const finish = await this.mergeTool.open(
      repo,
      c,
      { base: r.base.toString('utf8'), left: r.yours.toString('utf8'), right: r.theirs.toString('utf8') },
      {
        iterative: true,
        progress: { lines: fm.model.lines, states: fm.model.states, contentModified: fm.model.contentModified },
        titles: context && { left: context.left, right: context.right },
      },
    );
    const modified = finish.lines.length > 0 && (finish.contentModified || finish.lines.join('\n') !== fm.model.lines.join('\n'));
    if (this.models.get(changeKey(c)) !== fm) return 'CANCEL';
    if (finish.result !== 'CANCEL' || modified) await this.check([c]);
    if (finish.lines.length) {
      fm.model.lines = finish.lines;
      fm.model.states = finish.states;
      fm.model.contentModified = finish.contentModified;
    }
    // The merge callback: save unless cancelled without changes; the file was reviewed.
    if (finish.result !== 'CANCEL' || modified) this.save(fm);
    fm.wasReviewed = true;
    return finish.result;
  }

  /** Binary files and deleted / modified conflicts: IntelliJ's simple merge choice (BinaryMergeTool). */
  private async chooseSide(c: Change): Promise<MergeFinish['result']> {
    const s = this.sides(c);
    const d = this.description();
    const message =
      s.yoursDeleted || s.theirsDeleted
        ? [
            c.path,
            '',
            s.yoursDeleted ? translate('{0}: deleted', d.yours) : translate('{0}: modified', d.yours),
            s.theirsDeleted ? translate('{0}: deleted', d.theirs) : translate('{0}: modified', d.theirs),
          ].join('\n')
        : translate('{0} is a binary file. Choose the version to keep.', c.path);
    const r = await confirmDialog({
      title: translate('Merge Revisions for {0}', c.path),
      message,
      icon: 'question',
      buttons: [
        { id: 'left', label: translate('Accept Left') },
        { id: 'right', label: translate('Accept Right') },
        { id: 'cancel', label: translate('Cancel'), primary: true },
      ],
    });
    if (!r || r.button === 'cancel') return 'CANCEL';
    await this.check([c]);
    this.choose(c, r.button === 'left');
    return r.button === 'left' ? 'LEFT' : 'RIGHT';
  }

  private choose(c: Change, yours: boolean) {
    const snapshot = this.snapshot(c);
    snapshot.choice = yours !== snapshot.reverse ? 'ours' : 'theirs';
  }

  /** Accept 'Yours' / Accept 'Theirs' (acceptForResolution). */
  async accept(keys: string[], yours: boolean) {
    if (this.busy) return;
    const generation = this.generation;
    const list = this.current().filter(c => keys.includes(changeKey(c)));
    const iterative: FileModel[] = [];
    const other: Change[] = [];
    this.setBusy(true);
    try {
      for (const c of list) {
        const fm = await this.prepareModel(c);
        if (fm) iterative.push(fm);
        else other.push(c);
      }
      if (iterative.some(fm => fm.file.saved || fm.model.contentModified || fm.model.resolvedCount() > 0)) {
        const d = this.description();
        const label = yours ? d.yours : d.theirs;
        const discardAndAccept = translate('Discard and Accept');
        const a = await vscode.window.showInformationMessage(
          translate('Overwrite Changes'),
          {
            modal: true,
            detail:
              iterative.length === 1
                ? translate('This file already contains merged changes. Accepting changes from ‘{0}’ will discard and overwrite them.', label)
                : translate('These files already contain merged changes. Accepting changes from ‘{0}’ will discard and overwrite them.', label),
          },
          discardAndAccept,
        );
        if (a !== discardAndAccept) return;
      }
      if (generation !== this.generation) return;
      await this.check(list);
      for (const c of other) this.choose(c, yours);
      for (const fm of iterative) {
        fm.file.checkUnchanged();
        fm.model.acceptRevisionForSide(yours ? 'left' : 'right');
        fm.model.takeEdits();
        fm.wasReviewed = true;
        this.save(fm);
      }
      this.status = '';
    } finally {
      this.setBusy(false);
    }
  }

  /** Revert Conflict Resolution (context menu): the files return to their original conflicted state. */
  async revertResolution(keys: string[]) {
    const n = keys.length;
    const revert = translate('Revert');
    const a = await vscode.window.showInformationMessage(
      translate('Confirm Revert'),
      {
        modal: true,
        detail:
          n === 1
            ? translate('All changes will be reverted. The file will return to its original conflicted state.')
            : translate('All changes will be reverted. The selected files will return to their original conflicted state.'),
      },
      revert,
    );
    if (a !== revert) return;
    for (const c of this.current().filter(x => keys.includes(changeKey(x)))) {
      const snapshot = this.snapshot(c);
      snapshot.choice = undefined;
      const fm = this.models.get(changeKey(c));
      if (!fm) continue;
      fm.file.restore();
      this.models.delete(changeKey(c));
    }
    this.status = '';
    this.pushRows();
  }

  /** "Resolve All Simple Conflicts": applies non-conflicting changes and resolves simple conflicts in every file. */
  async resolveAutomatically() {
    if (this.busy) return;
    this.resolvePressedOnce = true;
    this.status = '';
    this.setBusy(true);
    try {
      const files = this.current().filter(c => !this.row(c).resolved);
      let resolvedBefore = 0;
      for (const fm of this.models.values()) resolvedBefore += fm.model.resolvedCount();
      for (const c of files) {
        const fm = await this.prepareModel(c);
        if (!fm) continue;
        await this.check([c]);
        if (fm.model.resolveAllChangesAutomatically()) {
          fm.model.takeEdits();
          fm.wasReviewed = false;
          this.save(fm);
        }
      }
      let resolved = 0;
      let unresolved = 0;
      let filesWithUnresolved = 0;
      for (const fm of this.models.values()) {
        resolved += fm.model.resolvedCount();
        unresolved += fm.model.unresolved.length;
        if (fm.model.unresolved.length) filesWithUnresolved++;
      }
      const other = this.current().filter(c => !this.models.has(changeKey(c)) && !this.row(c).resolved).length;
      unresolved += other;
      filesWithUnresolved += other;
      const byAuto = resolved - resolvedBefore;
      const resolvedText = () => (byAuto === 1 ? translate('1 conflict resolved.') : translate('{0} conflicts resolved.', byAuto));
      const remainingText = () =>
        unresolved === 1
          ? translate('1 conflict in 1 file still requires attention')
          : filesWithUnresolved === 1
            ? translate('{0} conflicts in 1 file still require attention', unresolved)
            : translate('{0} conflicts in {1} files still require attention', unresolved, filesWithUnresolved);
      this.status =
        byAuto === 0
          ? translate('No conflicts were resolved automatically')
          : unresolved === 0
            ? translate('All conflicts were resolved automatically')
            : `${resolvedText()} ${remainingText()}`;
    } finally {
      this.setBusy(false);
    }
  }

  // ---------------------------------------------------------------- VS Code merge editor (optional)

  /** Opens the three-pane window, or VS Code's merge editor when `ideagittool.merge.useVsCodeMergeEditor` is set. */
  async openMergeEditor(c: Change) {
    return this.show(c.root, [changeKey(c)]);
  }

  private async openVsCodeMergeEditor(c: Change) {
    const repo = this.ctx.repos.get(c.root);
    const rev = this.reversed(repo);
    const d = this.description();
    const context = this.context(repo);
    const plain = (t: TitleParts | undefined) => t?.map(p => p.text).join('');
    const file = vscode.Uri.file(path.join(c.root, c.path));
    let initial = '';
    try {
      initial = fs.readFileSync(file.fsPath, 'utf8');
    } catch {
      // Deleted on one side: there is no work tree file yet.
    }
    this.pending.set(file.fsPath, { root: c.root, path: c.path, initial });
    try {
      await vscode.commands.executeCommand('_open.mergeEditor', {
        base: toGitUri(c.root, c.path, ':1'),
        input1: { uri: toGitUri(c.root, c.path, rev ? ':3' : ':2'), title: d.yours, description: plain(context?.left) ?? translate('Your version'), detail: c.path },
        input2: { uri: toGitUri(c.root, c.path, rev ? ':2' : ':3'), title: d.theirs, description: plain(context?.right) ?? translate('Changes from the other side'), detail: c.path },
        output: file,
      });
    } catch {
      await vscode.window.showTextDocument(file);
    }
  }

  private async onMergeEditorClosed(result: vscode.Uri) {
    const p = this.pending.get(result.fsPath);
    if (!p) return;
    const stillOpen = vscode.window.tabGroups.all.some(g => g.tabs.some(t => mergeResult(t.input)?.fsPath === result.fsPath));
    if (stillOpen) return;
    this.pending.delete(result.fsPath);
    const doc = vscode.workspace.textDocuments.find(d => d.uri.fsPath === result.fsPath);
    if (doc?.isDirty) return;
    let text: string;
    try {
      text = fs.readFileSync(result.fsPath, 'utf8');
    } catch {
      return;
    }
    if (text === p.initial || /^(<{7}|>{7})( |$)/m.test(text)) return;
    const repo = this.ctx.repos.get(p.root);
    if (!repo || !repo.status.conflicts.some(c => c.path === p.path)) return;
    const key = changeKey(p);
    const snapshot = this.snapshots.get(key);
    if (!snapshot) return;
    snapshot.file = new MergeSessionFile(result.fsPath);
    snapshot.choice = 'editor';
    this.models.delete(key);
    this.pushRows();
  }
}

/** Result file of a merge editor tab. The tab input type (TabInputTextMerge) is not in the minimum supported API. */
function mergeResult(input: unknown): vscode.Uri | undefined {
  const i = input as { base?: unknown; input1?: unknown; input2?: unknown; result?: unknown } | undefined;
  return i && i.base instanceof vscode.Uri && i.input1 instanceof vscode.Uri && i.result instanceof vscode.Uri ? i.result : undefined;
}
