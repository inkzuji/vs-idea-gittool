import { useState } from 'preact/hooks';
import { Button, Checkbox } from '../../../lib/components';
import { t } from '../../../lib/l10n';
import { call } from '../../../lib/rpc';
import { DialogFrame, Row } from '../../frame';
import { registerDialog } from '../../registry';
import { formatDate } from './widgets';

interface CleanupRef {
  name: string;
  hash: string;
  date?: number;
  upstream?: string;
}

registerDialog<{ candidates: CleanupRef[]; targets: CleanupRef[]; current: string }>('ops.cleanupBranches', ({ props, submit, cancel }) => {
  const [prefix, setPrefix] = useState('');
  const [target, setTarget] = useState(props.current);
  const [merged, setMerged] = useState<Set<string>>();
  const [selected, setSelected] = useState(new Set<string>());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const visible = props.candidates.filter(c => c.name.startsWith(prefix.trim()));
  const names = visible.filter(c => selected.has(c.name)).map(c => c.name);
  const calculate = async () => {
    setBusy(true);
    setError('');
    try {
      setMerged(new Set(await call<string[]>('merged', { hash: target })));
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  const ok = () => names.length && submit({ names });
  return (
    <DialogFrame title={t('Branches Cleanup')} width={800} onCancel={cancel} onOk={ok} okDisabled={!names.length || busy}
      buttons={<><Button onClick={cancel}>{t('Cancel')}</Button><Button primary disabled={!names.length || busy} onClick={ok}>{t('Delete')} ({names.length})</Button></>}>
      <Row label={t('Filter by Prefix')}><input class="text-field" value={prefix} onInput={e => setPrefix(e.currentTarget.value)} /></Row>
      <Row label={t('Merged to Target')}>
        <select class="combo" disabled={busy} value={target} onChange={e => { setTarget(e.currentTarget.value); setMerged(undefined); }}>
          <option value={props.current}>HEAD</option>
          {props.targets.map(r => <option value={r.hash}>{r.name}</option>)}
        </select>
        <Button onClick={calculate} disabled={busy}>{t('Calculate Merge Status')}</Button>
      </Row>
      <div class="panel-box" style={{ overflow: 'auto', maxHeight: '360px' }}>
        <table style={{ width: '100%', textAlign: 'left' }}>
          <thead><tr><th>{t('Branch Name')}</th><th>{t('Last Commit Date')}</th><th>{t('Tracked Branch')}</th><th>{t('Merged to Target')}</th></tr></thead>
          <tbody>{visible.map(c => <tr key={c.name}>
            <td><Checkbox label={c.name} checked={selected.has(c.name)} onChange={checked => {
              const next = new Set(selected);
              if (checked) next.add(c.name);
              else next.delete(c.name);
              setSelected(next);
            }} /></td>
            <td>{c.date && formatDate(c.date)}</td><td>{c.upstream}</td>
            <td>{merged && (merged.has(c.hash) ? t('Merged') : t('Not merged'))}</td>
          </tr>)}</tbody>
        </table>
      </div>
      {error && <div class="error">{error}</div>}
    </DialogFrame>
  );
});
