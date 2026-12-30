import type { DetailsResult, LogRepo, RowData } from '../../shared/logProtocol';
import type { Change } from '../../shared/types';
import type { TreeNode } from '../lib/components';

export function changeKey(change: Change, parent = '') {
  return [change.root, parent, change.oldPath ?? '', change.path].join('\0');
}

/** Visit each leaf once, including when both a folder and its child are selected. */
export function selectedFiles(nodes: TreeNode<{ change?: Change }>[], keys: Set<string>): Change[] {
  const files: Change[] = [];
  function visit(list: typeof nodes, inherited: boolean) {
    for (const node of list) {
      const selected = inherited || keys.has(node.key);
      if (node.children) visit(node.children, selected);
      else if (selected && node.data?.change) files.push(node.data.change);
    }
  }
  if (keys.size) visit(nodes, false);
  return files;
}

export function matchesPaths(change: Change, paths: string[], primary: string) {
  const root = change.root.replace(/\\/g, '/').replace(/\/$/, '');
  return paths.some(path => {
    const normalized = path.replace(/\\/g, '/').replace(/\/$/, '');
    const absolute = /^(?:\/|[a-z]:\/)/i.test(normalized);
    if (!absolute && change.root !== primary) return false;
    const matches = (file: string) => {
      const candidate = absolute ? `${root}/${file}` : file;
      return normalized === '.' || candidate === normalized || candidate.startsWith(normalized + '/');
    };
    return matches(change.path) || (!!change.oldPath && matches(change.oldPath));
  });
}

/** Single-root rows omit the repository index. An invalid index must never select the primary root. */
export function hashesForRoot(rows: Pick<RowData, 'r' | 'h'>[], repos: Pick<LogRepo, 'root'>[], primary: string, root: string) {
  return rows.filter(row => (row.r === undefined ? primary : repos[row.r]?.root) === root).map(row => row.h);
}

/** Only one root and one comparison can be represented by a file action. */
export function changeRevisions(details: DetailsResult, files: Change[]) {
  const first = files[0];
  if (!first || files.some(c => c.root !== first.root)) return undefined;
  const parent = details.toParents?.find(group => group.changes.includes(first));
  const source = parent?.changes ?? details.changes;
  const current = new Set(source);
  if (files.some(c => !current.has(c))) return undefined;
  if (parent) return { left: parent.parent, right: details.right };
  return details.revs ? details.revs[first.root] : { left: details.left, right: details.right };
}
