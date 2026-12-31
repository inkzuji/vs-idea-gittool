import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { Change } from '../src/shared/types';
import { checkFiles, newTodoLines, selectedFiles } from '../src/features/commit/commitCheckFiles';
import { pickCheckTask, runCheckTask } from '../src/features/commit/commitCheckTask';
import { configureCommitChecks, runAfterCommitChecks, runCommitChecks, setCommitCheckApi } from '../src/features/commit/commitChecks';

// ---- A scriptable VS Code surface -----------------------------------------------------------------------------

class CancellationToken {
  isCancellationRequested = false;
  private listeners: (() => void)[] = [];
  onCancellationRequested(l: () => void) {
    this.listeners.push(l);
    return { dispose: () => (this.listeners = this.listeners.filter(x => x !== l)) };
  }
  cancel() {
    this.isCancellationRequested = true;
    this.listeners.forEach(l => l());
  }
}
class CancellationError extends Error { constructor() { super('cancelled'); } }
class Range {
  constructor(readonly start: { line: number; character: number }, readonly end: { line: number; character: number }) {}
}
const pos = (line: number, character = 0) => ({ line, character });
class TextEdit {
  constructor(readonly range: Range, readonly newText: string) {}
}
class Uri {
  constructor(readonly fsPath: string) {}
  static file(p: string) { return new Uri(p); }
  toString() { return `file://${this.fsPath}`; }
}
const severity = { Error: 0, Warning: 1, Information: 2, Hint: 3 };
class WorkspaceEdit {
  replaces: [Uri, Range, string][] = [];
  replace(uri: Uri, range: Range, newText: string) { this.replaces.push([uri, range, newText]); }
}
const ProgressLocation = { Notification: 15, Window: 10 };
const ConfigurationTarget = { Global: 1, Workspace: 2 };

interface FakeTask { name: string; source: string; scope: unknown; detail?: string; isBackground?: boolean }
interface FakeExecution { task: FakeTask; terminated: boolean; terminate(): void }
type ProcessEnd = { execution: FakeExecution; exitCode: number | undefined };
type TaskEnd = { execution: FakeExecution };

interface Script {
  /** Documents by path: `{ dirty }` marks an unsaved document, `{ closed }` a closed one. */
  documents?: Record<string, { dirty?: boolean; closed?: boolean }>;
  format?(uri: Uri): TextEdit[];
  organize?(uri: Uri): { kind: { value: string }; disabled?: boolean; edit: { entries: () => [Uri, TextEdit[]][] } }[];
  diagnostics?: Record<string, { range: Range; message: string; severity: number }[]>;
  applyEditResult?: boolean;
  saveResult?: boolean;
  trusted?: boolean;
  /** Exit codes of the tasks executeTask starts, in order; `undefined` ends without an exit code. */
  exitCodes?: (number | undefined)[];
  running?: FakeExecution[];
  cancelBeforeRun?: boolean;
}

