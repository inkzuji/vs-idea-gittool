import { useState } from 'preact/hooks';
import { Button, Checkbox } from '../../../lib/components';
import { t } from '../../../lib/l10n';
import { call } from '../../../lib/rpc';
import { ChunkEditorState, CommitChunk } from '../../../../shared/commitProtocol';
import { DialogFrame } from '../../frame';
import { registerDialog } from '../../registry';
import './commitChunks.css';

export type { ChunkEditorState };

/** What the dialog submits: for every chunk, the selected rows and the changelist they go to. */
export interface ChunkDialogResult {
  picks: { rows: number[]; list?: string }[];
}

/** A tri-state check box (the library Checkbox has no indeterminate state and always has a label). */
function Check({ checked, mixed, onChange, tip }: { checked: boolean; mixed?: boolean; onChange: (v: boolean) => void; tip?: string }) {
  return (
    <input
      type="checkbox"
      class="chunk-check"
      checked={checked}
      ref={el => ((el as HTMLInputElement | null) && ((el as HTMLInputElement).indeterminate = !!mixed), undefined)}
      data-tip={tip}
      onChange={e => onChange((e.currentTarget as HTMLInputElement).checked)}
    />
  );
}

const text = (s?: string) => (s ?? '').replace(/\r?\n$/, '');
/** CRLF is kept as is by the commit; show the marker so that mixed endings are visible. */
const crlf = (s?: string) => !!s && s.includes('\r\n');

/**
 * "Select Changes to Commit" (IntelliJ): the diff of one file, every change and every changed line with a
 * check box, and the changelist each change goes to. Unselected changes stay in the working tree.
 * In staging area mode the dialog shows the staged and the unstaged changes with Stage / Unstage per change.
 */
registerDialog<{ state: ChunkEditorState }>('commit.chunks', ({ props, submit, cancel }) => {
  const [state, setState] = useState(props.state);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const staging = state.staging;
  const [selected, setSelected] = useState<number[][]>(() => state.selected.map(r => [...r]));
  const [owners, setOwners] = useState<(string | undefined)[]>(() => [...state.owners]);
  const file = state.path.slice(state.path.lastIndexOf('/') + 1);
  const activeList = state.activeList ?? state.lists[0]?.id;

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  // Stage / Unstage write the index; the diff is reloaded from the host afterwards.
  const stage = (id: string) => act(async () => setState(await call<ChunkEditorState>('stage', { id })));
  const unstage = (id: string) => act(async () => setState(await call<ChunkEditorState>('unstage', { id })));

  const assign = (ci: number, rows: number[], list: string | undefined) => {
    const s = selected.map(r => [...r]);
    s[ci] = rows;
    setSelected(s);
    const o = [...owners];
    o[ci] = rows.length ? (list ?? activeList) : undefined;
    setOwners(o);
  };
  const toggleRow = (ci: number, ri: number, value: boolean) => {
    const rows = new Set(selected[ci]);
    value ? rows.add(ri) : rows.delete(ri);
    assign(ci, [...rows].sort((a, b) => a - b), owners[ci]);
  };
  const toggleChunk = (ci: number, value: boolean) => assign(ci, value ? state.chunks[ci].rows.map((_, i) => i) : [], owners[ci]);

  const ok = async () => {
    if (!selected.some(r => r.length)) return setError(t('Select changes to commit'));
    const picks = selected.map((rows, i) => ({ rows, list: owners[i] }));
    setError(await submit({ picks }));
  };

  const renderChunks = (list: CommitChunk[], stagingMode: boolean, staged: boolean) =>
    list.map((chunk, ci) => {
      const rows = chunk.rows;
      const picked = new Set(staged ? [] : selected[ci] ?? []);
      const all = rows.length > 0 && rows.every((_, i) => picked.has(i));
      const some = rows.some((_, i) => picked.has(i));
      return (
        <div class={`chunk ${staged ? 'is-staged' : ''}`} key={chunk.id}>
          <div class="chunk-head">
            {stagingMode ? (
              <Button disabled={busy} onClick={() => void (staged ? unstage(chunk.id) : stage(chunk.id))}>
                {staged ? t('Unstage') : t('Stage')}
              </Button>
            ) : (
              <>
                <Check checked={all} mixed={some && !all} onChange={v => toggleChunk(ci, v)} tip={t('Include this change')} />
                <span class="secondary">{t('Change {0}', ci + 1)}</span>
                <select
                  class="text-field chunk-list"
                  value={owners[ci] ?? ''}
                  disabled={!picked.size}
                  onChange={e => assign(ci, [...picked], (e.currentTarget as HTMLSelectElement).value || undefined)}
                >
                  <option value="">{t('Not included')}</option>
                  {state.lists.map(l => (
                    <option value={l.id} key={l.id}>
                      {l.name}
                    </option>
                  ))}
                </select>
              </>
            )}
          </div>
          {rows.map((r, ri) => {
            const both = r.before !== undefined && r.after !== undefined;
            return (
              <div class="chunk-row" key={ri}>
                {!staging && <Check checked={picked.has(ri)} onChange={v => toggleRow(ci, ri, v)} />}
                {r.before === undefined && r.after === undefined ? <span class="chunk-line secondary">{t('(no change)')}</span> : null}
                {r.before !== undefined && (
                  <span class={`chunk-line del ${both ? 'paired' : ''}`}>
                    <span class="chunk-gutter">-</span>
                    {text(r.before)}
                    {crlf(r.before) && <span class="secondary"> ¶CRLF</span>}
                  </span>
                )}
                {r.after !== undefined && (
                  <span class={`chunk-line ins ${both ? 'paired' : ''}`}>
                    <span class="chunk-gutter">+</span>
                    {text(r.after)}
                    {crlf(r.after) && <span class="secondary"> ¶CRLF</span>}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      );
    });

  const anySelected = selected.some(r => r.length);
  const activeName = state.lists.find(l => l.id === activeList)?.name;

  return (
    <DialogFrame
      title={staging ? t('{0}: Staged and Local Changes', file) : t('Select Changes to Commit: {0}', file)}
      width={880}
      height={620}
      resizable
      onCancel={cancel}
      onOk={staging ? cancel : ok}
      okDisabled={busy || (!staging && !anySelected)}
      error={error}
      buttons={
        <>
          <Button onClick={cancel}>{staging ? t('Close') : t('Cancel')}</Button>
          {!staging && (
            <Button primary disabled={busy || !anySelected} onClick={ok}>
              {t('Include')}
            </Button>
          )}
        </>
      }
      left={!staging && activeName ? <span class="secondary">{t('Selected changes are put into "{0}" unless another changelist is chosen.', activeName)}</span> : undefined}
    >
      <div class="chunk-body">
        {staging && state.staged.length > 0 && <div class="chunk-group">{t('Staged')}</div>}
        {staging && renderChunks(state.staged, true, true)}
        {staging && state.chunks.length > 0 && <div class="chunk-group">{t('Unstaged')}</div>}
        {staging && renderChunks(state.chunks, true, false)}
        {!staging && (state.chunks.length ? renderChunks(state.chunks, false, false) : <div class="empty-text">{t('No changes')}</div>)}
      </div>
    </DialogFrame>
  );
});
