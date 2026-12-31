// Minimal stand-in for the vscode module so that host logic can run in node:test.
import { mkdtempSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
export class EventEmitter<T> {
  private listeners: ((e: T) => void)[] = [];
  event = (l: (e: T) => void) => {
    this.listeners.push(l);
    return { dispose: () => (this.listeners = this.listeners.filter(x => x !== l)) };
  };
  fire(e: T) {
    this.listeners.forEach(l => l(e));
  }
  dispose() {}
}
export const workspace = {
  fs: {
    async delete(uri: { fsPath: string }, options: { useTrash?: boolean; recursive?: boolean }) {
      if (!options.useTrash || options.recursive) throw new Error('Expected non-recursive trash');
      const trash = mkdtempSync(join(tmpdir(), 'ideagittool-test-trash-'));
      renameSync(uri.fsPath, join(trash, basename(uri.fsPath)));
    },
  },
  getConfiguration: () => ({ get: (_k: string, d: unknown) => d }),
  onDidChangeConfiguration: () => ({ dispose() {} }),
  createFileSystemWatcher: () => ({ onDidChange() {}, onDidCreate() {}, onDidDelete() {}, dispose() {} }),
  onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
  workspaceFolders: [],
};
export class RelativePattern {
  constructor(public base: unknown, public pattern: string) {}
}
export const Uri = { file: (p: string) => ({ fsPath: p, path: p, scheme: 'file' }), joinPath: (u: { fsPath: string }, ...p: string[]) => ({ fsPath: [u.fsPath, ...p].join('/') }) };
export const ProgressLocation = { Notification: 15, Window: 10 };
/** Where a panel opens. A dialog reads `Active` before it asks for its panel. */
export const ViewColumn = { Active: -1, Beside: -2, One: 1, Two: 2, Three: 3, Four: 4, Five: 5, Six: 6, Seven: 7, Eight: 8, Nine: 9 };
export const ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 };
export const authentication = { getSession: async () => undefined };
export const commands = { executeCommand: async (): Promise<unknown> => undefined };
export const ColorThemeKind = { Dark: 2, HighContrast: 3 };
export const languages = { registerCodeLensProvider: () => ({ dispose() {} }) };
export const window = {
  registerWebviewViewProvider: () => ({ dispose() {} }),
  registerFileDecorationProvider: () => ({ dispose() {} }),
  activeColorTheme: { kind: ColorThemeKind.Dark },
  onDidChangeActiveColorTheme: () => ({ dispose() {} }),
  showWarningMessage: async () => undefined,
  createOutputChannel: () => ({ appendLine() {}, show() {} }),
};
export const l10n = {
  bundle: undefined,
  t: (message: string, ...args: unknown[]) => message.replace(/\{(\d+)\}/g, (m, i) => (i < args.length ? String(args[i]) : m)),
};
export class FileSystemError extends Error {
  constructor(readonly code: string) { super(code); }
  static FileNotFound() { return new FileSystemError('FileNotFound'); }
  static NoPermissions() { return new FileSystemError('NoPermissions'); }
}
export class Disposable {
  constructor(private fn: () => void) {}
  dispose() {
    this.fn();
  }
}
