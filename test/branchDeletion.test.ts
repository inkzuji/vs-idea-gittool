import { repositoryLabel, repositoryName } from '../src/shared/repositoryLabel';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { Ctx } from '../src/context';
import { getTranslationBundle, setTranslationBundle } from '../src/shared/l10n';
import { Repository } from '../src/git/repository';
import { initWebviewHost, WebviewConnection } from '../src/host/webviewHost';
import { EMPTY_FILTERS } from '../src/features/log/filters';
import { LogTab } from '../src/features/log/logTab';
import { deleteBranches, DeleteTarget } from '../src/features/ops/branchDeletion';

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'igt-delete-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-q', '-b', 'main');
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--no-gpg-sign', '--allow-empty', '-qm', 'change');
  commit();
  const dir = git('rev-parse', '--absolute-git-dir');
  const repo = new Repository(root, dir, dir);
  const local = (name: string): DeleteTarget => ({ root, name, type: 'local' });
  const remote = (name: string): DeleteTarget => ({ root, name: `origin/${name}`, type: 'remote' });
  const server = mkdtempSync(join(tmpdir(), 'igt-remote-'));
  git('init', '--bare', '-q', '-b', 'main', server);
  git('remote', 'add', 'origin', server);
  await repo.refresh();
  const ctx = { repos: { get: (r: string) => r === root ? repo : undefined, onDidChangeRepository() {}, onDidChangeRepositories() {} } } as unknown as Ctx;
  const exists = (name: string) => !!git('branch', '--list', name);
  const prompts: string[] = [];
  const dialogs: { title: string; buttons: string[] }[] = [];
  const reports: string[] = [];
  const options = { accept: 'Delete', restore: false, onConfirm: () => {} };
  const report = (message: string) => { reports.push(message); return options.restore ? 'Restore Local Branches' : undefined; };
  Object.assign(vscode.window, {
    showWarningMessage(message: string, opts: vscode.MessageOptions, ...buttons: vscode.MessageItem[]) {
      if (!opts?.modal) return report(message);
      prompts.push(opts.detail!);
      dialogs.push({ title: message, buttons: buttons.map(b => b.title) });
      options.onConfirm();
      return buttons.find(b => b.title === options.accept);
    },
    showInformationMessage: report,
    withProgress: (_opts: unknown, fn: Function) => fn({ report() {} }, {}),
  });
  return { run: (...items: DeleteTarget[]) => deleteBranches(ctx, items), ctx, local, remote, git, commit, server, exists, prompts, dialogs, reports, options, repo };
}

test('the log webview deletes selected local branches in one request', async t => {
  const { ctx, repo, git, local, prompts, dialogs, options, exists } = await fixture();
  options.accept = 'Delete All';
  git('branch', 'first');
  git('branch', 'second');
  const tab = new LogTab(ctx, repo, { root: repo.root, mode: 'log', filters: EMPTY_FILTERS, options: { sort: 'date', firstParent: false } });
  t.after(() => tab.dispose());
  initWebviewHost({ extensionUri: vscode.Uri.file(process.cwd()) } as vscode.ExtensionContext);
  t.mock.method(WebviewConnection.prototype, 'render', () => {});
  let receive!: (message: unknown) => Promise<void>;
  const replies: unknown[] = [];
  tab.attach({
    options: {},
    html: '',
    cspSource: '',
    asWebviewUri: uri => uri,
    onDidReceiveMessage(listener) {
      receive = listener;
      return new vscode.Disposable(() => {});
    },
    async postMessage(message) {
      replies.push(message);
      return true;
    },
  });
  const hash = git('rev-parse', 'HEAD');
  const params = ['first', 'second'].map(name => ({ ...local(name), hash }));
  await receive({ type: 'req', id: 1, method: 'deleteBranches', params });
  assert.deepEqual(replies, [{ type: 'res', id: 1, result: null }]);
  assert.deepEqual(dialogs, [{ title: 'Delete Local Branches', buttons: ['Delete All', 'Cancel'] }]);
  assert.deepEqual(prompts, ['first\nsecond']);
  assert.ok(!exists('first') && !exists('second') && exists('main'));
});

test('single local deletion shows the full branch name without the repository path', async () => {
  const { git, run, options, local, prompts, dialogs, exists } = await fixture();
  const name = 'fix/nested-topic';
  git('branch', name);
  options.accept = '';
  await run(local(name));
  assert.deepEqual(dialogs, [{ title: 'Delete Local Branch', buttons: ['Delete', 'Cancel'] }]);
  assert.deepEqual(prompts, ['fix/nested-topic']);
  assert.ok(exists(name));
});

