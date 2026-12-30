import * as vscode from 'vscode';
import { translate } from '../../shared/l10n';

/** Never execute a task named by repository settings. The user chooses the actual task each time. */
export async function pickCheckTask(roots: string[], api: typeof vscode = vscode): Promise<vscode.Task | undefined> {
  if (!api.workspace.isTrusted) throw new Error(translate('Commit checks require a trusted workspace.'));
  const folders = roots.map(root => api.workspace.getWorkspaceFolder(api.Uri.file(root))?.uri.toString());
  const tasks = (await api.tasks.fetchTasks()).filter(task => !task.isBackground &&
    (typeof task.scope !== 'object' || folders.includes(task.scope.uri.toString())));
  if (!tasks.length) throw new Error(translate('No foreground tasks were found for the selected repositories.'));
  const items = tasks.map(task => ({
    label: task.name,
    description: typeof task.scope === 'object' ? `${task.source} · ${task.scope.name}` : task.source,
    detail: task.detail,
    task,
  }));
  return (await api.window.showQuickPick(items, {
    title: translate('Run Task for Commit Checks'),
    placeHolder: translate('Choose a task you trust. It may change files outside the commit. Escape cancels the check.'),
    ignoreFocusOut: true,
  }))?.task;
}

/** Subscribe before launch. Very short tasks may finish before executeTask returns its handle. */
export async function runCheckTask(task: vscode.Task, token: vscode.CancellationToken, api: typeof vscode = vscode): Promise<void> {
  if (token.isCancellationRequested) return;
  if (!api.workspace.isTrusted) throw new Error(translate('Commit checks require a trusted workspace.'));
  const tasks = api.tasks;
  const running = new Set(tasks.taskExecutions);
  const results = new Map<vscode.TaskExecution, number | undefined>();
  const ended = new Set<vscode.TaskExecution>();
  let target: vscode.TaskExecution | undefined;
  let finish: () => void;
  const completed = new Promise<void>(resolve => { finish = resolve; });
  const subscriptions = [
    tasks.onDidEndTaskProcess(e => {
      results.set(e.execution, e.exitCode);
    }),
    tasks.onDidEndTask(e => {
      ended.add(e.execution);
      if (e.execution === target) finish();
    }),
    token.onCancellationRequested(() => {
      target?.terminate();
      finish();
    }),
  ];
  try {
    const execution = await tasks.executeTask(task);
    if (running.has(execution)) throw new Error(translate('Task "{0}" is already running.', task.name));
    target = execution;
    if (token.isCancellationRequested && !ended.has(execution)) execution.terminate();
    if (!ended.has(execution)) await completed;
    if (token.isCancellationRequested) return;
    // VS Code fires the process end before the task end, but the order is not documented. Give it one turn.
    if (!results.has(execution)) await new Promise(resolve => setTimeout(resolve, 0));
    const code = results.get(execution);
    if (code === undefined) throw new Error(translate('Task "{0}" ended without an exit code. Check its terminal output.', task.name));
    if (code !== 0) throw new Error(translate('Task "{0}" failed with exit code {1}. Check its terminal output.', task.name, code));
  } finally {
    for (const sub of subscriptions) sub.dispose();
  }
}
