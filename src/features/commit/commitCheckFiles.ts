import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { git, splitNul } from '../../git/exec';
import { translate } from '../../shared/l10n';
import { Change } from '../../shared/types';

export interface FileChecks {
  reformat: boolean;
  optimizeImports: boolean;
  rearrange?: boolean;
  cleanup?: boolean;
  copyright?: boolean;
  dependencies?: boolean;
  analyze: boolean;
  todo: boolean;
}

function validatePath(file: string) {
  if (!file || path.isAbsolute(file) || file.split('/').some(part => !part || part === '.' || part === '..' || /^\.git$/i.test(part)) ||
    (path.sep === '\\' && /[\\:]/.test(file))) throw new Error(translate('Invalid path in commit selection: {0}', file));
}

/** Expand only selected, collapsed untracked directories. Never walk ignored files or embedded repositories. */
export async function selectedFiles(included: Change[], token: vscode.CancellationToken): Promise<Change[]> {
  const files = new Map<string, Change>();
  for (const c of included) {
    if (token.isCancellationRequested) break;
    if (c.binary || ['!', 'D', 'U'].includes(c.status) || c.workTree === 'D') continue;
    if (c.status === '?' && c.path.endsWith('/')) {
      validatePath(c.path.slice(0, -1));
      const { stdout } = await git(['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--', c.path],
        { cwd: c.root, quiet: true, token });
      for (const file of splitNul(stdout)) {
        if (!file.startsWith(c.path) || file.endsWith('/')) continue;
        validatePath(file);
        files.set(path.join(c.root, file), { ...c, path: file });
      }
    } else {
      validatePath(c.path);
      files.set(path.join(c.root, c.path), { ...c });
    }
  }
  return [...files.values()];
}

/** Reject aliases to unselected files, including links in parent directories and hard links. */
async function regularFile(c: Change, file: string, writing: boolean) {
  const stat = await fs.lstat(file);
  if (!stat.isFile()) return false;
  if (writing && stat.nlink > 1) throw new Error(translate('Cannot safely edit a file with multiple hard links.'));
  if (await fs.realpath(file) !== path.join(await fs.realpath(c.root), c.path)) throw new Error(translate('The selected file is reached through a symbolic link.'));
  if (stat.size > 5 * 1024 * 1024) throw new Error(translate('File exceeds the 5 MB commit check limit.'));
  return true;
}

const organizeKind = 'source.organizeImports';
async function sourceEdits(doc: vscode.TextDocument, api: typeof vscode, kind = organizeKind): Promise<vscode.TextEdit[]> {
  const range = new api.Range(doc.positionAt(0), doc.lineAt(doc.lineCount - 1).range.end);
  const actions = await api.commands.executeCommand<(vscode.CodeAction | vscode.Command)[]>(
    'vscode.executeCodeActionProvider', doc.uri, range, kind, 10);
  for (const action of actions ?? []) {
    if (!('kind' in action) || action.disabled || !action.kind ||
      !(action.kind.value === kind || action.kind.value.startsWith(kind + '.')) || !action.edit) continue;
    const entries = action.edit.entries();
    if (entries.some(([uri]) => uri.toString() !== doc.uri.toString())) {
      if (kind !== organizeKind) throw new Error(translate('The action {0} would edit another file.', kind));
      throw new Error(translate('Organizing imports would edit another file. No import edits were applied.'));
    }
    // Never apply the provider's WorkspaceEdit directly. It can contain resource operations or a follow-up command.
    return entries.flatMap(([, edits]) => edits);
  }
  if (kind !== organizeKind && !actions?.length) throw new Error(translate('No file-local action available for {0}.', kind));
  return [];
}

async function formatEdits(doc: vscode.TextDocument, api: typeof vscode) {
  const editor = api.workspace.getConfiguration('editor', doc);
  const size = editor.get<number | string>('tabSize');
  return api.commands.executeCommand<vscode.TextEdit[]>('vscode.executeFormatDocumentProvider', doc.uri, {
    tabSize: typeof size === 'number' ? size : 4,
    insertSpaces: editor.get('insertSpaces') !== false,
  });
}

async function editFile(c: Change, doc: vscode.TextDocument, provider: typeof sourceEdits, token: vscode.CancellationToken, api: typeof vscode) {
  if (doc.isDirty) throw new Error(translate('Save unsaved changes before running commit checks.'));
  const version = doc.version;
  const edits = await provider(doc, api);
  if (!edits?.length || token.isCancellationRequested) return;
  if (!await regularFile(c, doc.uri.fsPath, true) || doc.isClosed || doc.isDirty || doc.version !== version || !api.workspace.isTrusted) {
    throw new Error(translate('The document changed during commit checks.'));
  }
  const edit = new api.WorkspaceEdit();
  for (const change of edits) {
    if (typeof change.newText !== 'string') throw new Error(translate('Unsupported text edit.'));
    edit.replace(doc.uri, change.range, change.newText);
  }
  if (token.isCancellationRequested) return;
  if (!await api.workspace.applyEdit(edit)) throw new Error(translate('Could not apply the proposed edits.'));
  // applyEdit bumps the version exactly once per document; anything else means the edit did not land as proposed.
  if (doc.version !== version + 1) throw new Error(translate('The document changed during commit checks.'));
  if (doc.isDirty && (!await doc.save() || doc.isDirty)) {
    throw new Error(translate('Could not safely save the document. Review unsaved changes before committing.'));
  }
}

