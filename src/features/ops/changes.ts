import { openChangeDiff, openMultiDiff } from '../../host/gitContent';
import { parseNameStatus } from '../../git/nameStatus';
import { Repository } from '../../git/repository';
import { Change } from '../../shared/types';

/** Files changed by each commit (against its first parent), tagged with the commit hash. */
export async function commitChanges(repo: Repository, hashes: string[]): Promise<(Change & { hash: string })[]> {
  const out: (Change & { hash: string })[] = [];
  for (const hash of hashes) {
    const text = await repo.execText(['diff-tree', '--no-commit-id', '-r', '-z', '-M', '--name-status', '--root', '-m', '--first-parent', hash], { quiet: true });
    out.push(...parseNameStatus(repo.root, text).map(c => ({ ...c, hash })));
  }
  // Collapse repeated paths when several commits are selected: the newest change wins.
  const seen = new Map<string, Change & { hash: string }>();
  for (const c of out) if (!seen.has(c.path)) seen.set(c.path, c);
  return [...seen.values()];
}

/** Changes between a ref and the working tree / another ref. */
export async function diffChanges(repo: Repository, from: string, to?: string): Promise<Change[]> {
  const args = ['diff', '--name-status', '-z', '-M', from];
  if (to) args.push(to);
  return parseNameStatus(repo.root, await repo.execText(args, { quiet: true }));
}

export { parseNameStatus };

type RevisionChange = Change & { hash: string; before: string };
export type PushChange = RevisionChange & { ranges?: RevisionChange[] };

export function showPushChange(change: PushChange) {
  if (!change.ranges) return openChangeDiff(change, change.before, change.hash);
  return openMultiDiff(change.path, change.ranges, c => (c as RevisionChange).before, c => (c as RevisionChange).hash);
}

/** PushLog supplies commits newest first. Join selected path histories from oldest to newest. */
export async function pushChanges(repo: Repository, hashes: string[]): Promise<PushChange[]> {
  if (!hashes.length) return [];
  const revisions = [...new Set(hashes)].reverse();
  const log = await repo.execText([
    'log', '--no-walk=unsorted', '--format=%x00%H %P', '--root',
    '--name-status', '-z', '-M', ...revisions, '--',
  ], { quiet: true });
  const active = new Map<string, PushChange>();
  const deleted: PushChange[] = [];
  const ranges = new Map<string, number>();
  let previous: string | undefined;
  let range = 0;
  // A double NUL cannot occur inside a name-status record, including paths containing newlines.
  for (const record of log.split(/(?:^|\0)\0(?=[0-9a-f]{40,64} )/)) {
    const end = record.indexOf('\0');
    if (end <= 0) continue;
    const [hash, firstParent, secondParent] = record.slice(0, end).split(' ');
    if (previous && previous !== firstParent) range++;
    ranges.set(hash, range);
    previous = hash;
    // Git 2.25 omits merge diffs from log. Compare the two trees explicitly for merges only.
    const names = secondParent
      ? await repo.execText(['diff-tree', '--no-commit-id', '-r', '-z', '-M', '--name-status', firstParent, hash, '--'], { quiet: true })
      : record.slice(end + 1).replace(/^\n/, '');
    const changes = parseNameStatus(repo.root, names);
    const parents = changes.map(c => c.status === 'A' ? undefined : active.get(c.oldPath ?? c.path));
    for (const prior of parents) if (prior) active.delete(prior.path);
    changes.forEach((change, i) => {
      const prior = parents[i];
      // For a gap, a single oldest..newest comparison would include unselected commits.
      // Keep one file row, but show each contiguous range as a separate diff.
      const segments = prior?.ranges ?? (prior ? [prior] : []);
      const last = segments.at(-1);
      const adjacent = last && ranges.get(last.hash) === range;
      const chain = adjacent ? segments.slice(0, -1) : [...segments];
      const original = adjacent ? last.oldPath ?? last.path : change.oldPath ?? change.path;
      const added = adjacent ? last.status === 'A' : change.status === 'A';
      if (!added || change.status !== 'D') {
        const part: RevisionChange = { root: repo.root, path: change.path, before: adjacent ? last.before : hash + '^', hash, status: change.status };
        if (added) part.status = 'A';
        else if (change.status === 'D') part.path = original;
        else if (original !== change.path) {
          part.status = 'R';
          part.oldPath = original;
        } else if (change.status === 'R') part.status = 'M';
        chain.push(part);
      }
      if (!chain.length) return;
      const joined: PushChange = { ...chain[chain.length - 1] };
      if (chain.length > 1) joined.ranges = chain;
      if (change.status === 'D') {
        deleted.push(joined);
        return;
      }
      active.set(change.path, joined);
    });
  }
  return [...active.values(), ...deleted];
}
