import type { Change, ChangeStatus } from '../shared/types';
import { splitNul } from './exec';

/** Parse --name-status -z without unquoting or splitting file names on whitespace. */
export function parseNameStatus(root: string, text: string): Change[] {
  const parts = splitNul(text);
  const changes: Change[] = [];
  for (let i = 0; i < parts.length;) {
    const token = parts[i++];
    if (!token) continue;
    const letter = token[0];
    const status: ChangeStatus = 'MADTURC'.includes(letter) ? letter as ChangeStatus : 'M';
    const oldPath = status === 'R' || status === 'C' ? parts[i++] : undefined;
    const path = parts[i++];
    if (!path || oldPath === '') continue;
    changes.push(oldPath ? { root, path, oldPath, status } : { root, path, status });
  }
  return changes;
}
