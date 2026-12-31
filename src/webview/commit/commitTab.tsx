import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ActionButton, Separator, Split, Toolbar, Tree, TreeNode } from '../lib/components';
import { shortcutKey, isMac } from '../lib/keys';
import { anchorAt, MenuEntry, showMenu } from '../lib/menu';
import { t } from '../lib/l10n';
import { call, persist, persisted, send } from '../lib/rpc';
import { changeKey, CommitRepoInfo, CommitViewState, rowKey, stagedKey } from '../../shared/commitProtocol';
import { Change } from '../../shared/types';
import { allGroupKeys, countText, filesOfNodes, groupFiles, makeCheckState, NodeData } from './changesTree';
import { CommitPanel } from './commitPanel';
import { diffPreviewKey } from './diffPreview';

/** File operations address a path once, even when both sides of an MM file are selected. */
const keysOf = (changes: Change[]) => [...new Set(changes.map(changeKey))];

export function operationText(r: CommitRepoInfo, multi: boolean): string {
  const where = (text: string) => (multi ? t('{0} in {1}', text, r.name) : text);
  const head = r.rebaseHeadName;
  const target = r.operationTarget;
  switch (r.operation) {
    case 'rebase':
      return where(
        head && target ? t('Rebasing {0} onto {1}', head, target) : head ? t('Rebasing {0}', head) : target ? t('Rebasing onto {0}', target) : t('Rebasing'),
      );
    case 'merge':
      return where(target ? t('Merging {0} into {1}', target, r.branch ?? 'HEAD') : t('Merging into {0}', r.branch ?? 'HEAD'));
    case 'cherry-pick':
      return where(target ? t('Cherry-picking {0}', target) : t('Cherry-picking'));
    case 'revert':
      return where(target ? t('Reverting {0}', target) : t('Reverting'));
    case 'am':
      return where(t('Applying patches'));
    case 'bisect':
      return where(t('Bisecting'));
    default:
      return '';
  }
}

/** "Continue …" / "Abort …" links of the operation banner. */
const OPERATION_ACTIONS: Record<string, { continue: string; abort: string }> = {
  rebase: { continue: t('Continue Rebase'), abort: t('Abort Rebase') },
  merge: { continue: t('Continue Merge'), abort: t('Abort Merge') },
  'cherry-pick': { continue: t('Continue Cherry-Pick'), abort: t('Abort Cherry-Pick') },
  revert: { continue: t('Continue Revert'), abort: t('Abort Revert') },
  am: { continue: t('Continue Apply'), abort: t('Abort Apply') },
  bisect: { continue: t('Continue Bisect'), abort: t('Abort Bisect') },
};

