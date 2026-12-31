import * as vscode from 'vscode';
import type { Repository } from '../../git/repository';
import { translate } from '../../shared/l10n';

export function githubSlug(url: string) {
  const match = /^(?:https:\/\/(?:[^/]*@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url);
  if (!match || [match[1], match[2]].some(part => part === '.' || part === '..')) return;
  return match[1] + '/' + match[2];
}

let storage: vscode.Memento | undefined;
export function initializeGithub(state: vscode.Memento) {
  storage = state;
}

function slugFor(repo: Repository) {
  const origin = repo.remotes.find(r => r.name === 'origin');
  return (origin && githubSlug(origin.fetchUrl)) ?? repo.remotes.map(r => githubSlug(r.fetchUrl)).find(Boolean);
}

async function request<T>(slug: string, endpoint: string, token?: string): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const response = await fetch('https://api.github.com/repos/' + slug + '/' + endpoint, {
    headers, redirect: 'error', signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error('GitHub · HTTP ' + response.status);
  return await response.json() as T;
}

export async function githubSession(connect = false) {
  if (!vscode.workspace.isTrusted) return;
  const session = await vscode.authentication.getSession('github', ['repo'], connect ? { createIfNone: true } : { silent: true });
  return session?.accessToken;
}

function syncEnabled(repo: Repository) {
  return !!storage && vscode.workspace.getConfiguration('ideagittool', vscode.Uri.file(repo.root)).get('github.syncProtectedBranches', false);
}

export function githubProtection(repo: Repository) {
  const names = new Set<string>();
  if (syncEnabled(repo)) {
    for (const remote of repo.remotes) {
      const slug = githubSlug(remote.fetchUrl);
      if (slug) for (const branch of storage!.get<string[]>('github.protected.' + slug, [])) names.add(branch);
    }
  }
  return names;
}

/** Publish only complete responses. A failed or rate-limited refresh preserves the last good snapshot. */
export async function refreshGithubProtection(repo: Repository) {
  if (!syncEnabled(repo) || !vscode.workspace.isTrusted) return;
  const slugs = new Set(repo.remotes.map(r => githubSlug(r.fetchUrl)).filter((s): s is string => !!s));
  for (const slug of slugs) {
    const token = await githubSession();
    const names: string[] = [];
    for (let page = 1; ; page++) {
      const branches = await request<{ name: string }[]>(slug, 'branches?protected=true&per_page=100&page=' + page, token);
      names.push(...branches.map(b => b.name));
      if (branches.length < 100) break;
    }
    await storage!.update('github.protected.' + slug, names);
  }
}

export interface CheckRun { status: string; conclusion: string | null }
export function summarizeChecks(runs: CheckRun[]) {
  if (!runs.length) return translate('No checks');
  if (runs.some(r => ['failure', 'timed_out', 'action_required', 'startup_failure'].includes(r.conclusion ?? ''))) return translate('Failed');
  if (runs.some(r => r.status !== 'completed')) return translate('In progress');
  if (runs.some(r => r.conclusion === 'cancelled')) return translate('Cancelled');
  if (runs.every(r => r.conclusion === 'skipped' || r.conclusion === 'neutral')) return translate('Skipped');
  return translate('Passed');
}

export async function commitChecks(repo: Repository, hashes: string[]) {
  const slug = slugFor(repo);
  const results = new Map<string, string>();
  if (!slug || !vscode.workspace.isTrusted) return results;
  const token = await githubSession();
  for (let i = 0; i < hashes.length; i += 4) {
    await Promise.all(hashes.slice(i, i + 4).map(async hash => {
      if (!/^[a-f0-9]{40,64}$/.test(hash)) return;
      try {
        const runs: CheckRun[] = [];
        for (let page = 1; ; page++) {
          const result = await request<{ check_runs: CheckRun[] }>(slug, 'commits/' + hash + '/check-runs?per_page=100&page=' + page, token);
          runs.push(...result.check_runs);
          if (result.check_runs.length < 100) break;
        }
        results.set(hash, summarizeChecks(runs));
      } catch {
        // Never publish a partial page or discard successful siblings.
        results.set(hash, translate('Unavailable'));
      }
    }));
  }
  return results;
}

export async function openReview(repo: Repository, branch: string) {
  const slug = slugFor(repo);
  if (!slug || !branch || !vscode.workspace.isTrusted) return;
  const head = encodeURIComponent(slug.split('/')[0] + ':' + branch);
  const pulls = await request<{ number: number; title: string }[]>(slug, 'pulls?state=open&head=' + head, await githubSession());
  if (!pulls.length) return void vscode.window.showInformationMessage(translate('No open pull request for {0}', branch));
  const selected = pulls.length === 1 ? pulls[0] : await vscode.window.showQuickPick(pulls.map(p => ({ ...p, label: p.title })));
  if (selected) await vscode.env.openExternal(vscode.Uri.parse('https://github.com/' + slug + '/pull/' + selected.number));
}
