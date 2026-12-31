import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Repository } from '../src/git/repository';
import { LogModel } from '../src/features/log/model';
import { EMPTY_FILTERS } from '../src/features/log/filters';

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };

/**
 * `base` - side 1..5, merged into `main` after `main 1`, followed by `tail` more commits on `main`:
 *
 *   main:  base - main 1 - merge - tail 1 - ... - tail N
 *                 \      /
 *   side:          side 1 - ... - side 5   (the branch "side" stays on side 5)
 *
 * Long histories are written with fast-import: committing one by one takes over a minute for 1200.
 */
function history(t: TestContext, tail = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'igt-fragment-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env: GIT_ENV, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  // fast-import: a branch is reset once, when it is first written to; later commits are appended to it.
  const stream: string[] = ['reset refs/heads/main'];
  let mark = 0;
  let forked = false;
  const commit = (branch: 'main' | 'side', subject: string, merge?: 'side') => {
    const content = `${subject}\n`;
    // A branch is reset once, when it is first written to; "side" forks from main as it stands then.
    if (branch === 'side' && !forked) {
      stream.push('reset refs/heads/side', 'from refs/heads/main');
      forked = true;
    }
    stream.push(
      `commit refs/heads/${branch}`,
      `mark :${++mark}`,
      `committer a <a@x> ${1700000000 + mark * 60} +0000`,
      `data ${subject.length}`,
      subject,
      ...(merge ? [`merge refs/heads/${merge}`] : []),
      'M 100644 inline f.txt',
      `data ${content.length}`,
      content,
      '',
    );
  };
  commit('main', 'base');
  for (let i = 1; i <= 5; i++) commit('side', `side ${i}`);
  commit('main', 'main 1');
  commit('main', 'merge', 'side');
  for (let i = 1; i <= tail; i++) commit('main', `tail ${i}`);
  execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, env: GIT_ENV, input: stream.join('\n'), encoding: 'utf8' });
  git('checkout', '-q', 'main');

  const repo = new Repository(dir, join(dir, '.git'), join(dir, '.git'));
  t.after(() => repo.dispose());
  const options = { sort: 'topo' as const, firstParent: false };
  /** The model reads HEAD and the refs from the repository, which must be loaded first. */
  const model = async (extra: { collapseLinear?: boolean; linearOverrides?: string[] } = {}) => {
    await repo.refresh();
    const m = new LogModel([repo]);
    t.after(() => m.dispose());
    await m.reset(EMPTY_FILTERS, { ...options, ...extra });
    return m;
  };
  return { dir, git, repo, model, subjects: (m: LogModel) => m.rows.map(r => r.commit.subject) };
}

test('the global option folds every fragment and keeps both of its ends', async t => {
  const h = history(t);
  const m = await h.model({ collapseLinear: true });
  assert.deepEqual(h.subjects(m), ['merge', 'side 5', 'side 4', 'side 1', 'main 1', 'base']);
  assert.equal(m.hiddenCount, 2);
  // The fragment is named by its visible newest end and spans its hidden middle.
  assert.equal(m.fragment(h.git('rev-parse', 'side~2')), h.git('rev-parse', 'side~1'));
});

test('one fragment can be folded while the others stay expanded, and expanded while the others are folded', async t => {
  const h = history(t);
  const head = h.git('rev-parse', 'side~1');
  const off = await h.model({ linearOverrides: [head] });
  assert.deepEqual(h.subjects(off), ['merge', 'side 5', 'side 4', 'side 1', 'main 1', 'base'], 'only the chosen fragment is folded');
  assert.equal(off.hiddenCount, 2);
  const on = await h.model({ collapseLinear: true, linearOverrides: [head] });
  assert.deepEqual(h.subjects(on), ['merge', 'side 5', 'side 4', 'side 3', 'side 2', 'side 1', 'main 1', 'base'], 'the chosen fragment stays expanded');
  assert.equal(on.hiddenCount, 0);
});