/** A complete stand-in for the VS Code members the commit checks use, recording every interaction. */
function fakeVscode(script: Script = {}) {
  const calls: string[] = [];
  const applied: WorkspaceEdit[] = [];
  const saved: string[] = [];
  const executions: FakeExecution[] = [];
  const processListeners: ((e: ProcessEnd) => void)[] = [];
  const endList: ((e: TaskEnd) => void)[] = [];
  const warnings: { message: string; detail?: string; modal?: boolean; buttons: string[] }[] = [];
  const picks: { label: string; picked?: boolean }[][] = [];
  const shown: { content?: string; uri?: Uri }[] = [];
  const settings: Record<string, unknown> = {};
  const answers = { warning: [] as (string | undefined)[], quickPick: undefined as unknown };

  const documents = script.documents ?? {};
  const docs = new Map<string, ReturnType<typeof docFor>>();
  function docFor(uri: Uri): { uri: Uri; version: number; isDirty: boolean; isClosed: boolean; languageId: string; lineCount: number; lineAt(i: number): { range: Range }; positionAt(o: number): { line: number; character: number }; getText(): string; save(): Promise<boolean> } {
    const state = documents[uri.fsPath] ?? {};
    const content = state.closed ? '' : readFileSync(uri.fsPath, 'utf8');
    const lines = content.split('\n');
    const doc = {
      uri, version: 1, isDirty: !!state.dirty, isClosed: !!state.closed, languageId: 'plaintext', lineCount: lines.length,
      lineAt: (i: number) => ({ range: new Range(pos(i), pos(i, lines[i].length)) }),
      positionAt: (offset: number) => { const before = content.slice(0, offset); return pos(before.split('\n').length - 1, offset - before.lastIndexOf('\n') - 1); },
      getText: () => content,
      save: async () => { saved.push(uri.fsPath); doc.isDirty = false; return script.saveResult !== false; },
    };
    return doc;
  }
  const document = (uri: Uri) => {
    let doc = docs.get(uri.fsPath);
    if (!doc) docs.set(uri.fsPath, doc = docFor(uri));
    return doc;
  };
  // Like VS Code: one applyEdit bumps every touched document exactly once and marks it dirty.
  const applyEdit = async (edit: WorkspaceEdit) => {
    calls.push('applyEdit'); applied.push(edit);
    if (script.applyEditResult === false) return false;
    for (const uri of new Set(edit.replaces.map(r => r[0].fsPath))) { const doc = docs.get(uri); if (doc) { doc.version++; doc.isDirty = true; } }
    return true;
  };

  const api = {
    Uri, Range, TextEdit, WorkspaceEdit, ProgressLocation, ConfigurationTarget, CancellationError, DiagnosticSeverity: severity,
    workspace: {
      isTrusted: script.trusted !== false,
      getConfiguration: (section: string) => ({
        get: (key: string, d: unknown) => (section === 'ideagittool.commit.checks' && key in settings ? settings[key] : d),
        update: async (key: string, value: unknown) => { calls.push(`update:${key}=${value}`); settings[key] = value; },
      }),
      getWorkspaceFolder: (uri: Uri) => ({ uri, name: uri.fsPath }),
      openTextDocument: async (what: Uri | { content?: string }) => {
        if (!(what instanceof Uri)) { shown.push(what); return { uri: new Uri('/untitled') }; }
        calls.push(`open:${what.fsPath}`);
        return document(what);
      },
      applyEdit,
    },
    window: {
      showWarningMessage: async (message: string, options?: { modal?: boolean; detail?: string }, ...buttons: string[]) => {
        const opts = typeof options === 'object' ? options : {};
        warnings.push({ message, detail: opts.detail, modal: opts.modal, buttons: typeof options === 'object' ? buttons : [options as string, ...buttons] });
        return answers.warning.shift();
      },
      showQuickPick: async (items: { label: string; picked?: boolean }[]) => { picks.push(items); return answers.quickPick; },
      showTextDocument: async (doc: unknown) => { shown.push(doc as { uri?: Uri }); },
      withProgress: <T>(_o: unknown, fn: (p: { report(): void }, token: CancellationToken) => Promise<T>) => fn({ report() {} }, new CancellationToken()),
    },
    commands: {
      executeCommand: async (id: string, uri: Uri) => {
        calls.push(`cmd:${id}`);
        if (id === 'vscode.executeFormatDocumentProvider') return script.format ? script.format(uri) : [];
        if (id === 'vscode.executeCodeActionProvider') return script.organize ? script.organize(uri) ?? [] : [];
        return undefined;
      },
    },
    languages: { getDiagnostics: (uri: Uri) => { calls.push(`diag:${uri.fsPath}`); return script.diagnostics?.[uri.fsPath] ?? []; } },
    tasks: {
      fetchTasks: async () => [],
      get taskExecutions() { return script.running ?? []; },
      onDidEndTaskProcess: (l: (e: ProcessEnd) => void) => { processListeners.push(l); return { dispose() {} }; },
      onDidEndTask: (l: (e: TaskEnd) => void) => { endList.push(l); return { dispose() {} }; },
      executeTask: async (task: FakeTask) => {
        // Like VS Code: a task that is already running is not started again; its execution is returned.
        const active = (script.running ?? []).find(e => e.task.name === task.name);
        if (active) return active;
        const execution: FakeExecution = {
          task, terminated: false,
          terminate() { this.terminated = true; setTimeout(() => endList.forEach(l => l({ execution })), 0); },
        };
        executions.push(execution);
        const code = (script.exitCodes ?? [0]).shift();
        setTimeout(() => {
          if (!execution.terminated) processListeners.forEach(l => l({ execution, exitCode: code }));
          endList.forEach(l => l({ execution }));
        }, 5);
        return execution;
      },
    },
  };
  return { api: api as unknown as typeof vscode, calls, applied, saved, executions, warnings, picks, shown, settings, answers };
}

function useApi(t: TestContext, script: Script = {}) {
  const fake = fakeVscode(script);
  setCommitCheckApi(fake.api);
  t.after(() => setCommitCheckApi(vscode));
  return fake;
}

// ---- fixtures --------------------------------------------------------------------------------------------------

interface Repo { root: string; git: (...a: string[]) => string; write(file: string, text: string): void; read(file: string): string }
function repo(t: TestContext, prefix = 'igt-checks-'): Repo {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const root = join(dir, 'repo');
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.org');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  const write = (file: string, text: string) => {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  const read = (file: string) => readFileSync(join(root, file), 'utf8');
  return { root, git, write, read, dir };
}
const change = (root: string, path: string, status: Change['status'], extra: Partial<Change> = {}): Change => ({ root, path, status, ...extra });
const token = () => new CancellationToken();
const noBase = new Map<string, string>();
const only = (name: 'reformat' | 'optimizeImports' | 'analyze' | 'todo'): Parameters<typeof checkFiles>[1] =>
  ({ reformat: name === 'reformat', optimizeImports: name === 'optimizeImports', analyze: name === 'analyze', todo: name === 'todo' });