export function CommitTab({ state, visible }: { state: CommitViewState; visible: boolean }) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(persisted<string[]>('expanded', [])));
  const [known, setKnown] = useState<Set<string>>(() => new Set(persisted<string[]>('knownGroups', [])));
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [included, setIncluded] = useState<Set<string>>(new Set(state.included));
  useEffect(() => setIncluded(new Set(state.included)), [state.included]);

  const { settings, repos } = state;
  const multiRepo = repos.length > 1;
  const staging = settings.stagingArea;
  const groupOpts = { groupByDirectory: settings.groupByDirectory, groupByRepository: settings.groupByRepository, repos };
  /** Rows of split files (`file key \0 list id`): show how many changes of the file they commit. */
  const splitHint = (c: Change & { inclusionKey?: string }) => {
    if (!c.inclusionKey) return undefined;
    const sel = state.chunkSelections?.[c.inclusionKey];
    const n = sel?.selected.filter(r => r.length).length ?? 0;
    return n ? t('{0} of {1} changes', n, sel!.selected.length) : undefined;
  };
  const fileOpts = { ...groupOpts, checkable: true, hint: splitHint, fileKey: rowKey };

  const nodes = useMemo(() => {
    const out: TreeNode<NodeData>[] = [];
    if (state.conflicts.length) {
      out.push({
        key: 'conflicts',
        label: t('Merge Conflicts'),
        text: t('Merge Conflicts'),
        hint: (
          <>
            {countText(state.conflicts.length)}
            <span class="conflict-link" onClick={e => (e.stopPropagation(), send('resolveConflicts', {}))}>
              {t('Resolve')}
            </span>
          </>
        ),
        labelClass: 'st-U',
        children: groupFiles(state.conflicts, 'conflicts/', { ...groupOpts, checkable: false }),
        data: { kind: 'conflicts' },
      });
    }
    if (staging) {
      // Staging area mode: the index (Staged) and the work tree (Unstaged) are the two groups. Changelists are kept
      // (switching back restores them) but not shown.
      const stagedKeys = new Set(state.staged.map(c => changeKey(c)));
      if (state.staged.length) {
        out.push({
          key: 'staged',
          label: t('Staged'),
          text: t('Staged'),
          hint: countText(state.staged.length),
          checkable: true,
          children: groupFiles(state.staged, 'staged/', fileOpts),
          data: { kind: 'staged' },
        });
      }
      const unstaged = state.changelists.flatMap(l => l.changes).filter(c => !stagedKeys.has(changeKey(c)) || (!!c.workTree && c.workTree !== '.'));
      const group: TreeNode<NodeData> = {
        key: 'unstaged',
        label: t('Unstaged'),
        text: t('Unstaged'),
        hint: countText(unstaged.length + state.unversioned.length),
        checkable: false,
        children: groupFiles([...unstaged, ...state.unversioned], 'unstaged/', { ...fileOpts, checkable: false }),
        data: { kind: 'changelist', id: 'unstaged' },
      };
      out.push(group);
      if (state.ignored.length) {
        out.push({
          key: 'ignored',
          label: t('Ignored Files'),
          text: t('Ignored Files'),
          hint: countText(state.ignored.length),
          children: groupFiles(state.ignored, 'ignored/', { ...groupOpts, checkable: false }),
          data: { kind: 'ignored' },
        });
      }
      return out;
    }
    for (const l of state.changelists) {
      out.push({
        key: `cl:${l.id}`,
        label: l.name,
        text: l.name,
        bold: l.isDefault && state.changelists.length > 1,
        hint: countText(l.changes.length),
        checkable: true,
        tip: l.comment || undefined,
        children: groupFiles(l.changes, `cl:${l.id}/`, fileOpts),
        data: { kind: 'changelist', id: l.id },
      });
    }
    if (state.unversioned.length) {
      out.push({
        key: 'unversioned',
        label: t('Unversioned Files'),
        text: t('Unversioned Files'),
        hint: countText(state.unversioned.length),
        checkable: true,
        children: groupFiles(state.unversioned, 'unversioned/', { ...groupOpts, checkable: true }),
        data: { kind: 'unversioned' },
      });
    }
    if (state.ignored.length) {
      out.push({
        key: 'ignored',
        label: t('Ignored Files'),
        text: t('Ignored Files'),
        hint: countText(state.ignored.length),
        children: groupFiles(state.ignored, 'ignored/', { ...groupOpts, checkable: false }),
        data: { kind: 'ignored' },
      });
    }
    return out;
  }, [state, settings.groupByDirectory, settings.groupByRepository]);

  // Changelists and conflict nodes start expanded; directory nodes too.
  useEffect(() => {
    const next = new Set(expanded);
    const nextKnown = new Set(known);
    let changed = false;
    const visit = (list: TreeNode<NodeData>[]) => {
      for (const n of list) {
        if (!n.children) continue;
        if (!nextKnown.has(n.key)) {
          nextKnown.add(n.key);
          if (n.key !== 'unversioned' && n.key !== 'ignored') next.add(n.key);
          changed = true;
        }
        visit(n.children);
      }
    };
    visit(nodes);
    if (changed) {
      setExpanded(next);
      setKnown(nextKnown);
      persist('expanded', [...next]);
      persist('knownGroups', [...nextKnown].slice(-2000));
    }
  }, [nodes]);

  const checkState = useMemo(() => makeCheckState(included, rowKey), [included, nodes]);

  const allNodes = useMemo(() => {
    const m = new Map<string, TreeNode<NodeData>>();
    const visit = (list: TreeNode<NodeData>[]) => list.forEach(n => (m.set(n.key, n), n.children && visit(n.children)));
    visit(nodes);
    return m;
  }, [nodes]);

  const selectedNodes = () => [...selection].map(k => allNodes.get(k)).filter((n): n is TreeNode<NodeData> => !!n);
  const selectedFiles = () => filesOfNodes(selectedNodes());
  /** The repository of the first selected file or repository node: the one the Stash dialog starts with. */
  const rootOf = (sel: TreeNode<NodeData>[]) => filesOfNodes(sel)[0]?.root ?? (sel.find(n => n.data?.kind === 'repo')?.data as { root?: string } | undefined)?.root;
  const stashChanges = (sel: TreeNode<NodeData>[]) => send('stashChanges', { root: rootOf(sel) });
  const selectedChangelist = () => {
    const n = selectedNodes().find(x => x.data?.kind === 'changelist');
    if (n) return state.changelists.find(l => l.id === (n.data as { id: string }).id);
    const f = selectedFiles()[0];
    return f ? state.changelists.find(l => l.files.includes(changeKey(f))) : undefined;
  };
  const committable = (f: Change) => staging ? rowKey(f) === stagedKey(f) : f.status !== 'U' && f.status !== '!';
  const onCheck = (n: TreeNode<NodeData>, value: boolean) => {
    const keys = filesOfNodes([n]).filter(committable).map(rowKey);
    if (!keys.length) return;
    setIncluded(current => {
      const next = new Set(current);
      keys.forEach(k => (value ? next.add(k) : next.delete(k)));
      return next;
    });
    send('setIncluded', { keys, value });
  };

  const showDiff = (files = selectedFiles()) => files.length && send('showDiff', { keys: files.map(rowKey) });
  const openSource = (files = selectedFiles()) => files.length && send('openSource', { keys: keysOf(files) });
  // Show Diff Preview: the diff editor follows the selected file. Waits briefly so that holding an arrow key does not
  // open every file on the way; a refresh that keeps the same file selected does not reopen it.
  const previewKey = settings.showDiffPreview ? diffPreviewKey(selectedNodes()) : undefined;
  const previewed = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!previewKey) return void (previewed.current = undefined);
    if (previewKey === previewed.current) return;
    const timer = setTimeout(() => {
      previewed.current = previewKey;
      send('previewDiff', { key: previewKey });
    }, 120);
    return () => clearTimeout(timer);
  }, [previewKey]);

  const rollback = () => send('rollback', { keys: keysOf(selectedFiles().filter(f => f.status !== '?')) });

  const contextMenu = (e: MouseEvent, sel: TreeNode<NodeData>[]) => {
    const files = filesOfNodes(sel);
    const keys = keysOf(files);
    const conflicts = files.filter(f => f.status === 'U');
    const unversioned = files.filter(f => f.status === '?');
    const tracked = files.filter(f => f.status !== '?' && f.status !== '!' && f.status !== 'U');
    const list = selectedChangelist();
    const listNode = sel.find(n => n.data?.kind === 'changelist');
    const single = files.length === 1 ? files[0] : undefined;
    const entries: MenuEntry[] = [];
    const inOperation = state.repos.some(r => r.operation !== 'none');
    const revertResolved: MenuEntry = { label: t('Revert Resolved'), icon: 'vcs/revert', disabled: !inOperation || !tracked.length, action: () => send('revertResolved', { keys: keysOf(tracked) }) };
    const rollbackFile: MenuEntry = { label: t('Rollback File…'), disabled: !tracked.length, action: () => send('rollback', { keys: keysOf(tracked) }) };
    const localHistory: MenuEntry = {
      label: t('Local History'),
      children: [
        { label: t('Show History…'), disabled: !single, action: () => send('localHistory', { key: changeKey(single!), action: 'show' }) },
        { label: t('Show History for Selection…'), disabled: true },
        { separator: true },
        { label: t('Show Project History…'), action: () => send('localHistory', { key: '', action: 'project' }) },
        { label: t('Recent Changes'), shortcut: 'Alt+Shift+C', action: () => send('localHistory', { key: '', action: 'recent' }) },
        { label: t('Put Label…'), action: () => send('localHistory', { key: '', action: 'label' }) },
      ],
    };
    if (conflicts.length) {
      entries.push(
        { label: t('Merge…'), icon: 'vcs/merge', disabled: conflicts.length !== 1, action: () => send('mergeConflict', { key: changeKey(conflicts[0]) }) },
        { label: t('Accept Theirs'), action: () => send('acceptTheirs', { keys: keysOf(conflicts) }) },
        { label: t('Accept Yours'), action: () => send('acceptYours', { keys: keysOf(conflicts) }) },
        { separator: true },
      );
    }
    // Chunks: a modified text file can be committed (or staged) change by change.
    const chunkable = files.length === 1 && single?.status === 'M' && !single.oldPath ? single : undefined;
    if (staging) {
      const stagedHere = files.filter(committable).map(stagedKey);
      const unstagedHere = files.filter(f => !committable(f) && f.status !== '!' && f.status !== 'U').map(changeKey);
      entries.push(
        { label: t('Stage All'), action: () => send('stageAll', { tracked: false }) },
        { label: t('Stage All Tracked'), action: () => send('stageAll', { tracked: true }) },
        { label: t('Stage'), disabled: !unstagedHere.length, action: () => send('stageFiles', { keys: unstagedHere }) },
        { label: t('Unstage'), disabled: !stagedHere.length, action: () => send('unstageFiles', { keys: stagedHere }) },
        { label: t('Staged and Local Changes'), disabled: !chunkable, action: () => send('chunkDialog', { key: changeKey(chunkable!) }) },
        { label: t('Compare HEAD, Staged and Local Versions'), disabled: !chunkable, action: () => send('compareVersions', { key: changeKey(chunkable!) }) },
        { separator: true },
      );
    } else if (chunkable) {
      // A split row (its changelist-specific key) edits the chunk selection; the file row opens the editor.
      const split = (single as Change & { inclusionKey?: string }).inclusionKey;
      entries.push(
        {
          label: t('Select Changes to Commit…'),
          icon: 'vcs/diff',
          action: () => send('chunkDialog', { key: changeKey(chunkable) }),
        },
        ...(split
          ? [{ label: t('Whole File'), action: () => send('setChunkSelection', { key: changeKey(chunkable), listId: split.slice(split.lastIndexOf('\0') + 1), selection: undefined }) }]
          : []),
        { separator: true },
      );
    }
    entries.push(
      revertResolved,
      { label: files.length > 1 ? t('Commit Files…') : t('Commit File…'), disabled: !files.every(committable) || !files.length, action: () => commitSelected(files) },
      { label: t('Rollback…'), icon: 'vcs/revert', shortcut: 'Ctrl+Alt+Z', disabled: !tracked.length, action: () => send('rollback', { keys: keysOf(tracked) }) },
      rollbackFile,
      { label: t('Move to Another Changelist…'), shortcut: 'Alt+Shift+M', disabled: !tracked.length, action: () => send('moveToChangelist', { keys: keysOf(tracked) }) },
      { label: t('Show Diff'), icon: 'vcs/diff', shortcut: 'Ctrl+D', disabled: !files.length, action: () => showDiff(files) },
      { label: t('Jump to Source'), shortcut: 'F4', disabled: !files.some(f => f.status !== 'D'), action: () => openSource(files) },
      {
        label: t('Copy Path/Reference…'),
        disabled: !files.length,
        children: [
          { label: t('Absolute Path'), action: () => send('copyPath', { keys, kind: 'absolute' }) },
          { label: t('File Name'), action: () => send('copyPath', { keys, kind: 'name' }) },
          { separator: true },
          { label: t('Path with Line Number'), action: () => send('copyPath', { keys, kind: 'lineNumber' }) },
          { label: t('Path from Content Root'), action: () => send('copyPath', { keys, kind: 'contentRoot' }) },
          { label: t('Path From Repository Root'), action: () => send('copyPath', { keys, kind: 'repo' }) },
          { separator: true },
          { label: t('Copy Reference'), action: () => send('copyPath', { keys, kind: 'reference' }) },
        ],
      },
      { separator: true },
      { label: t('Delete'), shortcut: 'Delete', disabled: !files.some(f => f.status !== 'D'), action: () => send('deleteFiles', { keys }) },
      { label: t('Add to VCS'), shortcut: 'Ctrl+Alt+A', disabled: !unversioned.length, action: () => send('addToVcs', { keys: keysOf(unversioned) }) },
      { label: t('Add to .gitignore'), disabled: !unversioned.length, action: () => send('ignore', { keys: keysOf(unversioned) }) },
      { label: t('Remove from VCS'), icon: 'general/remove', disabled: !tracked.length, action: () => send('removeFromVcs', { keys: keysOf(tracked) }) },
      { separator: true },
      { label: t('New Changelist…'), icon: 'general/add', action: () => send('newChangelist', { keys: keysOf(tracked) }) },
      {
        label: t('Delete Changelist'),
        icon: 'general/remove',
        disabled: !listNode || state.changelists.length <= 1,
        action: () => list && send('removeChangelist', { id: list.id }),
      },
      { label: t('Set Active Changelist'), icon: 'actions/selectAll', shortcut: 'Ctrl+Space', disabled: !list || list.isDefault, action: () => list && send('setActiveChangelist', { id: list.id }) },
      { label: t('Edit Changelist…'), icon: 'general/edit', shortcut: 'F2', disabled: !listNode, action: () => list && send('editChangelist', { id: list.id }) },
      { label: t('Create Patch from Local Changes…'), icon: 'vcs/patch', disabled: !files.length, action: () => send('createPatch', { keys }) },
      { label: t('Copy as Patch to Clipboard'), disabled: !files.length, action: () => send('copyPatch', { keys }) },
      { label: t('Shelve Changes…'), icon: 'vcsimpl/stash', disabled: !tracked.length && !unversioned.length, action: () => send('shelve', { keys: keysOf([...tracked, ...unversioned]) }) },
      { separator: true },
      { label: t('Refresh'), icon: 'general/refresh', action: () => send('refresh') },
      { separator: true },
      localHistory,
      {
        label: 'Git',
        children: [
          { label: files.length > 1 ? t('Commit Files…') : t('Commit File…'), disabled: !files.every(committable) || !files.length, action: () => commitSelected(files) },
          { label: t('Add'), icon: 'general/add', shortcut: 'Ctrl+Alt+A', disabled: !unversioned.length, action: () => send('addToVcs', { keys: keysOf(unversioned) }) },
          { label: t('Add to .gitignore'), disabled: !unversioned.length, action: () => send('ignore', { keys: keysOf(unversioned) }) },
          { separator: true },
          { label: t('Annotate with Git Blame'), disabled: !single || single.status === '?' || single.status === 'A', action: () => send('annotate', { key: changeKey(single!) }) },
          { label: t('Compare with Same Repository Version'), icon: 'vcs/diff', shortcut: 'Ctrl+D', disabled: !single, action: () => showDiff([single!]) },
          {
            label: t('Compare with Revision…'),
            disabled: !single || single.status === '?',
            action: () => send('gitCommand', { command: 'ideagittool.compareWithRevision', args: fileUriArg(single!) }),
          },
          {
            label: t('Compare with Branch or Tag…'),
            disabled: !single || single.status === '?',
            action: () => send('gitCommand', { command: 'ideagittool.compareWithBranch', args: fileUriArg(single!) }),
          },
          { label: t('Show History'), icon: 'general/history', disabled: !single || single.status === '?', action: () => send('showHistory', { key: changeKey(single!) }) },
          { separator: true },
          { label: t('Rollback…'), icon: 'vcs/revert', shortcut: 'Ctrl+Alt+Z', disabled: !tracked.length, action: () => send('rollback', { keys: keysOf(tracked) }) },
          rollbackFile,
          { label: t('Stash Changes…'), icon: 'vcsimpl/stashChanges', action: () => stashChanges(sel) },
          { separator: true },
          { label: t('Resolve Conflicts…'), disabled: !state.conflicts.length, action: () => send('resolveConflicts', {}) },
          revertResolved,
        ],
      },
    );
    // Like IntelliJ popups, actions that are not applicable are hidden.
    showMenu(hideDisabled(entries), anchorAt(e));
  };

  const [commitTrigger, setCommitTrigger] = useState(0);
  const commitSelected = (files: Change[]) => {
    const keys = files.filter(committable).map(rowKey);
    setIncluded(new Set(keys));
    send('setIncludedExactly', { keys });
    setCommitTrigger(x => x + 1);
  };

  const onKeyDown = (e: KeyboardEvent, sel: TreeNode<NodeData>[]) => {
    const files = filesOfNodes(sel);
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && e.key.toLowerCase() === 'd') return void showDiff(files), true;
    if (e.key === 'F4') return void openSource(files), true;
    // Ctrl+K: the `focusedView` keybinding does not see focus inside the webview, so move to the message here.
    if (ctrl && !e.altKey && !e.shiftKey && shortcutKey(e) === 'k') return void document.querySelector<HTMLElement>('.commit-panel .text-area')?.focus(), true;
    if (e.key === 'Enter') {
      if (sel.length === 1 && sel[0].children) return false;
      if (settings.doubleClick === 'source') openSource(files);
      else showDiff(files);
      return true;
    }
    if (e.key === 'Delete' || (isMac && e.key === 'Backspace' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey)) return void send('deleteFiles', { keys: keysOf(files) }), true;
    if (ctrl && e.altKey && shortcutKey(e) === 'z') return void rollback(), true;
    if (ctrl && e.altKey && shortcutKey(e) === 'a') return void send('addToVcs', { keys: keysOf(files.filter(f => f.status === '?')) }), true;
    if (e.altKey && e.shiftKey && shortcutKey(e) === 'm') return void send('moveToChangelist', { keys: keysOf(files) }), true;
    if (e.key === 'F2') {
      const l = selectedChangelist();
      if (l) send('editChangelist', { id: l.id });
      return true;
    }
    if (ctrl && e.key === ' ') {
      const l = selectedChangelist();
      if (l) send('setActiveChangelist', { id: l.id });
      return true;
    }
    if (ctrl && e.shiftKey && e.key.toLowerCase() === 'h') return void send('shelveSilently', { keys: keysOf(files) }), true;
    return false;
  };

  const viewOptions = (): MenuEntry[] => [
    { separator: true, label: t('Group By') },
    { label: t('Directory'), checked: settings.groupByDirectory, action: () => send('setSettings', { groupByDirectory: !settings.groupByDirectory }) },
    ...(multiRepo ? [{ label: t('Repository'), checked: settings.groupByRepository, action: () => send('setSettings', { groupByRepository: !settings.groupByRepository }) }] : []),
    { separator: true, label: t('Show') },
    { label: t('Ignored Files'), icon: settings.showIgnored ? undefined : 'actions/toggleVisibility', checked: settings.showIgnored, action: () => send('setSettings', { showIgnored: !settings.showIgnored }) },
    { separator: true },
    // IntelliJ: Settings → Version Control → Git → "Enable staging area". Changelists are kept and come back.
    ...(staging ? [{ label: t('Commit All when Nothing Is Staged'), checked: state.commitAllWhenEmpty, action: () => send('setCommitAll', !state.commitAllWhenEmpty) }] : []),
    { label: t('Enable Staging Area'), checked: staging, action: () => send('setSettings', { stagingArea: !staging }) },
  ];

  const changelistMenu = (): MenuEntry[] => {
    const list = selectedChangelist();
    const tracked = selectedFiles().filter(f => f.status !== '?' && f.status !== '!' && f.status !== 'U');
    const listSelected = selectedNodes().some(n => n.data?.kind === 'changelist');
    return [
      { label: t('New Changelist…'), icon: 'general/add', action: () => send('newChangelist', { keys: keysOf(tracked) }) },
      { label: t('Edit Changelist…'), icon: 'general/edit', shortcut: 'F2', disabled: !list, action: () => list && send('editChangelist', { id: list.id }) },
      { label: t('Delete Changelist'), icon: 'general/remove', disabled: !listSelected || state.changelists.length <= 1, action: () => list && send('removeChangelist', { id: list.id }) },
      { label: t('Set Active Changelist'), icon: 'actions/selectAll', shortcut: 'Ctrl+Space', disabled: !list || list.isDefault, action: () => list && send('setActiveChangelist', { id: list.id }) },
      { label: t('Move to Another Changelist…'), shortcut: 'Alt+Shift+M', disabled: !tracked.length, action: () => send('moveToChangelist', { keys: keysOf(tracked) }) },
    ];
  };

  const ops = repos.filter(r => r.operation !== 'none');

  return (
    <>
      <Toolbar class="changes-toolbar">
        <ActionButton icon="general/refresh" tip={t('Refresh')} onClick={() => send('refresh')} />
        <ActionButton icon="vcs/revert" tip={t('Rollback…')} shortcut="Ctrl+Alt+Z" onClick={rollback} />
        <ActionButton icon="vcs/diff" tip={t('Show Diff')} shortcut="Ctrl+D" disabled={!selectedFiles().length} onClick={() => showDiff()} />
        <ActionButton icon="vcs/changelist" tip={t('Changelists')} menu={changelistMenu} />
        <ActionButton icon="vcs/shelve" tip={t('Shelve Silently')} shortcut="Ctrl+Shift+H" onClick={() => send('shelveSilently', { keys: keysOf(selectedFiles()) })} />
        <ActionButton icon="vcsimpl/stashChanges" tip={t('Stash Changes…')} onClick={() => stashChanges(selectedNodes())} />
        <ActionButton icon="general/show" tip={t('View Options')} menu={viewOptions} />
        <Separator />
        <ActionButton icon="general/locate" tip={t('Select Opened File in Changes View')} onClick={() => selectOpened()} />
        <ActionButton
          icon="general/expandAll"
          tip={t('Expand All')}
          onClick={() => {
            const next = new Set([...expanded, ...allGroupKeys(nodes)]);
            setExpanded(next);
            persist('expanded', [...next]);
          }}
        />
        <ActionButton
          icon="general/collapseAll"
          tip={t('Collapse All')}
          onClick={() => {
            setExpanded(new Set());
            persist('expanded', []);
          }}
        />
      </Toolbar>
      {ops.map(r => (
        <div class="banner operation-banner" key={r.root}>
          <span>{operationText(r, multiRepo)}</span>
          <span class="spacer" />
          {state.conflicts.some(c => c.root === r.root) ? (
            <span class="link" onClick={() => send('resolveConflicts', { root: r.root })}>
              {t('Resolve…')}
            </span>
          ) : (
            r.operation !== 'bisect' && (
              <span class="link" onClick={() => send('operation', { action: 'continue', root: r.root })}>
                {OPERATION_ACTIONS[r.operation]?.continue}
              </span>
            )
          )}
          {(r.operation === 'rebase' || r.operation === 'cherry-pick' || r.operation === 'revert') && (
            <span class="link" onClick={() => send('operation', { action: 'skip', root: r.root })}>
              {t('Skip Commit')}
            </span>
          )}
          <span class="link" onClick={() => send('operation', { action: 'abort', root: r.root })}>
            {OPERATION_ACTIONS[r.operation]?.abort}
          </span>
        </div>
      ))}
      {state.conflicts.length > 0 && ops.length === 0 && (
        <div class="banner warning">
          <span>{t('Cannot proceed due to merge conflicts')}</span>
          <span class="spacer" />
          <span class="link" onClick={() => send('resolveConflicts', {})}>
            {t('Resolve…')}
          </span>
        </div>
      )}
      <Split vertical persistKey="commit-panel" initial={290} second min={120}>
        <Tree<NodeData>
          class="changes-tree"
          nodes={nodes}
          expanded={expanded}
          onExpandedChange={e => {
            setExpanded(e);
            persist('expanded', [...e]);
          }}
          selection={selection}
          onSelectionChange={setSelection}
          checkState={checkState}
          onCheck={onCheck}
          onOpen={n => {
            if (n.data?.kind !== 'file') return;
            if (settings.doubleClick === 'source') openSource([n.data.change]);
            else showDiff([n.data.change]);
          }}
          onContextMenu={contextMenu}
          onKeyDown={onKeyDown}
          draggable
          onDrop={(target, keys) => {
            if (staging) {
              // Drag onto "Staged" stages, onto "Unstaged" unstages (IntelliJ: drag between the two groups).
              const dest = target.data;
              if (dest?.kind === 'file' && (dest.change.status === '!' || dest.change.status === 'U')) return;
              const toIndex = dest?.kind === 'file' ? committable(dest.change) : dest?.kind === 'staged' || target.key.startsWith('staged/');
              if (!toIndex && dest?.kind !== 'file' && target.key !== 'unstaged' && !target.key.startsWith('unstaged/')) return;
              const sources = keys.map(k => allNodes.get(k)).filter((n): n is TreeNode<NodeData> => !!n);
              const files = filesOfNodes(sources).filter(f => !['!', 'U'].includes(f.status) && committable(f) !== toIndex);
              if (files.length) send(toIndex ? 'stageFiles' : 'unstageFiles', { keys: files.map(rowKey) });
              return;
            }
            const listNode = target.data?.kind === 'changelist' ? target : undefined;
            const id = listNode ? (listNode.data as { id: string }).id : state.changelists.find(l => target.data?.kind === 'file' && l.files.includes(changeKey(target.data.change)))?.id;
            if (!id) return;
            const files = filesOfNodes(keys.map(k => allNodes.get(k)).filter((n): n is TreeNode<NodeData> => !!n)).filter(f => f.status !== '?');
            if (files.length) send('moveToChangelist', { keys: files.map(changeKey), listId: id });
          }}
          emptyText={
            <>
              <div>{t('No changes')}</div>
              <div class="secondary" style={{ marginTop: '4px' }}>
                {t('Modified files will appear here')}
              </div>
            </>
          }
        />
        <CommitPanel state={state} included={included} commitTrigger={commitTrigger} visible={visible} />
      </Split>
    </>
  );

  function selectOpened() {
    call<string | undefined>('activeFileKey').then(k => {
      if (!k || !allNodes.has(k)) return;
      setSelection(new Set([k]));
    });
  }
}

function hideDisabled(entries: MenuEntry[]): MenuEntry[] {
  return entries.filter(e => e.separator || !e.disabled).map(e => (!e.separator && e.children ? { ...e, children: hideDisabled(e.children) } : e));
}

function fileUriArg(c: Change) {
  return { $uri: `${c.root}/${c.path}` };
}
