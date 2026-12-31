import * as vscode from 'vscode';
import { git } from '../../git/exec';
import { translate } from '../../shared/l10n';
import { Change } from '../../shared/types';
import { checkFiles, FileChecks, needsBaseline, selectedFiles } from './commitCheckFiles';
import { pickCheckTask, runCheckTask } from './commitCheckTask';

const section = 'ideagittool.commit.checks';
const keys = ['reformat', 'optimizeImports', 'rearrange', 'cleanup', 'copyright', 'dependencies', 'analyze', 'todo', 'runTask', 'afterCommit'] as const;
type Options = Record<typeof keys[number], boolean>;

/** The VS Code surface the checks use. Tests replace it; production always uses the real API. */
let api: typeof vscode = vscode;
export function setCommitCheckApi(replacement: typeof vscode) {
  api = replacement;
}

function settings(): Options {
  const cfg = api.workspace.getConfiguration(section);
  return Object.fromEntries(keys.map(key => [key, cfg.get<boolean>(key, false) === true])) as Options;
}

export async function configureCommitChecks(): Promise<void> {
  const current = settings();
  const labels: Record<keyof Options, string> = {
    reformat: translate('Reformat Code'),
    rearrange: translate('Rearrange Code'),
    cleanup: translate('Cleanup'),
    copyright: translate('Update Copyright'),
    dependencies: translate('Check Dependency Diagnostics'),
    optimizeImports: translate('Optimize Imports'),
    analyze: translate('Analyze Code (VS Code Errors)'),
    todo: translate('Check New TODOs'),
    runTask: translate('Choose a VS Code Task at Commit Time'),
    afterCommit: translate('Run Advanced Checks After Commit'),
  };
  const choices = keys.map(key => ({ key, label: labels[key], picked: current[key] }));
  const selected = await api.window.showQuickPick(choices, {
    title: translate('Commit Checks'),
    placeHolder: translate('Select checks for this workspace. Commit and Push always checks before committing.'),
    canPickMany: true,
    ignoreFocusOut: true,
  });
  if (!selected) return;
  const cfg = api.workspace.getConfiguration(section);
  for (const key of keys) {
    const value = selected.some(item => item.key === key);
    if (current[key] !== value) await cfg.update(key, value, api.ConfigurationTarget.Workspace);
  }
}

interface CheckPlan extends Required<FileChecks> {
  files: Change[];
  bases: Map<string, string>;
  runTask: boolean;
}

// The same selection is passed to both hooks. A failed/cancelled commit leaves no global queue to drain.
const deferred = new WeakMap<Change[], CheckPlan>();

async function decision(problems: string[], push: boolean, after: boolean): Promise<'retry' | 'accept' | 'cancel'> {
  const title = after ? translate('Commit checks failed. The commit was kept.') :
    push ? translate('Commit and Push checks failed') : translate('Commit checks failed');
  const details = translate('Show Details');
  const retry = translate('Rerun Checks');
  const accept = push ? translate('Commit and Push Anyway') : translate('Commit Anyway');
  const summary = problems.slice(0, 5).join('\n').slice(0, 1200);
  const detail = problems.length > 5 ? translate('{0}\nAnd {1} more…', summary, problems.length - 5) : summary;
  for (;;) {
    const choice = await api.window.showWarningMessage(title, { modal: true, detail }, retry, details, ...(after ? [] : [accept]));
    if (choice === retry) return 'retry';
    if (!after && choice === accept) return 'accept';
    if (choice !== details) return 'cancel'; // Includes native Cancel and Escape.
    const doc = await api.workspace.openTextDocument({ content: problems.join('\n'), language: 'plaintext' });
    await api.window.showTextDocument(doc, { preview: true });
    // Leave the editor usable while reviewing the full report.
    const next = await api.window.showWarningMessage(title, retry, ...(after ? [] : [accept]), translate('Close'));
    if (next === retry) return 'retry';
    if (!after && next === accept) return 'accept';
    return 'cancel';
  }
}

function hasFileChecks(options: FileChecks) {
  return options.reformat || options.optimizeImports || options.rearrange || options.cleanup || options.copyright || options.dependencies || options.analyze || options.todo;
}

async function runChecks(included: Change[], push: boolean, options: Options, after?: CheckPlan): Promise<boolean> {
  const title = after ? translate('Running Checks After Commit') : translate('Running Commit Checks');
  for (;;) {
    let pending: CheckPlan | undefined;
    let problems: string[];
    try {
      if (!api.workspace.isTrusted) throw new Error(translate('Commit checks require a trusted workspace.'));
      const delay = !after && !push && options.afterCommit && (options.todo || options.analyze || options.runTask);
      const task = !delay && options.runTask ? await pickCheckTask([...new Set(included.map(c => c.root))], api) : undefined;
      if (!delay && options.runTask && !task) return false;
      const result = await api.window.withProgress({ title, location: api.ProgressLocation.Notification, cancellable: true }, async (progress, token) => {
        const plan: CheckPlan = after ?? {
          ...options,
          files: hasFileChecks(options) ? await selectedFiles(included, token) : [],
          bases: new Map(),
        };
        if (delay) {
          // Freeze HEAD before the commit, including for amend, renames and multiple repositories.
          if (plan.todo) {
            for (const root of new Set(plan.files.filter(needsBaseline).map(c => c.root))) {
              if (token.isCancellationRequested) return;
              plan.bases.set(root, (await git(['rev-parse', '--verify', 'HEAD'], { cwd: root, quiet: true, token })).stdout.trim());
            }
          }
          pending = { ...plan, reformat: false, optimizeImports: false, cleanup: false, rearrange: false, copyright: false, dependencies: false };
        }
        const checks = delay ? { ...plan, analyze: false, todo: false } : plan;
        const errors = hasFileChecks(checks)
          ? await checkFiles(plan.files, checks, plan.bases, token, api) : [];
        if (task && !token.isCancellationRequested) {
          progress.report({ message: task.name });
          try {
            await runCheckTask(task, token, api);
          } catch (e) {
            errors.push(e instanceof Error ? e.message : String(e));
          }
        }
        return token.isCancellationRequested ? undefined : errors;
      });
      if (!result) return false;
      problems = result;
    } catch (e) {
      if (e instanceof api.CancellationError) return false;
      problems = [e instanceof Error ? e.message : String(e)];
    }
    if (problems.length) {
      const action = await decision(problems, push, !!after);
      if (action === 'retry') continue;
      if (action === 'cancel') return false;
    }
    if (pending) deferred.set(included, pending);
    return true;
  }
}

/** Call before any repository is committed. Pass true for hunk, line or index-only commits. */
export async function runCommitChecks(included: Change[], push: boolean, partial = false): Promise<boolean> {
  deferred.delete(included);
  const options = settings();
  if (partial) options.reformat = options.optimizeImports = options.rearrange = options.cleanup = options.copyright = options.runTask = false;
  if (!hasFileChecks(options) && !options.runTask) return true;
  return runChecks(included, push, options);
}

/** Call once after all repositories succeeded, with the very same included array. Safe to call for push too. */
export async function runAfterCommitChecks(included: Change[]): Promise<void> {
  const plan = deferred.get(included);
  if (!plan) return;
  deferred.delete(included);
  await runChecks(included, false, { ...plan, afterCommit: false }, plan);
}
