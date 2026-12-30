import { useEffect, useMemo, useState } from 'preact/hooks';
import { selectedFiles, changeKey, changeRevisions, matchesPaths } from './changeSelection';
import type { Change, CommitDetails } from '../../shared/types';
import { ActionButton, buildDirectoryTree, Split, Spacer, Toolbar, Tree, TreeNode, walkTree } from '../lib/components';
import { fileIconName } from '../lib/icons';
import { t } from '../lib/l10n';
import { anchorAt, MenuEntry } from '../lib/menu';
import { call, persisted, send } from '../lib/rpc';
import { changeAction, changesMenu, layoutMenu } from './menus';
import { refLabels, RefLabels } from './refs';
import { store, useStore } from './store';
import { formatDate } from './table';

const onDate = (ts: number) => formatDate(ts);

type CNode = TreeNode<{ change?: Change }>;

function statusTip(c: Change) {
  const names: Record<string, string> = { M: t('Modified'), A: t('Added'), D: t('Deleted'), R: t('Moved'), C: t('Copied'), T: t('Type changed') };
  return names[c.status] ?? c.status;
}

function fileNode(c: Change, flat: boolean, parent?: string): CNode {
  const name = c.path.slice(c.path.lastIndexOf('/') + 1);
  const dir = c.path.includes('/') ? c.path.slice(0, c.path.lastIndexOf('/')) : '';
  let hint: string | undefined = flat && dir ? dir : undefined;
  if (c.oldPath) hint = `${hint ? hint + '  ' : ''}${c.status === 'C' ? t('copied from {0}', c.oldPath) : t('moved from {0}', c.oldPath)}`;
  return { key: changeKey(c, parent), label: name, text: name, icon: fileIconName(c.path), labelClass: `st-${c.status}`, hint, data: { change: c }, tip: `${c.path}\n${statusTip(c)}` };
}

