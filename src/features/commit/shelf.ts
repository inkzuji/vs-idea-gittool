import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { translate } from '../../shared/l10n';
import { Repository } from '../../git/repository';
import { ShelfFileInfo, ShelfInfo } from '../../shared/commitProtocol';
import { Change } from '../../shared/types';
import { applyPatch, createPatch, PatchFile, rollbackChanges, splitPatch } from './gitOps';

function requireSection(sections: Map<string, string>, file: string): string {
  const section = sections.get(file);
  if (!section) throw new Error(translate('Missing patch section for {0}', file));
  return section;
}

// Validate the entire shelf before reverting work or rewriting even a single section.
function checkedSections(patch: string, files: PatchFile[]) {
  const sections = splitPatch(patch);
  for (const file of files) requireSection(sections, file.path);
  if (!files.length || sections.size !== files.length) throw new Error(translate('Patch does not match the shelved file list'));
  return sections;
}

interface StoredShelf {
  id: string;
  root: string;
  name: string;
  date: number;
  files: (PatchFile & { applied?: boolean })[];
  deleted?: boolean;
  /** Unshelving left conflicts: the entry stays active until `markResolved`. */
  conflicted?: boolean;
}

/**
 * The shelf: IntelliJ's ShelveChangesManager. Every shelved changelist is a binary patch
 * (`<storage>/shelf/<id>.patch`) plus metadata in `shelf.json`. Unversioned files are included.
 */
export class Shelf {
  private dir: string;
  private items: StoredShelf[] = [];
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;

  private failure?: Error;
  private indexText?: string;

  constructor(storage: vscode.Uri, custom = false) {
    this.dir = path.join(storage.fsPath, 'shelf');
    try {
      // Do not recreate a missing mount point under a saved custom path.
      if (custom) fs.accessSync(storage.fsPath, fs.constants.R_OK | fs.constants.W_OK);
      fs.mkdirSync(this.dir, { recursive: true });
      fs.accessSync(this.dir, fs.constants.R_OK | fs.constants.W_OK);
      const entries = fs.readdirSync(this.dir);
      if (!entries.includes('shelf.json') && !entries.some(name => name.endsWith('.patch'))) return;
      const index = path.join(this.dir, 'shelf.json');
      fs.accessSync(index, fs.constants.R_OK | fs.constants.W_OK);
      this.indexText = fs.readFileSync(index, 'utf8');
      const items: StoredShelf[] = JSON.parse(this.indexText);
      if (!Array.isArray(items) || items.some(item => !item || typeof item.id !== 'string' || !/^[\w-]+$/.test(item.id)
        || typeof item.root !== 'string' || typeof item.name !== 'string' || !Number.isFinite(item.date)
        || !Array.isArray(item.files) || item.files.some(f => !f || typeof f.path !== 'string' || typeof f.status !== 'string'))
        || new Set(items.map(item => item.id)).size !== items.length) {
        throw new Error(translate('Invalid shelf index'));
      }
      this.items = items;
    } catch (error) {
      this.failure = new Error(translate('Shelf unavailable at {0}. Choose Change Shelf Location… to reconnect or select another folder. {1}', this.dir, String(error)));
    }
  }

  get error() {
    return this.failure;
  }

  private checkStorage() {
    if (this.failure) throw this.failure;
    const index = path.join(this.dir, 'shelf.json');
    if (this.indexText === undefined ? fs.existsSync(index) : fs.readFileSync(index, 'utf8') !== this.indexText) {
      throw new Error(translate('The shelf index changed. Reload the window before continuing.'));
    }
  }

  /** Keep the old directory as a fallback. Publish the copied index only after verifying every patch. */
  async relocate(storage: vscode.Uri, persist: (path: string) => Thenable<void>) {
    const next = path.join(storage.fsPath, 'shelf');
    if (this.failure) {
      // Reconnect without migrating an unreadable source or writing an empty index over the destination.
      const recovered = new Shelf(storage, true);
      if (recovered.error) throw recovered.error;
      await persist(storage.fsPath);
      this.dir = next;
      this.items = recovered.items;
      this.indexText = recovered.indexText;
      this.failure = undefined;
      this.emitter.fire();
      return;
    }
    if (next === this.dir) return;
    this.checkStorage();
    const index = JSON.stringify(this.items, null, 1);
    const patches = this.items.map(item => {
      const patch = this.readPatch(item.id);
      checkedSections(patch, item.files);
      return { file: path.join(next, path.basename(this.patchFile(item.id))), patch };
    });
    fs.mkdirSync(next, { recursive: true });
    const destination = path.join(next, 'shelf.json');
    if (fs.existsSync(destination) && fs.readFileSync(destination, 'utf8') !== index) {
      throw new Error(translate('The destination contains a different shelf. Choose an empty folder.'));
    }
    const write = (file: string, contents: string) => {
      if (!fs.existsSync(file)) fs.writeFileSync(file, contents, { flag: 'wx' });
      if (fs.readFileSync(file, 'utf8') !== contents) throw new Error(translate('The destination contains a different shelf. Choose an empty folder.'));
    };
    for (const { file, patch } of patches) write(file, patch);
    write(destination, index);
    await persist(storage.fsPath);
    this.dir = next;
    this.indexText = index;
    this.emitter.fire();
  }

