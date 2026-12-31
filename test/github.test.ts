import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import type { Repository } from '../src/git/repository';
import { commitChecks, githubSlug, initializeGithub, refreshGithubProtection, summarizeChecks } from '../src/features/ops/github';
import { protectionFor } from '../src/features/ops/protection';
import { signingKeys } from '../src/features/commit/signing';

test('GitHub remote resolution excludes lookalike hosts and embedded credentials', () => {
  assert.equal(githubSlug('git@github.com:org/project.git'), 'org/project');
  assert.equal(githubSlug('https://github.com/org/project.git'), 'org/project');
  assert.equal(githubSlug('ssh://git@github.com/org/project'), 'org/project');
  assert.equal(githubSlug('https://github.com.other.example/org/project'), undefined);
  assert.equal(githubSlug('https://github.com/../repos'), undefined);
});

test('offline protection sync keeps the previous complete result and local rules', async t => {
  const memory = new Map<string, string[]>();
  initializeGithub({ get: (k: string) => memory.get(k) ?? [], update: async (k: string, v: string[]) => { memory.set(k, v); } } as unknown as vscode.Memento);
  const repo = { root: '/project', remotes: [{ name: 'origin', fetchUrl: 'https://github.com/test/example.git' }] } as Repository;
  Object.assign(vscode.workspace, { isTrusted: true });
  t.mock.method(vscode.workspace, 'getConfiguration', () => ({ get: (key: string, fallback: unknown) => key === 'github.syncProtectedBranches' || fallback }));
  const calls: string[] = [];
  let offline = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    if (offline) return new Response('', { status: 403 });
    if (url.includes('check-runs')) return Response.json({ check_runs: [{ status: 'completed', conclusion: 'success' }] });
    return Response.json(url.endsWith('page=1') ? Array.from({ length: 100 }, (_, i) => ({ name: 'topic' + i })) : [{ name: 'release' }]);
  });
  await refreshGithubProtection(repo);
  assert.equal(calls.length, 2);
  assert.ok(protectionFor(repo)('release'));
  assert.ok(protectionFor(repo)('main'));
  assert.ok(!protectionFor(repo)('work'));
  const hash = 'a'.repeat(40);
  assert.equal((await commitChecks(repo, [hash])).get(hash), 'Passed');
  offline = true;
  await assert.rejects(refreshGithubProtection(repo), /403/);
  assert.ok(protectionFor(repo)('release'));
});

test('check summary distinguishes empty, pending and failed runs', () => {
  assert.equal(summarizeChecks([]), 'No checks');
  assert.equal(summarizeChecks([{ status: 'queued', conclusion: null }]), 'In progress');
  assert.equal(summarizeChecks([{ status: 'queued', conclusion: null }, { status: 'completed', conclusion: 'failure' }]), 'Failed');
});

test('GPG selector excludes expired and revoked keys, and ignores subkey fingerprints', () => {
  const text = ['sec:u::::::::::scSC:', 'fpr:::::::::PRIMARY:', 'uid:u::::::::Alice:', 'ssb:u::::::::::s:', 'fpr:::::::::SUB:', 'sec:r::::::::::sS:', 'fpr:::::::::REVOKED:'];
  assert.deepEqual(signingKeys(text.join('\n')), [{ label: 'PRIMARY', description: 'Alice' }]);
});

test('check runs preserve successful siblings when one hash is unavailable', async t => {
  Object.assign(vscode.workspace, { isTrusted: true });
  const repo = { remotes: [{ name: 'origin', fetchUrl: 'https://github.com/test/example.git' }] } as Repository;
  const [ok, missing, failed] = ['a', 'b', 'c'].map(c => c.repeat(40));
  t.mock.method(globalThis, 'fetch', async (url: string) => url.includes(missing)
    ? new Response('', { status: 404 })
    : Response.json({ check_runs: [{ status: 'completed', conclusion: url.includes(ok) ? 'success' : 'failure' }] }));
  const results = await commitChecks(repo, [ok, missing, failed]);
  assert.deepEqual([ok, missing, failed].map(hash => results.get(hash)), ['Passed', 'Unavailable', 'Failed']);
});