/** Match occurrences as a multiset, so moving a TODO does not make it new and duplicates still count. */
export function newTodoLines(before: string, after: string, pattern = /\bTODO\b.*/i): number[] {
  const existing = new Map<string, number>();
  const key = (line: string) => line.match(pattern)?.[0].trim();
  for (const line of before.split(/\r\n?|\n/)) {
    const text = key(line);
    if (text) existing.set(text, (existing.get(text) ?? 0) + 1);
  }
  const lines: number[] = [];
  after.split(/\r\n?|\n/).forEach((line, i) => {
    const text = key(line);
    if (!text) return;
    const count = existing.get(text) ?? 0;
    if (count) existing.set(text, count - 1);
    else lines.push(i + 1);
  });
  return lines;
}

export function needsBaseline(c: Change) {
  return c.status !== '?' && c.status !== 'A' && c.status !== 'C';
}

export async function checkFiles(files: Change[], checks: FileChecks, bases: Map<string, string>, token: vscode.CancellationToken, api = vscode): Promise<string[]> {
  const problems: string[] = [];
  const writing = !!(checks.optimizeImports || checks.reformat || checks.rearrange || checks.cleanup || checks.copyright);
  const config = api.workspace.getConfiguration('ideagittool.commit.checks');
  const severity = config.get('severity', 'error') as string;
  const minimum = severity === 'warning' ? api.DiagnosticSeverity.Warning : severity === 'information' ? api.DiagnosticSeverity.Information : api.DiagnosticSeverity.Error;
  const todo = checks.todo ? new RegExp(config.get<string>('todoPattern', '\\bTODO\\b.*'), 'i') : undefined;
  const actions = [
    checks.rearrange && 'source.rearrange',
    checks.cleanup && 'source.fixAll',
    checks.copyright && 'source.updateCopyright',
  ].filter((kind): kind is string => !!kind);
  const documents: vscode.Uri[] = [];
  for (const c of files) {
    if (token.isCancellationRequested) break;
    const file = path.join(c.root, c.path);
    try {
      if (!await regularFile(c, file, writing)) continue;
      const contents = await fs.readFile(file);
      if (contents.includes(0)) continue;
      const uri = api.Uri.file(file);
      const manifest = checks.dependencies && /^(package(-lock)?\.json|pyproject\.toml|requirements[^/]*\.txt|Pipfile(\.lock)?|poetry\.lock)$/i.test(path.basename(file));
      if (writing || checks.analyze || manifest) {
        const doc = await api.workspace.openTextDocument(uri);
        if (doc.uri.toString() !== uri.toString()) throw new Error(translate('The document does not match the selected file.'));
        if (checks.optimizeImports) await editFile(c, doc, sourceEdits, token, api);
        for (const kind of actions) {
          if (token.isCancellationRequested) break;
          await editFile(c, doc, (document, vscodeApi) => sourceEdits(document, vscodeApi, kind), token, api);
        }
        if (checks.reformat && !token.isCancellationRequested) await editFile(c, doc, formatEdits, token, api);
        if (checks.analyze || manifest) documents.push(uri);
      }
      if (todo && !token.isCancellationRequested) {
        const text = writing ? await fs.readFile(file, 'utf8') : contents.toString('utf8');
        if (!todo.test(text)) continue;
        const base = bases.get(c.root) ?? 'HEAD';
        const before = needsBaseline(c) ? (await git(['cat-file', 'blob', `${base}:${c.oldPath ?? c.path}`], { cwd: c.root, quiet: true, token })).stdout : '';
        for (const line of newTodoLines(before, text, todo)) problems.push(translate('{0}:{1}: New TODO', file, line));
      }
    } catch (e) {
      problems.push(translate('{0}: {1}', file, e instanceof Error ? e.message : String(e)));
    }
  }
  // Read a snapshot of published diagnostics. VS Code has no command that waits for every language server.
  for (const uri of documents) {
    for (const d of api.languages.getDiagnostics(uri)) {
      const dependency = checks.dependencies && /malicious|malware|vulnerab|恶意依赖|漏洞/i.test(d.message);
      if ((checks.analyze && d.severity <= minimum) || dependency) {
        problems.push(translate('{0}:{1}:{2}: {3}', uri.fsPath, d.range.start.line + 1, d.range.start.character + 1, d.message));
      }
    }
  }
  return problems;
}
