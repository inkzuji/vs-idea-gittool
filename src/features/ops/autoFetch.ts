import * as vscode from 'vscode';
import { Ctx } from '../../context';
import { fetchPrune } from './common';
import { fetch } from './engine';

function enabled(): boolean {
  return vscode.workspace.getConfiguration('ideagittool').get<boolean>('fetch.autoFetch', false);
}

function intervalMs(): number {
  const minutes = vscode.workspace.getConfiguration('ideagittool').get<number>('fetch.intervalMinutes', 20);
  return Math.max(1, minutes) * 60_000;
}

/**
 * IntelliJ's background fetch (Settings → Version Control → Git → "Fetch from all remotes in the
 * background" every N minutes): ideagittool.fetch.autoFetch, ideagittool.fetch.intervalMinutes.
 * Off by default. Only remote-tracking refs change; the working tree is never touched.
 */
export function registerAutoFetch(ctx: Ctx): void {
  let timer: NodeJS.Timeout | undefined;
  const schedule = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    if (!enabled()) return;
    timer = setInterval(() => void autoFetch(ctx).catch(() => undefined), intervalMs());
    // Do not keep the extension host alive for the timer.
    timer.unref?.();
  };
  schedule();
  ctx.extension.subscriptions.push({ dispose: () => timer && clearInterval(timer) });
  ctx.extension.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration('ideagittool.fetch') && schedule()));
}

let running = false;

/**
 * Fetches all remotes of every repository, like Git | Fetch without the progress notification, and
 * refreshes each repository so that the Branches tab and the log show the new remote branches.
 * Overlapping runs (a slow fetch when the next interval starts) are skipped.
 */
export async function autoFetch(ctx: Ctx): Promise<{ fetched: string[]; failed: string[] }> {
  if (running) return { fetched: [], failed: [] };
  running = true;
  const fetched: string[] = [];
  const failed: string[] = [];
  try {
    await ctx.repos.ready();
    for (const repo of ctx.repos.repositories) {
      if (repo.remotes.length === 0) continue;
      const r = await fetch(repo, 'all', { prune: fetchPrune() });
      if (r.ok) fetched.push(repo.root);
      else failed.push(`${repo.name}: ${r.error?.message ?? ''}`.trim());
      await repo.refresh();
    }
  } finally {
    running = false;
  }
  return { fetched, failed };
}