test('a fragment that crosses a page boundary is folded like any other', async t => {
  const h = history(t, 1200);
  const m = await h.model({ collapseLinear: true });
  const subjects = h.subjects(m);
  const tail = subjects.filter(s => s.startsWith('tail '));
  // The tip carries HEAD and main, so it is a visible end. Below it the fragment "tail 1200 .. main 1"
  // keeps its newest end visible; the merge ends it from above.
  assert.deepEqual(tail, ['tail 1200', 'tail 1199', 'tail 1']);
  assert.deepEqual(subjects, ['tail 1200', 'tail 1199', 'tail 1', 'merge', 'side 5', 'side 4', 'side 1', 'main 1', 'base']);
  assert.ok(!subjects.includes('tail 600'), 'the middle of the tail is hidden');
  assert.ok(m.isHidden(h.git('rev-parse', 'main~500')) && m.isHidden(h.git('rev-parse', 'main~1000')), 'no page boundary leaks a visible commit');
  // The fragment is named by its visible newest end, "tail 1199", whichever page a member was seen on.
  const newest = h.git('rev-parse', 'main~1');
  assert.equal(h.git('show', '-s', '--format=%s', newest), 'tail 1199');
  for (const rev of ['main~2', 'main~600', 'main~1197']) assert.equal(m.fragment(h.git('rev-parse', rev)), newest, `${rev} knows its fragment`);
  assert.equal(m.fragment(h.git('rev-parse', 'main')), undefined, 'the tip is not part of the fragment');
});

test('hidden commits keep the current-branch highlight and parent/child navigation', async t => {
  const h = history(t);
  const m = await h.model({ collapseLinear: true });
  assert.ok(m.rows.every(r => r.inHead), 'every commit is reachable from HEAD');
  // Hidden commits keep their links: the navigation does not depend on visible rows.
  const side3 = h.git('rev-parse', 'side~2');
  assert.ok(m.isHidden(side3));
  assert.deepEqual(m.childrenOf(side3), [h.git('rev-parse', 'side~1')]);
  // The root commit is where the side branch forked: it has the first commit of each line as a child.
  const root = h.git('rev-parse', 'main~2');
  assert.equal(h.git('show', '-s', '--format=%s', root), 'base');
  assert.deepEqual(m.childrenOf(root).sort(), [h.git('rev-parse', 'side~4'), h.git('rev-parse', 'main~1')].sort(), 'a fork point has two children');
  assert.equal(m.childrenOf(h.git('rev-parse', 'main')).length, 0, 'the tip has no child');
});

test('linearized merge reconnects the incoming branch while retaining actual parents', async t => {
  const h = history(t, 499);
  await h.repo.refresh();
  const m = new LogModel([h.repo]);
  t.after(() => m.dispose());
  await m.reset(EMPTY_FILTERS, { sort: 'linearize', firstParent: false });
  await m.ensure(510);
  const merge = m.rows[499].commit;
  assert.equal(merge.parents.length, 2);
  assert.equal(m.rows[500].commit.hash, merge.parents[1]);
  assert.ok(m.segments.some(edge => edge.from === h.git('rev-parse', 'side~4') && edge.to === merge.parents[0]));
});

test('persistent log pages reopen, recover corruption and invalidate when refs change', async t => {
  const h = history(t, 501);
  await h.repo.refresh();
  const storage = mkdtempSync(join(tmpdir(), 'igt-index-'));
  const read = async () => {
    const m = new LogModel([h.repo], storage);
    t.after(() => m.dispose());
    await m.reset(EMPTY_FILTERS, { sort: 'date', firstParent: false });
    await m.ensure(1000);
    return h.subjects(m);
  };
  const original = await read();
  assert.deepEqual(await read(), original);
  const { readdirSync } = await import('node:fs');
  const base = join(storage, 'log-index-v1');
  const directory = join(base, readdirSync(base)[0]);
  writeFileSync(join(directory, '500.json'), '{');
  assert.deepEqual(await read(), original);
  h.git('commit', '--allow-empty', '-qm', 'latest');
  await h.repo.refresh();
  assert.deepEqual(await read(), ['latest', ...original]);
});

test('command log applies both a branch and a path to real history', async t => {
  const h = history(t);
  const model = await h.model();
  const filters = { ...EMPTY_FILTERS, command: 'git log --all', branches: ['side'], paths: ['f.txt'] };
  const options = { sort: 'date' as const, firstParent: false };
  await model.reset(filters, options);
  assert.deepEqual(h.subjects(model), ['side 5', 'side 4', 'side 3', 'side 2', 'side 1', 'base']);
  await model.reset({ ...filters, paths: ['absent'] }, options);
  assert.deepEqual(h.subjects(model), []);
});