const wholeFile = (text: string): TextEdit[] => [new TextEdit(new Range(pos(0), pos(0, 1)), `${text}\n`)];
const organizeAction = (uri: Uri, edits: TextEdit[], kind = 'source.organizeImports') => ({ kind: { value: kind }, edit: { entries: () => [[uri, edits]] } });

// ---- selectedFiles ---------------------------------------------------------------------------------------------

test('selectedFiles skips deleted, conflicted and binary files and expands only the selected untracked directory', async t => {
  const r = repo(t);
  r.write('keep.txt', 'base\n');
  r.git('add', '.');
  r.git('commit', '-qm', 'base');
  r.write('.gitignore', 'ignored/\n');
  r.write('new/dir/a.ts', 'a\n');
  r.write('new/dir/b.ts', 'b\n');
  r.write('new/ignored/x.ts', 'x\n');
  r.write('other/c.ts', 'c\n');
  const included = [
    change(r.root, 'keep.txt', 'D'),
    change(r.root, 'conflict.txt', 'U'),
    change(r.root, 'bin.png', 'M', { binary: true }),
    change(r.root, 'staged-only.txt', 'M', { workTree: 'D' }),
    change(r.root, 'new/', '?'),
    change(r.root, 'other/c.ts', 'M'),
  ];
  const files = await selectedFiles(included, token());
  assert.deepEqual(files.map(f => f.path).sort(), ['new/dir/a.ts', 'new/dir/b.ts', 'other/c.ts']);
  assert.ok(!files.some(f => f.path.includes('ignored')), 'ignored files inside an untracked directory are not expanded');
  for (const bad of ['../x.ts', '/abs/x.ts', '.git/config', 'a//b.ts', './a.ts', 'new/dir/../dir/a.ts']) {
    await assert.rejects(selectedFiles([change(r.root, bad, 'M')], token()), /Invalid path in commit selection/, bad);
  }
  symlinkSync(join(r.root, 'new', 'dir'), join(r.root, 'linkdir'));
  const [link] = await selectedFiles([change(r.root, 'linkdir/a.ts', '?')], token());
  assert.equal(link.path, 'linkdir/a.ts');
});

// ---- newTodoLines ----------------------------------------------------------------------------------------------

test('newTodoLines reports only TODOs that are new, matched as a multiset from the TODO keyword to the end of the line', () => {
  const before = '// TODO: keep\nconst a = 1; // TODO keep\ncode();\n// TODO: dup\n';
  const after = '// TODO: keep\nconst a = 1; // TODO keep\ncode(); // TODO: new\n// TODO: dup\n// TODO: dup\n// TODO: moved first\n';
  assert.deepEqual(newTodoLines(before, after), [3, 5, 6], 'the kept and moved TODOs match; the extra dup and the new ones count');
  // The keyword is case-insensitive; the comment text after it is compared as written, like IDEA's TODO filter.
  assert.deepEqual(newTodoLines('// todo keep\n', '// TODO keep\n'), [1]);
  assert.deepEqual(newTodoLines('', 'no todos here\n'), []);
  assert.deepEqual(newTodoLines('TODO: a\r\nTODO: a\r\n', 'TODO: a\n'), [], 'one removed, one kept');
  assert.deepEqual(newTodoLines('a\n', 'TODO: a\n'), [1]);
});

// ---- checkFiles ------------------------------------------------------------------------------------------------