test('repository labels hide parent directories and distinguish equal names', () => {
  assert.equal(repositoryName('/projects/nested/repo/'), 'repo');
  assert.equal(repositoryName(String.raw`C:\projects\repo`), 'repo');
  const repos = [{ name: 'repo' }, { name: 'other' }, { name: 'repo' }];
  assert.deepEqual(repos.map(r => repositoryLabel(r, repos)), ['repo (1)', 'other', 'repo (2)']);
});

test('cancel does not mutate refs; duplicate selections prompt and delete once, skipping current and missing', async () => {
  const { git, run, options, local, exists, prompts, reports } = await fixture();
  git('branch', 'a');
  git('branch', 'b');
  options.accept = '';
  await run(local('a'), local('b'));
  assert.ok(exists('a') && exists('b'));
  assert.equal(reports.length, 0);
  options.accept = 'Delete All';
  await run(local('a'), local('a'), local('b'), local('main'), local('missing'));
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1], 'a\nb\nSkipped: 2');
  assert.deepEqual(reports, ['Deleted: 2. Skipped: 0. Unavailable or failed: 2.']);
  assert.ok(exists('main') && !exists('a') && !exists('b'));
});

test('only explicit force removes an unmerged branch; a moved branch is protected', async () => {
  const { git, run, options, local, exists, commit, prompts, dialogs } = await fixture();
  git('branch', 'safe');
  git('checkout', '-qb', 'topic');
  commit();
  git('checkout', '-q', 'main');
  options.accept = 'Delete Merged Only (1)';
  await run(local('safe'), local('topic'));
  assert.deepEqual(dialogs[0], { title: 'Delete Local Branches', buttons: ['Delete Merged Only (1)', 'Force Delete All', 'Cancel'] });
  assert.doesNotMatch(prompts[0], /remote/i);
  assert.ok(!exists('safe') && exists('topic'));
  assert.match(prompts[0], /1 unmerged commit$/);
  options.accept = 'Force Delete All';
  options.onConfirm = () => git('branch', '-f', 'topic', 'main');
  await run(local('topic'));
  assert.ok(exists('topic'));
  options.onConfirm = () => {};
  git('checkout', '-q', 'topic');
  commit();
  git('checkout', '-q', 'main');
  await run(local('topic'));
  assert.ok(!exists('topic'));
});

test('restore recreates local tips and tracking without deleting their remote', async () => {
  const { git, run, options, local, exists, commit } = await fixture();
  git('checkout', '-qb', 'topic');
  commit();
  git('push', '-qu', 'origin', 'topic:other');
  git('checkout', '-q', 'main');
  git('branch', 'second');
  options.accept = 'Delete All';
  options.restore = true;
  await run(local('topic'), local('second'));
  assert.ok(exists('topic') && exists('second'));
  assert.equal(git('rev-parse', 'topic'), git('rev-parse', 'origin/other'));
  assert.equal(git('rev-parse', '--abbrev-ref', 'topic@{u}'), 'origin/other');
});

test('deleting tracked local branches lists only their names and preserves all remote tips', async t => {
  const bundle = getTranslationBundle();
  t.after(() => setTranslationBundle(bundle));
  setTranslationBundle(JSON.parse(readFileSync('l10n/bundle.l10n.zh-cn.json', 'utf8')));
  const { git, run, local, server, prompts, dialogs, options, exists } = await fixture();
  const names = Array.from({ length: 13 }, (_, i) => 'feature/topic-' + i);
  for (const name of names) git('branch', name);
  git('push', '-qu', 'origin', ...names);
  const remoteTips = git('-C', server, 'show-ref', '--heads');
  const trackingRefs = git('for-each-ref', 'refs/remotes');
  options.accept = '全部删除';
  await run(...names.map(local));
  assert.deepEqual(dialogs, [{ title: '删除本地分支', buttons: ['全部删除', '取消'] }]);
  assert.deepEqual(prompts, [names.join('\n')]);
  assert.ok(names.every(name => !exists(name)));
  assert.equal(git('-C', server, 'show-ref', '--heads'), remoteTips);
  assert.equal(git('for-each-ref', 'refs/remotes'), trackingRefs);
});

test('remote deletion lists all selected names in Chinese and honors cancellation', async t => {
  const bundle = getTranslationBundle();
  t.after(() => setTranslationBundle(bundle));
  setTranslationBundle(JSON.parse(readFileSync('l10n/bundle.l10n.zh-cn.json', 'utf8')));
  const { git, run, remote, server, prompts, dialogs, options, reports } = await fixture();
  const names = Array.from({ length: 13 }, (_, i) => 'release/topic-' + i);
  git('push', '-q', 'origin', ...names.map(name => 'HEAD:refs/heads/' + name));
  options.accept = '取消';
  await run(...names.map(remote));
  assert.deepEqual(dialogs[0], { title: '删除远程分支', buttons: ['全部删除', '取消'] });
  assert.deepEqual(prompts[0].split('\n'), names.map(name => 'origin/' + name));
  assert.equal(reports.length, 0);
  assert.equal(git('-C', server, 'branch', '--list').split('\n').length, names.length);
  options.accept = '删除';
  await run(remote(names[0]));
  assert.deepEqual(dialogs[1], { title: '删除远程分支', buttons: ['删除', '取消'] });
  assert.equal(prompts[1], 'origin/release/topic-0');
  assert.equal(git('-C', server, 'branch', '--list', names[0]), '');
});