function ChangesTree() {
  const s = useStore();
  const d = s.details;
  const grouped = s.settings.changesGroupByDirectory;
  const [selected, setSelected] = useState<{ nodes: CNode[]; keys: Set<string> }>();
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const paths = s.settings.showOnlyAffectedChanges ? s.filters.paths : undefined;
  const visible = (list: Change[]) => paths?.length ? list.filter(c => matchesPaths(c, paths, s.root)) : list;
  const nodes = useMemo((): CNode[] => {
    if (!d) return [];
    if (d.toParents) {
      return d.toParents.map(tp => {
        const list = visible(tp.changes);
        return {
          key: `parent:${tp.parent}`,
          label: t('Changes to {0}', tp.parent.slice(0, 8)),
          icon: 'vcs/changelist',
          hint: list.length === 1 ? t('{0} file', 1) : t('{0} files', list.length),
          children: buildDirectoryTree(list, c => fileNode(c, !grouped, tp.parent), `${tp.parent}:`, { flat: !grouped }) as CNode[],
        };
      });
    }
    const changes = visible(d.changes);
    const n = changes.length;
    if (!n) return [];
    const roots = [...new Set(changes.map(c => c.root))];
    const byRepo = s.init.multi && s.settings.changesGroupByRepository && roots.length > 0;
    const children: CNode[] = byRepo
      ? roots.map(root => {
          const name = s.repositoryLabel(root);
          const list = changes.filter(c => c.root === root);
          return {
            key: `repo:${root}`,
            label: name,
            text: name,
            icon: 'nodes/folder',
            hint: list.length === 1 ? t('{0} file', 1) : t('{0} files', list.length),
            children: buildDirectoryTree(list, c => fileNode(c, !grouped), `${root}:`, { flat: !grouped }) as CNode[],
          };
        })
      : (buildDirectoryTree(changes, c => fileNode(c, !grouped), '', { flat: !grouped }) as CNode[]);
    return [
      {
        key: 'root',
        label: n === 1 ? t('{0} file', 1) : t('{0} files', n),
        text: '',
        icon: 'nodes/folder',
        labelClass: 'secondary',
        children,
      },
    ];
  }, [paths, grouped, d, s.settings.changesGroupByRepository, s.repos]);

  const expanded = useMemo(() => {
    const all = new Set<string>();
    walkTree(nodes, n => n.children && !collapsed.has(n.key) && all.add(n.key));
    return all;
  }, [nodes, collapsed]);

  // A selection belongs to the exact tree that was displayed, including its filters and revision.
  const selection = selected?.nodes === nodes ? selected.keys : new Set<string>();
  const collapseAll = () => {
    const keys = new Set<string>();
    walkTree(nodes, n => n.children && n.key !== 'root' && keys.add(n.key));
    setCollapsed(keys);
  };
  const files = selectedFiles(nodes, selection);
  const groupMenu = (): MenuEntry[] => [
    {
      label: t('Group By'),
      icon: 'general/show',
      children: [
        { separator: true, label: t('Group By') },
        { label: t('Directory'), checked: s.settings.changesGroupByDirectory, action: () => store.updateSettings({ changesGroupByDirectory: !s.settings.changesGroupByDirectory }) },
        { label: t('Repository'), checked: s.init.multi && s.settings.changesGroupByRepository, disabled: !s.init.multi, action: () => store.updateSettings({ changesGroupByRepository: !s.settings.changesGroupByRepository }) },
      ],
    },
    layoutMenu(),
  ];
  const canAct = !!s.details && !s.detailsLoading && !!changeRevisions(s.details, files);
  return (
    <div class="right" style={{ height: '100%' }}>
      <Toolbar>
        <ActionButton icon="vcs/diff" tip={t('Show Diff')} shortcut="Ctrl+D" disabled={!canAct} onClick={() => changeAction('diff', files)} />
        <ActionButton icon="vcs/revert" tip={t('Revert Selected Changes')} disabled={!canAct} onClick={() => changeAction('revertSelected', files)} />
        <ActionButton icon="general/history" tip={t('History Up to Here')} disabled={!canAct || files.length !== 1} onClick={() => changeAction('historyUpToHere', files)} />
        {s.filters.paths.length > 0 && (
          <ActionButton icon="nodes/folder" tip={t('Show Only Affected Changes')} toggled={s.settings.showOnlyAffectedChanges} onClick={() => store.updateSettings({ showOnlyAffectedChanges: !s.settings.showOnlyAffectedChanges })} />
        )}
        <ActionButton icon="general/show" tip={t('View Options')} menu={groupMenu} />
        <Spacer />
        <ActionButton icon="general/expandAll" tip={t('Expand All')} onClick={() => setCollapsed(new Set())} />
        <ActionButton icon="general/collapseAll" tip={t('Collapse All')} onClick={collapseAll} />
      </Toolbar>
      {renderTree()}
    </div>
  );

  function renderTree() {
    if (!d) {
      return <div class="changes-empty">{s.selection.size ? (s.detailsLoading ? '' : t('Select commit to view changes')) : t('No commits selected')}</div>;
    }
    if (!nodes.length) {
      const merge = s.selection.size === 1 && (s.selectedRows()[0]?.p.length ?? 0) > 1;
      return (
        <div class="changes-empty">
          {merge ? (
            <>
              {t('No merged conflicts.')}
              <br />
              <span class="link" onClick={() => ((store.showChangesToParents = true), void store.loadDetails())}>
                {t('Show changes to parents')}
              </span>
            </>
          ) : s.settings.showOnlyAffectedChanges && s.filters.paths.length ? (
            <>
              {t('No changes that affect selected paths.')}
              <br />
              <span class="link" onClick={() => store.updateSettings({ showOnlyAffectedChanges: false })}>
                {t('Show changes for all paths')}
              </span>
            </>
          ) : (
            t('No changes')
          )}
        </div>
      );
    }

    return (
      <Tree<{ change?: Change }>
        nodes={nodes}
        expanded={expanded}
        onExpandedChange={e => {
          const c = new Set<string>();
          walkTree(nodes, n => n.children && !e.has(n.key) && c.add(n.key));
          setCollapsed(c);
        }}
        selection={selection}
        onSelectionChange={(sel, lead) => {
          setSelected({ nodes, keys: sel });
          // The diff preview follows the selected file.
          if (lead?.data?.change && store.previewChange !== lead.data.change) {
            store.previewChange = lead.data.change;
            store.emit();
            if (sel.size === 1) changeAction('followDiff', [lead.data.change]);
          }
        }}
        onOpen={n => n.data?.change && changeAction('diff', [n.data.change])}
        onKeyDown={(e, sel) => {
          const ch = selectedFiles(nodes, new Set(sel.map(n => n.key)));
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') {
            changeAction('diff', ch);
            return true;
          }
          if (e.key === 'F4') {
            changeAction('editSource', ch);
            return true;
          }
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
            changeAction('copyPath', ch);
            return true;
          }
        }}
        onContextMenu={(e, sel) => changesMenu(anchorAt(e), selectedFiles(nodes, new Set(sel.map(n => n.key))))}
        emptyText={t('No changes')}
      />
    );
  }
}

