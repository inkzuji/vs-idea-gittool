import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import '../lib/base.css';
import './commit.css';
import { boot, call, on, persist, persisted, send } from '../lib/rpc';
import { ActionButton, Split } from '../lib/components';
import { t } from '../lib/l10n';
import { CommitViewState } from '../../shared/commitProtocol';
import { BranchesTab } from './branchesTab';
import { CommitTab } from './commitTab';
import { ShelfTab } from './shelfTab';
import { StashTab } from './stashTab';

export type TabId = 'commit' | 'shelf' | 'stash' | 'branches';

function App() {
  const [state, setState] = useState<CommitViewState>(boot.initial.state);
  const [tab, setTab] = useState<TabId>(() => persisted<TabId>('tab', 'commit'));
  /** Bumped when the Branches tab is opened by a command (Ctrl+Shift+`): focuses its search field. */
  const [branchesFocus, setBranchesFocus] = useState(0);
  const show = (id: TabId) => {
    setTab(id);
    persist('tab', id);
    if (id === 'branches') setBranchesFocus(n => n + 1);
  };
  useEffect(() => on('state', setState), []);
  useEffect(() => on('selectTab', (id: TabId) => show(id)), []);
  useEffect(() => {
    // The view may have been created before the repositories were scanned.
    call<{ state: CommitViewState; tab?: TabId }>('ready').then(r => {
      setState(r.state);
      if (r.tab) show(r.tab);
    });
  }, []);
  const hasStashes = state.stashes.length > 0;
  const combined = state.settings.combineStashes;
  const current: TabId = tab === 'stash' && combined ? 'shelf' : tab === 'stash' && !hasStashes ? 'commit' : tab;
  const select = (id: TabId) => {
    setTab(id);
    persist('tab', id);
  };
  return (
    <>
      <div class="tw-tabs">
        <span class={`tw-tab ${current === 'commit' ? 'selected' : ''}`} onClick={() => select('commit')}>
          {t('Commit')}
        </span>
        <span class={`tw-tab ${current === 'shelf' ? 'selected' : ''}`} onClick={() => select('shelf')}>
          {combined ? t('Stashes and Shelves') : t('Shelf')}
        </span>
        {hasStashes && !combined && (
          <span class={`tw-tab ${current === 'stash' ? 'selected' : ''}`} onClick={() => select('stash')}>
            {t('Stash')}
          </span>
        )}
        <span class={`tw-tab ${current === 'branches' ? 'selected' : ''}`} onClick={() => select('branches')}>
          {t('Branches')}
        </span>
        <span style={{ flex: 1 }} />
        <ActionButton
          icon="general/moreVertical"
          tip={t('Options')}
          menu={() => [
            {
              label: t('Show Diff Preview'),
              checked: state.settings.showDiffPreview,
              action: () => send('setSettings', { showDiffPreview: !state.settings.showDiffPreview }),
            },
            {
              label: t('Show on Double-Click'),
              children: [
                { label: t('Show Diff on Double-Click'), checked: state.settings.doubleClick === 'diff', action: () => send('setSettings', { doubleClick: 'diff' }) },
                { label: t('Show Source on Double-Click'), checked: state.settings.doubleClick === 'source', action: () => send('setSettings', { doubleClick: 'source' }) },
              ],
            },
            { separator: true },
            // IntelliJ: Settings → Version Control → Git → "Enable staging area". Changelists are kept and come back.
            { label: t('Enable Staging Area'), checked: state.settings.stagingArea, action: () => send('setSettings', { stagingArea: !state.settings.stagingArea }) },
            { separator: true },
            // IntelliJ: the gear menu of the commit message area → the commit checks before committing.
            { label: t('Combine Stashes and Shelves'), checked: combined, action: () => send('setSettings', { combineStashes: !combined }) },
            { label: t('Change Shelf Location…'), action: () => send('shelfLocation') },
            { label: t('Commit Checks…'), action: () => send('configureCommitChecks') },
            { separator: true },
            { label: t('Show Git Console'), action: () => send('gitCommand', { command: 'ideagittool.showConsole' }) },
            { label: t('Show Git Log'), icon: 'general/history', action: () => send('gitCommand', { command: 'ideagittool.showLog' }) },
          ]}
        />
      </div>
      <div class="tab-body" style={{ display: current === 'commit' ? 'flex' : 'none' }}>
        <CommitTab state={state} visible={current === 'commit'} />
      </div>
      {current === 'shelf' && (
        <div class="tab-body">
          {combined && hasStashes ? (
            <Split vertical persistKey="combined-stashes" initial={220} min={80}>
              <div class="tab-body"><strong>{t('Shelf')}</strong><ShelfTab state={state} /></div>
              <div class="tab-body"><strong>{t('Stash')}</strong><StashTab state={state} /></div>
            </Split>
          ) : <ShelfTab state={state} />}
        </div>
      )}
      {current === 'stash' && (
        <div class="tab-body">
          <StashTab state={state} />
        </div>
      )}
      <div class="tab-body" style={{ display: current === 'branches' ? 'flex' : 'none' }}>
        <BranchesTab visible={current === 'branches'} focusToken={branchesFocus} />
      </div>
    </>
  );
}

render(<App />, document.getElementById('root')!);