test('checkFiles reports new TODO lines against HEAD (renames via the old path), skips old ones, and honors a frozen base', async t => {
  const r = repo(t);
  r.write('a.ts', '// TODO: old\nconst one = 1;\n');
  r.write('renamed-old.ts', '// TODO: carried\n');
  r.git('add', '.');
  r.git('commit', '-qm', 'base');
  const base = r.git('rev-parse', 'HEAD');
  // Working tree before the commit: an added TODO, a rename with an added TODO, and an added file.
  r.write('a.ts', '// TODO: old\nconst one = 1;\n// TODO: added\n');
  r.git('mv', 'renamed-old.ts', 'renamed-new.ts');
  r.write('renamed-new.ts', '// TODO: carried\n// TODO: new after rename\n');
  r.write('brand-new.ts', '// TODO: fresh\n');
  r.git('add', 'brand-new.ts');
  const files = [
    change(r.root, 'a.ts', 'M'),
    change(r.root, 'renamed-new.ts', 'R', { oldPath: 'renamed-old.ts' }),
    change(r.root, 'brand-new.ts', 'A'),
  ];
  const f = fakeVscode();
  const a = join(r.root, 'a.ts'), renamed = join(r.root, 'renamed-new.ts'), fresh = join(r.root, 'brand-new.ts');
  assert.deepEqual(await checkFiles(files, only('todo'), new Map(), token(), f.api), [
    `${a}:3: New TODO`,
    `${renamed}:2: New TODO`,
    `${fresh}:1: New TODO`,
  ]);
  assert.deepEqual(await checkFiles(files, only('todo'), new Map([[r.root, base]]), token(), f.api), [
    `${a}:3: New TODO`,
    `${renamed}:2: New TODO`,
    `${fresh}:1: New TODO`,
  ], 'an explicit base equal to HEAD gives the same result');
  // After the commit HEAD contains everything, but a base frozen before the commit still sees the new TODOs.
  r.git('add', '.');
  r.git('commit', '-qm', 'second');
  assert.deepEqual(await checkFiles(files, only('todo'), new Map([[r.root, base]]), token(), f.api), [
    `${a}:3: New TODO`,
    `${renamed}:2: New TODO`,
    `${fresh}:1: New TODO`,
  ], 'the frozen base resolves the old path before the rename');
  assert.ok(!f.calls.some(c => c.startsWith('open:')), 'TODO checks never open documents');
  assert.equal(f.applied.length, 0);
});

test('checkFiles reports only error diagnostics with line and column, and never asks about unselected files', async t => {
  const r = repo(t);
  r.write('a.ts', 'a\n');
  r.write('b.ts', 'b\n');
  const a = join(r.root, 'a.ts'), b = join(r.root, 'b.ts');
  const f = fakeVscode({ diagnostics: {
    [a]: [
      { range: new Range(pos(2, 3), pos(2, 5)), message: 'cannot find x', severity: severity.Error },
      { range: new Range(pos(0, 0), pos(0, 1)), message: 'unused', severity: severity.Warning },
    ],
    [b]: [{ range: new Range(pos(0, 0), pos(0, 1)), message: 'error in an unselected file', severity: severity.Error }],
  } });
  assert.deepEqual(await checkFiles([change(r.root, 'a.ts', 'M')], only('analyze'), noBase, token(), f.api), [`${a}:3:4: cannot find x`]);
  assert.deepEqual(f.calls, [`open:${a}`, `diag:${a}`]);
});

test('checkFiles formats only selected files, applies the edits to that document and saves it', async t => {
  const r = repo(t);
  r.write('a.ts', 'a\n');
  r.write('b.ts', 'b\n');
  const a = join(r.root, 'a.ts');
  const f = fakeVscode({ format: uri => wholeFile(uri.fsPath.endsWith('a.ts') ? 'formatted' : 'WRONG') });
  assert.deepEqual(await checkFiles([change(r.root, 'a.ts', 'M')], only('reformat'), noBase, token(), f.api), []);
  assert.deepEqual(f.calls, [`open:${a}`, 'cmd:vscode.executeFormatDocumentProvider', 'applyEdit']);
  assert.equal(f.applied.length, 1);
  assert.equal(f.applied[0].replaces.length, 1);
  assert.equal(f.applied[0].replaces[0][0].fsPath, a);
  assert.equal(f.applied[0].replaces[0][2], 'formatted\n');
  assert.equal(r.read('b.ts'), 'b\n', 'the unselected file is untouched');
});