/** Commit details (CommitDetailsPanel): message, hash/author/date, references, containing branches. */
function Details() {
  const s = useStore();
  const d = s.details;
  if (!d || !d.details.length) return <div class="details" />;
  const shown = d.details;
  return (
    <div class="details">
      {s.selection.size > shown.length && <div class="secondary">{t('(showing {0} of {1} selected commits)', shown.length, s.selection.size)}</div>}
      {shown.map((c, i) => (
        <div key={s.key(c.hash, c.root)}>
          {i > 0 && <div class="commit-sep" />}
          <CommitInfo c={c} single={shown.length === 1} />
        </div>
      ))}
    </div>
  );
}

function linkify(text: string) {
  const parts = text.split(/(https?:\/\/[^\s)]+)/g);
  return parts.map((p, i) =>
    i % 2 ? (
      <a key={i} onClick={() => send('openUrl', p)}>
        {p}
      </a>
    ) : (
      p
    ),
  );
}

function CommitInfo({ c, single }: { c: CommitDetails; single: boolean }) {
  const s = useStore();
  const [branches, setBranches] = useState<string[] | undefined>();
  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    setBranches(undefined);
    setShowAll(false);
    if (!single) return;
    let live = true;
    void call<string[]>('containing', s.key(c.hash, c.root)).then(b => live && setBranches(b));
    return () => {
      live = false;
    };
  }, [c.hash, c.root, single]);
  const [subject, ...rest] = c.body.split('\n');
  const body = rest.join('\n').replace(/^\n+/, '');
  const labels = refLabels(c.refs, { compact: s.settings.compactRefs, showTagNames: true, currentBranch: s.currentBranch });
  const committedDiffers = c.committerName !== c.authorName || Math.abs(c.commitDate - c.authorDate) > 1;
  const sig = c.signature && c.signature !== 'N' ? c.signature : undefined;
  return (
    <>
      <div class="subject-line">{linkify(subject || c.subject)}</div>
      {body && <div class="body">{linkify(body)}</div>}
      <div class="meta">
        <span class="link hash" data-tip={t('Copy Revision Number')} onClick={() => send('copy', c.hash)}>
          {c.hash.slice(0, 8)}
        </span>{' '}
        {c.authorName}{' '}
        <a href={`mailto:${c.authorEmail}`}>&lt;{c.authorEmail}&gt;</a> {t('on {0}', onDate(c.authorDate))}
        {committedDiffers && (
          <div class="committer">
            {c.committerName !== c.authorName ? t('committed by {0} on {1}', c.committerName, onDate(c.commitDate)) : t('committed on {0}', onDate(c.commitDate))}
          </div>
        )}
      </div>
      {sig && (
        <div class="section">
          <span class="sig" style={sig === 'G' ? undefined : { color: 'var(--fg-warning)' }}>
            {sig === 'G' ? '✔ ' + (c.signer ? t('Signed by {0}', c.signer) : t('Signed')) : sig === 'B' ? '✘ ' + (c.signer ? t('Bad signature by {0}', c.signer) : t('Bad signature')) : '? ' + (c.signer ? t('Signature cannot be verified by {0}', c.signer) : t('Signature cannot be verified'))}
          </span>
        </div>
      )}
      {labels.length > 0 && (
        <div class="section">
          <RefLabels labels={labels} left />
        </div>
      )}
      {single && (
        <div class="section branch-list">
          {branches === undefined ? (
            <span class="secondary">{t('In branches: loading…')}</span>
          ) : branches.length === 0 ? (
            <span>{t('Not in any branch')}</span>
          ) : (
            <>
              {branches.length === 1 ? t('In {0} branch:', 1) : t('In {0} branches:', branches.length)}{' '}
              {showAll || branches.length <= 3 ? branches.join(', ') : `${branches.slice(0, 3).join(', ').slice(0, 30)}…`}{' '}
              {branches.length > 3 && (
                <span class="link" onClick={() => setShowAll(!showAll)}>
                  {showAll ? t('Hide') : t('Show all')}
                </span>
              )}
            </>
          )}
        </div>
      )}
    </>
  );
}

export function RightPanel() {
  const s = useStore();
  const tree = <ChangesTree />;
  if (!s.settings.showDetails) return tree;
  return (
    <Split vertical persistKey="details" initial={persisted('detailsHeight', 240)} second min={60}>
      {tree}
      <Details />
    </Split>
  );
}