test('one push handles partial success, a stale lease, a same-name tag and unselected tracking branches', async () => {
  const { git, run, remote, server, prompts, reports, repo, exists, options, commit } = await fixture();
  git('branch', 'a');
  git('branch', 'b');
  git('push', '-qu', 'origin', 'a', 'b');
  git('tag', 'a');
  git('push', '-q', 'origin', 'refs/tags/a');
  commit();
  git('push', '-q', 'origin', 'main');
  const localTips = git('show-ref', '--heads');
  options.accept = 'Delete All';
  options.onConfirm = () => git('-C', server, 'update-ref', 'refs/heads/b', git('rev-parse', 'main'));
  const exec = repo.exec.bind(repo);
  let pushes = 0;
  repo.exec = (args, opts) => { if (args[0] === 'push') pushes++; return exec(args, opts); };
  await run(remote('a'), remote('b'));
  assert.equal(prompts.length, 1);
  assert.equal(pushes, 1);
  assert.equal(prompts[0], 'origin/a\norigin/b');
  assert.ok(!prompts[0].includes(repo.root));
  assert.deepEqual(reports, ['Deleted: 1. Skipped: 0. Unavailable or failed: 1.']);
  assert.equal(git('-C', server, 'branch', '--list', 'a'), '');
  assert.equal(git('-C', server, 'rev-parse', 'refs/heads/b'), git('rev-parse', 'main'));
  assert.equal(git('-C', server, 'tag', '--list', 'a'), 'a');
  assert.ok(exists('a') && exists('b'));
  assert.equal(git('show-ref', '--heads'), localTips);
  assert.equal(git('config', 'branch.a.remote'), 'origin');
  assert.equal(git('config', 'branch.a.merge'), 'refs/heads/a');
});


test('mixed selection does not treat an upstream marked for deletion as a backup', async () => {
  const { git, run, remote, local, prompts, options, commit, exists, server } = await fixture();
  git('checkout', '-qb', 'topic');
  commit();
  git('push', '-qu', 'origin', 'topic');
  git('checkout', '-q', 'main');
  options.accept = 'Delete merged local (0) and remote (1)';
  await run(local('topic'), remote('topic'));
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /1 unmerged commit\n/);
  assert.ok(exists('topic'));
  assert.equal(git('-C', server, 'branch', '--list', 'topic'), '');
});

test('same branch name in two repositories prompts once and refreshes each repository once', async () => {
  const a = await fixture();
  const b = await fixture();
  let refreshes = 0;
  for (const f of [a, b]) {
    f.git('branch', 'topic');
    const refresh = f.repo.refresh.bind(f.repo);
    f.repo.refresh = async () => { refreshes++; await refresh(); };
  }
  const ctx = { repos: { get: (root: string) => [a.repo, b.repo].find(r => r.root === root) } } as unknown as Ctx;
  b.options.accept = 'Delete All';
  await deleteBranches(ctx, [a.local('topic'), b.local('topic')]);
  assert.equal(b.prompts.length, 1);
  assert.equal(b.prompts[0], `${a.repo.name} · topic\n${b.repo.name} · topic`);
  assert.equal(refreshes, 2);
  assert.ok(!a.exists('topic') && !b.exists('topic'));
});


test('deletion translates zero, one and many unmerged commits and the complete skipped count', async t => {
  const bundle = getTranslationBundle();
  t.after(() => setTranslationBundle(bundle));
  const { git, commit, run, options, local, prompts } = await fixture();
  git('branch', 'safe');
  git('checkout', '-qb', 'many');
  commit();
  git('branch', 'one');
  commit();
  git('checkout', '-q', 'main');
  options.accept = '';
  const targets = ['safe', 'one', 'many', 'missing'].map(local);
  await run(...targets);
  assert.ok(prompts[0].endsWith('safe\none — 1 unmerged commit\nmany — 2 unmerged commits\nSkipped: 1'));
  setTranslationBundle({
    '{0} — {1} unmerged commit': '{0} — 有 {1} 个未合并提交',
    '{0} — {1} unmerged commits': '{0} — 有 {1} 个未合并提交',
    'Skipped: {0}': '已跳过 {0} 个',
  });
  await run(...targets);
  assert.ok(prompts[1].endsWith('safe\none — 有 1 个未合并提交\nmany — 有 2 个未合并提交\n已跳过 1 个'));
});