test('checkFiles refuses dirty documents, edits to other files, symbolic links and hard links without writing', async t => {
  const r = repo(t);
  r.write('a.ts', 'a\n');
  r.write('b.ts', 'b\n');
  r.write('target.ts', 't\n');
  symlinkSync(join(r.root, 'target.ts'), join(r.root, 'link.ts'));
  linkSync(join(r.root, 'target.ts'), join(r.root, 'hard.ts'));
  const a = join(r.root, 'a.ts'), b = join(r.root, 'b.ts');
  const same = (uri: Uri) => [organizeAction(uri, wholeFile('organized'))];

  const dirty = fakeVscode({ documents: { [a]: { dirty: true } }, organize: same });
  assert.deepEqual(await checkFiles([change(r.root, 'a.ts', 'M')], only('optimizeImports'), noBase, token(), dirty.api),
    [`${a}: Save unsaved changes before running commit checks.`]);
  assert.equal(dirty.applied.length, 0);

  const other = fakeVscode({ organize: () => [organizeAction(new Uri(b), wholeFile('x'))] });
  assert.deepEqual(await checkFiles([change(r.root, 'a.ts', 'M')], only('optimizeImports'), noBase, token(), other.api),
    [`${a}: Organizing imports would edit another file. No import edits were applied.`]);
  assert.equal(other.applied.length, 0);

  const links = fakeVscode({ organize: same });
  assert.deepEqual(await checkFiles([change(r.root, 'link.ts', 'M')], only('optimizeImports'), noBase, token(), links.api), [],
    'a symbolic link is not a regular file and is skipped');
  assert.deepEqual(await checkFiles([change(r.root, 'hard.ts', 'M')], only('optimizeImports'), noBase, token(), links.api),
    [`${join(r.root, 'hard.ts')}: Cannot safely edit a file with multiple hard links.`]);
  assert.equal(links.applied.length, 0);

  const refused = fakeVscode({ organize: same, applyEditResult: false });
  assert.deepEqual(await checkFiles([change(r.root, 'a.ts', 'M')], only('optimizeImports'), noBase, token(), refused.api),
    [`${a}: Could not apply the proposed edits.`]);
  assert.equal(refused.saved.length, 0);

  const closed = fakeVscode({ organize: same, documents: { [a]: { closed: true } } });
  assert.deepEqual(await checkFiles([change(r.root, 'a.ts', 'M')], only('optimizeImports'), noBase, token(), closed.api),
    [`${a}: The document changed during commit checks.`], 'a document closed during the check is not edited');
  assert.equal(closed.applied.length, 0);

  // Provider actions that are disabled or of another kind are ignored; the organizeImports sub-kind is accepted.
  const kinds = fakeVscode({ organize: uri => [
    { kind: { value: 'source.organizeImports' }, disabled: true, edit: { entries: () => [[uri, wholeFile('disabled')]] } },
    { kind: { value: 'source.fixAll' }, edit: { entries: () => [[uri, wholeFile('fixall')]] } },
    { command: { title: 'x', command: 'y' } },
    organizeAction(uri, wholeFile('sub-kind'), 'source.organizeImports.ts'),
  ] });
  assert.deepEqual(await checkFiles([change(r.root, 'a.ts', 'M')], only('optimizeImports'), noBase, token(), kinds.api), []);
  assert.equal(kinds.applied[0].replaces[0][2], 'sub-kind\n');

  // Read-only checks accept hard links: nothing is written.
  const readOnly = fakeVscode();
  assert.deepEqual(await checkFiles([change(r.root, 'hard.ts', 'M')], only('analyze'), noBase, token(), readOnly.api), []);
  assert.equal(r.read('a.ts'), 'a\n');
  assert.equal(r.read('b.ts'), 'b\n');
});

// ---- tasks -----------------------------------------------------------------------------------------------------

test('runCheckTask passes on exit code 0, reports failures and missing exit codes, terminates on cancel, refuses duplicates', async () => {
  const ok = fakeVscode({ exitCodes: [0] });
  await runCheckTask({ name: 'lint', source: 'npm', scope: 1 } as unknown as vscode.Task, token(), ok.api);
  assert.equal(ok.executions.length, 1);

  const fail = fakeVscode({ exitCodes: [2] });
  await assert.rejects(runCheckTask({ name: 'lint', source: 'npm', scope: 1 } as unknown as vscode.Task, token(), fail.api),
    /Task "lint" failed with exit code 2\. Check its terminal output\./);

  const none = fakeVscode({ exitCodes: [undefined] });
  await assert.rejects(runCheckTask({ name: 'build', source: 'npm', scope: 1 } as unknown as vscode.Task, token(), none.api),
    /Task "build" ended without an exit code/);

  const cancelled = fakeVscode({ exitCodes: [0] });
  const cts = new CancellationToken();
  const running = runCheckTask({ name: 'long', source: 'npm', scope: 1 } as unknown as vscode.Task, cts, cancelled.api);
  await new Promise(r => setTimeout(r, 1));
  cts.cancel();
  await running;
  assert.equal(cancelled.executions[0].terminated, true, 'a cancelled check terminates the task');

  const already: FakeExecution = { task: { name: 'x', source: 'npm', scope: 1 }, terminated: false, terminate() {} };
  const dup = fakeVscode({ running: [already], exitCodes: [0] });
  await assert.rejects(runCheckTask({ name: 'x', source: 'npm', scope: 1 } as unknown as vscode.Task, token(), dup.api), /Task "x" is already running\./);

  const untrusted = fakeVscode({ trusted: false });
  await assert.rejects(runCheckTask({ name: 'x', source: 'npm', scope: 1 } as unknown as vscode.Task, token(), untrusted.api), /trusted workspace/);
});

