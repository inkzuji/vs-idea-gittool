import { githubProtection } from './github';
import * as vscode from 'vscode';
import type { Repository } from '../../git/repository';
import { translate } from '../../shared/l10n';

/** Match complete branch names, without the remote prefix. Literal names may contain regex metacharacters. */
export function branchProtection(patterns: string) {
  const rules = patterns.split(';').map(s => s.trim()).filter(Boolean).map(name => {
    try {
      return { name, pattern: new RegExp(`^(?:${name})$`) };
    } catch {
      // An invalid rule must not silently remove protection from a destination.
      throw new Error(translate('Invalid regular expression in protected branches: {0}', name));
    }
  });
  return (branch: string) => rules.some(rule => rule.name === branch || rule.pattern.test(branch));
}

export function protectionFor(repo: Repository) {
  const local = branchProtection(vscode.workspace.getConfiguration('ideagittool', vscode.Uri.file(repo.root)).get('protectedBranches', 'main;master'));
  const github = githubProtection(repo);
  return (branch: string) => local(branch) || github.has(branch);
}

/** Shared policy for the log and branches pane. An invalid pattern must not enable deletion. */
export function deletionGuard(repo: Repository) {
  let matches: (name: string) => boolean;
  try {
    matches = protectionFor(repo);
  } catch {
    matches = () => true;
  }
  return (ref: Repository['refs'][number]) => {
    if (ref.type === 'local') return !!ref.current;
    if (ref.type !== 'remote') return false;
    return matches(ref.name.slice((ref.remote?.length ?? ref.name.indexOf('/')) + 1));
  };
}

/** Ordinary pushes remain available even if a protection rule needs fixing. */
export function forcePushProblem(repo: Repository, target: string): string | undefined {
  try {
    if (protectionFor(repo)(target)) return translate('Force push to protected branch {0} is not allowed.', target);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function publishedToProtectedBranch(repo: Repository, hash: string) {
  const matches = protectionFor(repo);
  const refs = await repo.execText(['for-each-ref', '--contains=' + hash, '--format=%(refname:strip=2)', 'refs/remotes'], { quiet: true });
  return refs.split('\n').some(ref => {
    if (!ref || ref.endsWith('/HEAD')) return false;
    const remote = repo.remotes.filter(r => ref.startsWith(r.name + '/')).sort((a, b) => b.name.length - a.name.length)[0];
    return !!remote && matches(ref.slice(remote.name.length + 1));
  });
}

/** Multiple --contains options select refs containing ANY of the commits. Limit argv size for long rebases. */
export async function checkPublishedCommits(repo: Repository, hashes: string[]): Promise<string | undefined> {
  const matches = protectionFor(repo);
  const remotes = repo.remotes.map(r => r.name).sort((a, b) => b.length - a.length);
  let published: string | undefined;
  for (let i = 0; i < hashes.length; i += 128) {
    const args = hashes.slice(i, i + 128).map(h => `--contains=${h}`);
    const refs = await repo.execText(['for-each-ref', '--format=%(refname:strip=2)', ...args, 'refs/remotes'], { quiet: true });
    for (const ref of refs.split('\n')) {
      if (!ref || ref.endsWith('/HEAD')) continue;
      const remote = remotes.find(name => ref.startsWith(name + '/')) ?? ref.split('/')[0];
      if (matches(ref.slice(remote.length + 1))) {
        throw new Error(translate('Cannot rewrite commits published to protected branch {0}.', ref));
      }
      published ??= ref;
    }
  }
  return published;
}

export async function ensureUnprotected(repo: Repository, hashes: string[]): Promise<void> {
  if (hashes.length) await checkPublishedCommits(repo, hashes);
}

export async function ensureRangeUnprotected(repo: Repository, range: string): Promise<void> {
  const hashes = await repo.execText(['rev-list', range, '--'], { quiet: true });
  await ensureUnprotected(repo, hashes.split('\n').filter(Boolean));
}