  private save() {
    this.checkStorage();
    const text = JSON.stringify(this.items, null, 1);
    fs.writeFileSync(path.join(this.dir, 'shelf.json'), text, { flag: this.indexText === undefined ? 'wx' : 'w' });
    this.indexText = text;
    this.emitter.fire();
  }

  private patchFile(id: string) {
    return path.join(this.dir, `${id}.patch`);
  }

  readPatch(id: string): string {
    try {
      return fs.readFileSync(this.patchFile(id), 'utf8');
    } catch {
      return '';
    }
  }

  list(): ShelfInfo[] {
    return [...this.items]
      .sort((a, b) => b.date - a.date)
      .map(s => ({
        id: s.id,
        root: s.root,
        name: s.name,
        date: s.date,
        deleted: s.deleted,
        files: s.files.map(f => ({ root: s.root, path: f.path, oldPath: f.oldPath, status: f.status, oldBlob: f.oldBlob, newBlob: f.newBlob }) satisfies ShelfFileInfo),
      }));
  }

  /** Whether unshelving left conflicts that were not resolved yet (the entry then stays active). */
  isConflicted(id: string) {
    return !!this.get(id)?.conflicted;
  }

  get(id: string) {
    return this.items.find(s => s.id === id);
  }

  /** Saves changes to the shelf; when `rollback`, reverts them in the work tree (Shelve Changes). */
  async shelve(repo: Repository, changes: Change[], name: string, rollback = true): Promise<StoredShelf> {
    this.checkStorage();
    const { patch, files, selected } = await createPatch(repo, changes);
    if (!files.length) throw new Error(translate('The selected changes affect only directories and no files, so they cannot be shelved'));
    checkedSections(patch, files);
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    fs.writeFileSync(this.patchFile(id), patch, { flag: 'wx' });
    const item: StoredShelf = { id, root: repo.root, name: name.trim() || translate('Shelved changes'), date: Math.floor(Date.now() / 1000), files };
    this.items.push(item);
    this.save();
    if (rollback) {
      await repo.batch(async () => {
        const saved = new Set(files.map(f => f.path));
        await rollbackChanges(repo, selected, true);
        for (const c of selected) {
          if (c.status !== '?' || !saved.has(c.path)) continue;
          await vscode.workspace.fs.delete(vscode.Uri.file(repo.absPath(c.path)), { useTrash: true, recursive: false });
        }
      });
    }
    return item;
  }

  /**
   * Applies shelved files to the work tree. `paths` limits the files (whole shelf otherwise).
   * Applied files are removed from the shelf when `removeApplied`; an empty shelf goes to Recently Deleted.
   * On conflicts the entry stays active (marked conflicted) until `markResolved`.
   */
  async unshelve(repo: Repository, id: string, paths: string[] | undefined, removeApplied: boolean): Promise<{ conflicts: boolean }> {
    this.checkStorage();
    const item = this.get(id);
    if (!item) throw new Error(translate('Shelved changeList {0} not found', id));
    const sections = checkedSections(this.readPatch(id), item.files);
    const files = item.files.filter(f => !paths || paths.includes(f.path));
    if (!files.length) throw new Error(translate('The patch is empty'));
    const patch = files.map(f => requireSection(sections, f.path)).join('');
    const result = await repo.batch(() => applyPatch(repo, patch, files));
    // A three-way apply can leave both clean and conflicted paths. Keep the original
    // patch intact until the user has reviewed the entire result, even on partial restore.
    if (result.conflicts) {
      if (item.deleted) this.restore([id]);
      item.conflicted = true;
      this.save();
      return result;
    }
    if (!removeApplied) return result;
    this.archiveApplied(item, files, patch, sections);
    return result;
  }

