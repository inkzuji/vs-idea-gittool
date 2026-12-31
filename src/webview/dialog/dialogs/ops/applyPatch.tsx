import { useEffect, useState } from 'preact/hooks';
import { Button, Checkbox } from '../../../lib/components';
import { t } from '../../../lib/l10n';
import { call } from '../../../lib/rpc';
import { DialogFrame, Row } from '../../frame';
import { registerDialog } from '../../registry';

registerDialog<{ files: string[]; root: string }>('ops.applyPatch', ({ props, submit, cancel }) => {
  const [selected, setSelected] = useState(props.files.map((_, i) => i));
  const [directory, setDirectory] = useState('');
  const [strip, setStrip] = useState(1);
  const [active, setActive] = useState(0);
  const [preview, setPreview] = useState('');
  const [error, setError] = useState<string>();
  const mapping = { selected, directory, strip };
  useEffect(() => {
    let current = true;
    setPreview('');
    setError(undefined);
    if (!selected.length) return;
    const timer = window.setTimeout(() => {
      call<string>('preview', mapping).then(text => { if (current) setPreview(text); }, e => { if (current) setError(String(e)); });
    }, 160);
    return () => { current = false; window.clearTimeout(timer); };
  }, [selected, directory, strip]);
  const ok = async () => setError(await submit(mapping));
  return (
    <DialogFrame title={t('Apply Patch')} width={920} onCancel={cancel} error={error}
      buttons={<><Button onClick={cancel}>{t('Cancel')}</Button><Button primary onClick={ok} disabled={!preview || !!error}>{t('Apply')}</Button></>}>
      <Row label={t('Base directory')}>
        <input class="text-field" placeholder={props.root} value={directory} onInput={e => setDirectory(e.currentTarget.value)} />
      </Row>
      <Row label={t('Remove leading directories')}>
        <input class="text-field" type="number" min={0} value={strip} onInput={e => setStrip(e.currentTarget.valueAsNumber)} />
      </Row>
      <div class="panel-box" style={{ maxHeight: '150px', overflow: 'auto' }}>
        {props.files.map((file, i) => <div class={'tree-row' + (active === i ? ' selected' : '')} onClick={e => { if (!(e.target as Element).closest('label')) setActive(i); }}>
          <Checkbox label={file.split('\n', 1)[0]} checked={selected.includes(i)} onChange={checked => {
            setActive(i);
            setSelected(checked ? [...selected, i] : selected.filter(n => n !== i));
          }} />
        </div>)}
      </div>
      <pre style={{ overflow: 'auto', maxHeight: '28vh' }}>{props.files[active]}</pre>
      <pre style={{ overflow: 'auto', maxHeight: '12vh' }}>{preview}</pre>
    </DialogFrame>
  );
});