test('pickCheckTask refuses untrusted workspaces, offers only foreground tasks of the repositories, and Escape cancels', async t => {
  const untrusted = useApi(t, { trusted: false });
  await assert.rejects(pickCheckTask(['/repo'], untrusted.api), /trusted workspace/);

  const f = useApi(t);
  const folder = new Uri('/repo');
  const fetchTasks = async () => [
    { name: 'watch', source: 'npm', scope: 1, isBackground: true },
    { name: 'other repo', source: 'npm', scope: { uri: new Uri('/elsewhere'), name: 'elsewhere' } },
    { name: 'global', source: 'npm', scope: 1 },
    { name: 'mine', source: 'npm', scope: { uri: folder, name: '/repo' }, detail: 'npm run check' },
  ];
  Object.assign(f.api.tasks, { fetchTasks });
  Object.assign(f.api.tasks, { fetchTasks: async () => (await fetchTasks()).filter(task => task.scope !== 1) });
  await assert.rejects(pickCheckTask(['/nowhere'], f.api), /No foreground tasks were found/);
  Object.assign(f.api.tasks, { fetchTasks });
  f.answers.quickPick = undefined;
  assert.equal(await pickCheckTask(['/repo'], f.api), undefined, 'Escape cancels');
  assert.deepEqual(f.picks[0].map(i => i.label), ['global', 'mine']);
  const mine = (await fetchTasks())[3];
  f.answers.quickPick = { task: mine };
  assert.equal(await pickCheckTask(['/repo'], f.api), mine);
});

// ---- runCommitChecks -------------------------------------------------------------------------------------------

test('all checks off: the commit proceeds without any prompt or file access', async t => {
  const f = useApi(t);
  assert.equal(await runCommitChecks([change('/r', 'a.ts', 'M')], false), true);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.warnings, []);
});

test('analyze: errors block with details; Cancel stops, Rerun re-runs, Commit Anyway continues, push changes the buttons', async t => {
  const r = repo(t);
  r.write('a.ts', 'a\n');
  const a = join(r.root, 'a.ts');
  let errors = [{ range: new Range(pos(0, 0), pos(0, 1)), message: 'boom', severity: severity.Error }];
  const f = useApi(t, { diagnostics: {} });
  f.settings.analyze = true;
  Object.assign(f.api.languages, { getDiagnostics: (uri: Uri) => (uri.fsPath === a ? errors : []) });

  f.answers.warning = [undefined];
  assert.equal(await runCommitChecks([change(r.root, 'a.ts', 'M')], false), false, 'closing the message cancels');
  assert.deepEqual(f.warnings[0], { message: 'Commit checks failed', detail: `${a}:1:1: boom`, modal: true, buttons: ['Rerun Checks', 'Show Details', 'Commit Anyway'] });

  f.answers.warning = ['Rerun Checks', 'Commit Anyway'];
  assert.equal(await runCommitChecks([change(r.root, 'a.ts', 'M')], false), true);
  assert.equal(f.warnings.length, 3, 'Rerun asks again');

  errors = [];
  f.answers.warning = ['Rerun Checks'];
  assert.equal(await runCommitChecks([change(r.root, 'a.ts', 'M')], false), true, 'a clean rerun commits without another prompt');
  assert.equal(f.warnings.length, 3, 'a clean run adds no prompt');

  errors = [{ range: new Range(pos(0, 0), pos(0, 1)), message: 'boom', severity: severity.Error }];
  f.answers.warning = ['Commit and Push Anyway'];
  assert.equal(await runCommitChecks([change(r.root, 'a.ts', 'M')], true), true);
  assert.equal(f.warnings.at(-1)?.message, 'Commit and Push checks failed');
  assert.deepEqual(f.warnings.at(-1)?.buttons, ['Rerun Checks', 'Show Details', 'Commit and Push Anyway']);
});

test('Show Details opens an untitled report with every problem and keeps the choice', async t => {
  const r = repo(t);
  r.write('a.ts', 'a\n');
  const a = join(r.root, 'a.ts');
  const f = useApi(t);
  f.settings.analyze = true;
  Object.assign(f.api.languages, { getDiagnostics: () => Array.from({ length: 7 }, (_, i) => ({ range: new Range(pos(i, 0), pos(i, 1)), message: `p${i + 1}`, severity: severity.Error })) });
  f.answers.warning = ['Show Details', 'Close'];
  assert.equal(await runCommitChecks([change(r.root, 'a.ts', 'M')], false), false);
  assert.equal(f.shown[0].content, Array.from({ length: 7 }, (_, i) => `${a}:${i + 1}:1: p${i + 1}`).join('\n'));
  assert.equal(f.shown.length, 2, 'the untitled document is then revealed in an editor');
  assert.match(f.warnings[0].detail, /And 2 more…$/);
  assert.deepEqual(f.warnings[1].buttons, ['Rerun Checks', 'Commit Anyway', 'Close']);
});