  /**
   * Completes an unshelve that had conflicts: once `paths` no longer conflict, the applied files go to
   * Recently Deleted exactly like a conflict-free unshelve would have done (`removeApplied`).
   */
  async markResolved(id: string, paths: string[] | undefined, removeApplied: boolean) {
    this.checkStorage();
    const item = this.get(id);
    if (!item || !item.conflicted) return;
    const sections = checkedSections(this.readPatch(id), item.files);
    const files = item.files.filter(f => !paths || paths.includes(f.path));
    if (!removeApplied) {
      item.conflicted = false;
      this.save();
      return;
    }
    this.archiveApplied(item, files, files.map(f => requireSection(sections, f.path)).join(''), sections);
  }

  /** Applied files leave the shelf: the whole entry goes to Recently Deleted, or only the applied part as a new "-a" entry. */
  private archiveApplied(item: StoredShelf, files: StoredShelf['files'], patch: string, sections: Map<string, string>) {
    const remaining = item.files.filter(f => !files.includes(f));
    if (remaining.length === 0) {
      item.deleted = true;
    } else {
      // Applied files move to a new entry in Recently Deleted, the rest stays.
      const appliedId = `${item.id}-a${Date.now().toString(36)}`;
      fs.writeFileSync(this.patchFile(appliedId), patch, { flag: 'wx' });
      this.items.push({ ...item, id: appliedId, files, deleted: true, conflicted: false });
      item.files = remaining;
      fs.writeFileSync(this.patchFile(item.id), remaining.map(f => requireSection(sections, f.path)).join(''));
    }
    item.conflicted = false;
    this.save();
  }

  rename(id: string, name: string) {
    this.checkStorage();
    const s = this.get(id);
    if (s) {
      s.name = name;
      this.save();
    }
  }

  /** Delete moves to Recently Deleted; deleting from Recently Deleted removes permanently. */
  delete(ids: string[], permanently = false) {
    this.checkStorage();
    for (const id of ids) {
      const s = this.get(id);
      if (!s) continue;
      if (s.deleted || permanently) {
        this.items = this.items.filter(x => x !== s);
        const file = this.patchFile(id);
        if (fs.existsSync(file)) void vscode.workspace.fs.delete(vscode.Uri.file(file), { useTrash: true, recursive: false }).then(undefined, error => {
          void vscode.window.showWarningMessage(String(error));
        });
      } else s.deleted = true;
    }
    this.save();
  }

  /** Removes files from a shelved changelist. */
  deleteFiles(id: string, paths: string[]) {
    this.checkStorage();
    const s = this.get(id);
    if (!s) return;
    const sections = checkedSections(this.readPatch(id), s.files);
    const remaining = s.files.filter(f => !paths.includes(f.path));
    if (!remaining.length) {
      this.delete([id]);
      return;
    }
    s.files = remaining;
    fs.writeFileSync(this.patchFile(id), s.files.map(f => requireSection(sections, f.path)).join(''));
    this.save();
  }

  restore(ids: string[]) {
    this.checkStorage();
    for (const id of ids) {
      const s = this.get(id);
      if (s) s.deleted = false;
    }
    this.save();
  }

  /** Permanently deletes all applied (Recently Deleted) shelves. */
  cleanDeleted() {
    this.delete(this.items.filter(s => s.deleted).map(s => s.id), true);
  }

  /** Patch text of some files of a shelf. */
  patchFor(id: string, paths?: string[]): string {
    const all = this.readPatch(id);
    if (!paths) return all;
    const sections = splitPatch(all);
    return paths.map(p => requireSection(sections, p)).join('');
  }

  /** Imports a patch file into the shelf. */
  importPatch(root: string, name: string, patch: string) {
    this.checkStorage();
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    fs.writeFileSync(this.patchFile(id), patch, { flag: 'wx' });
    const files: PatchFile[] = [];
    for (const [p, section] of splitPatch(patch)) {
      const status = /^new file mode/m.test(section) ? 'A' : /^deleted file mode/m.test(section) ? 'D' : /^rename from (.*)$/m.test(section) ? 'R' : 'M';
      const oldPath = /^rename from (.*)$/m.exec(section)?.[1];
      const idx = /^index ([0-9a-f]+)\.\.([0-9a-f]+)/m.exec(section);
      files.push({ path: p, oldPath, status, oldBlob: idx && !/^0+$/.test(idx[1]) ? idx[1] : undefined, newBlob: idx && !/^0+$/.test(idx[2]) ? idx[2] : undefined });
    }
    this.items.push({ id, root, name, date: Math.floor(Date.now() / 1000), files });
    this.save();
  }
}