test('partial commits never write files or run tasks, but still run read-only checks on the working files', async t => {
  const r = repo(t);
  r.write('a.ts', '// TODO: old\n');
  r.git('add', '.');
  r.git('commit', '-qm', 'base');
  r.write('a.ts', '// TODO: old\n// TODO: new\n');
  const f = useApi(t, { format: () => wholeFile('changed') });
  Object.assign(f.settings, { reformat: true, optimizeImports: true, runTask: true, todo: true, analyze: true });
  Object.assign(f.api.tasks, { fetchTasks: async () => [{ name: 'check', source: 'npm', scope: 1 }] });
  f.answers.warning = ['Commit Anyway'];
  assert.equal(await runCommitChecks([change(r.root, 'a.ts', 'M')], false, true), true);
  assert.deepEqual(f.picks, [], 'no task picker in partial mode');
  assert.ok(!f.calls.some(c => c.startsWith('cmd:')), 'no formatter or import organizer runs');
  assert.equal(f.applied.length, 0);
  assert.equal(f.executions.length, 0);
  assert.deepEqual(f.warnings[0].detail, `${join(r.root, 'a.ts')}:2: New TODO`);
  assert.equal(r.read('a.ts'), '// TODO: old\n// TODO: new\n');
});

test('untrusted workspaces stop the commit before touching any file; Commit Anyway still never runs a check', async t => {
  const r = repo(t);
  r.write('a.ts', 'a\n');
  const f = useApi(t, { trusted: false, format: () => wholeFile('changed') });
  Object.assign(f.settings, { reformat: true, analyze: true });
  f.answers.warning = [undefined];
  assert.equal(await runCommitChecks([change(r.root, 'a.ts', 'M')], false), false);
  assert.equal(f.warnings[0].detail, 'Commit checks require a trusted workspace.');
  assert.deepEqual(f.calls, []);
  assert.equal(r.read('a.ts'), 'a\n');

  f.answers.warning = ['Commit Anyway'];
  assert.equal(await runCommitChecks([change(r.root, 'a.ts', 'M')], false), true, 'accepting continues the commit');
  assert.deepEqual(f.calls, [], 'but no check ran and nothing was formatted');
  assert.equal(r.read('a.ts'), 'a\n');
});

test('cancelling the progress cancels the commit silently', async t => {
  const r = repo(t);
  r.write('a.ts', 'a\n');
  const f = useApi(t);
  f.settings.analyze = true;
  const cts = new CancellationToken();
  f.api.window.withProgress = ((_o: unknown, fn: (p: { report(): void }, token: CancellationToken) => Promise<unknown>) => {
    cts.cancel();
    return fn({ report() {} }, cts);
  }) as never;
  assert.equal(await runCommitChecks([change(r.root, 'a.ts', 'M')], false), false);
  assert.deepEqual(f.warnings, []);
  assert.ok(!f.calls.some(c => c.startsWith('diag:')), 'diagnostics are not reported after cancelling');
});

test('invalid selections are reported instead of touching anything', async t => {
  const f = useApi(t);
  f.settings.reformat = true;
  f.answers.warning = ['Commit Anyway'];
  assert.equal(await runCommitChecks([change('/r', '../escape.ts', 'M')], false), true);
  assert.match(f.warnings[0].detail!, /Invalid path in commit selection: \.\.\/escape\.ts/);
  assert.equal(f.applied.length, 0);
});

test('runTask: Escape in the picker cancels silently, a failing task blocks, Commit Anyway continues', async t => {
  const r = repo(t);
  r.write('a.ts', 'a\n');
  const task = { name: 'check', source: 'npm', scope: 1 };
  const f = useApi(t, { exitCodes: [1] });
  f.settings.runTask = true;
  Object.assign(f.api.tasks, { fetchTasks: async () => [task] });

  f.answers.quickPick = undefined;
  assert.equal(await runCommitChecks([change(r.root, 'a.ts', 'M')], false), false);
  assert.deepEqual(f.warnings, [], 'cancelling the picker is silent');

  f.answers.quickPick = { task };
  f.answers.warning = ['Commit Anyway'];
  assert.equal(await runCommitChecks([change(r.root, 'a.ts', 'M')], false), true);
  assert.deepEqual(f.executions.map(x => x.task.name), ['check']);
  assert.equal(f.warnings[0].detail, 'Task "check" failed with exit code 1. Check its terminal output.');
  assert.ok(!f.calls.some(c => c.startsWith('open:')), 'no file check runs when only the task is enabled');
});

// ---- after-commit checks ---------------------------------------------------------------------------------------

test('afterCommit defers diagnostics and TODO checks, keeps the commit, and runs them later for the same selection', async t => {
  const r = repo(t);
  r.write('a.ts', '// TODO: old\n');
  r.git('add', '.');
  r.git('commit', '-qm', 'base');
  const frozen = r.git('rev-parse', 'HEAD');
  r.write('a.ts', '// TODO: old\n// TODO: new\n');
  const a = join(r.root, 'a.ts');
  const f = useApi(t, { format: () => wholeFile('// TODO: old') });
  Object.assign(f.settings, { afterCommit: true, analyze: true, todo: true, reformat: true });
  Object.assign(f.api.languages, { getDiagnostics: (uri: Uri) => (uri.fsPath === a ? [{ range: new Range(pos(0, 0), pos(0, 1)), message: 'late', severity: severity.Error }] : []) });
  const included = [change(r.root, 'a.ts', 'M')];

  f.answers.warning = [];
  assert.equal(await runCommitChecks(included, false), true, 'formatting is part of the commit; nothing else runs before it');
  assert.deepEqual(f.warnings, []);
  assert.ok(f.calls.some(c => c === 'cmd:vscode.executeFormatDocumentProvider'), 'reformat still runs before the commit');
  assert.ok(!f.calls.some(c => c.startsWith('diag:')), 'diagnostics are not read before the commit');

  // The commit happens here: HEAD moves and the working file is formatted again by the editor.
  r.write('a.ts', '// TODO: old\n// TODO: new\n');
  r.git('add', '.');
  r.git('commit', '-qm', 'second');
  assert.notEqual(r.git('rev-parse', 'HEAD'), frozen);
  f.calls.length = 0;

  f.answers.warning = [undefined];
  await runAfterCommitChecks(included);
  assert.equal(f.warnings[0].message, 'Commit checks failed. The commit was kept.');
  assert.equal(f.warnings[0].buttons.includes('Commit Anyway'), false, 'nothing to accept after the commit');
  assert.deepEqual(f.warnings[0].buttons, ['Rerun Checks', 'Show Details']);
  assert.equal(f.warnings[0].detail, `${a}:2: New TODO\n${a}:1:1: late`, 'the frozen base still sees the new TODO');
  assert.ok(!f.calls.some(c => c.startsWith('cmd:')), 'no second formatting pass after the commit');

  f.answers.warning = [];
  await runAfterCommitChecks([change(r.root, 'a.ts', 'M')]);
  await runAfterCommitChecks(included);
  assert.equal(f.warnings.length, 1, 'nothing runs twice or for another selection');
});

test('Commit and Push never defers checks', async t => {
  const r = repo(t);
  r.write('a.ts', 'a\n');
  const a = join(r.root, 'a.ts');
  const f = useApi(t);
  Object.assign(f.settings, { afterCommit: true, analyze: true });
  Object.assign(f.api.languages, { getDiagnostics: (uri: Uri) => (uri.fsPath === a ? [{ range: new Range(pos(0, 0), pos(0, 1)), message: 'x', severity: severity.Error }] : []) });
  f.answers.warning = ['Commit and Push Anyway'];
  const included = [change(r.root, 'a.ts', 'M')];
  assert.equal(await runCommitChecks(included, true), true);
  assert.equal(f.warnings[0].message, 'Commit and Push checks failed');
  f.answers.warning = [];
  await runAfterCommitChecks(included);
  assert.equal(f.warnings.length, 1, 'no deferred run after Commit and Push');
});

test('afterCommit without a successful commit runs nothing', async t => {
  const r = repo(t);
  r.write('a.ts', 'a\n');
  const f = useApi(t);
  Object.assign(f.settings, { afterCommit: true, analyze: true });
  const included = [change(r.root, 'a.ts', 'M')];
  f.answers.warning = [];
  assert.equal(await runCommitChecks(included, false), true);
  // The commit fails; the view never calls runAfterCommitChecks. A new run for another selection is unaffected.
  assert.equal(await runCommitChecks([change(r.root, 'b.ts', 'M')], false), true);
  assert.deepEqual(f.warnings, []);
});

// ---- configureCommitChecks -------------------------------------------------------------------------------------

test('configureCommitChecks toggles only the changed settings at workspace level', async t => {
  const f = useApi(t);
  f.settings.reformat = true;
  f.answers.quickPick = undefined;
  await configureCommitChecks();
  assert.ok(!f.calls.some(c => c.startsWith('update:')), 'Escape changes nothing');
  assert.deepEqual(f.picks[0].map(i => i.label), ['Reformat Code', 'Optimize Imports', 'Rearrange Code', 'Cleanup', 'Update Copyright', 'Check Dependency Diagnostics', 'Analyze Code (VS Code Errors)', 'Check New TODOs', 'Choose a VS Code Task at Commit Time', 'Run Advanced Checks After Commit']);
  assert.deepEqual(f.picks[0].map(i => i.picked), [true, false, false, false, false, false, false, false, false, false]);

  f.answers.quickPick = [{ key: 'analyze' }, { key: 'todo' }, { key: 'reformat' }];
  await configureCommitChecks();
  assert.deepEqual(f.calls.filter(c => c.startsWith('update:')), ['update:analyze=true', 'update:todo=true']);
  assert.equal(f.settings.reformat, true);
});
