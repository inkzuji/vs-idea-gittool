import { useEffect, useState } from 'preact/hooks';
import { Button, Checkbox, Split } from '../../../lib/components';
import { t } from '../../../lib/l10n';
import { call } from '../../../lib/rpc';
import { DialogFrame } from '../../frame';
import { registerDialog } from '../../registry';
import type { Change } from '../../../../shared/types';

interface UpdatedRoot { root: string; name: string; summary: string; detail?: string }
interface Incoming { hash: string; subject: string; author: string }

function IncomingChanges({ root }: { root: string }) {
  const [commits, setCommits] = useState<Incoming[]>([]);
  const [selection, setSelection] = useState(new Set<string>());
  const [files, setFiles] = useState<Change[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    call<Incoming[]>('commits', { root }).then(rows => {
      if (!active) return;
      setCommits(rows);
      setSelection(new Set(rows.map(c => c.hash)));
    }, e => { if (active) setError(String(e)); });
    return () => { active = false; };
  }, [root]);
  useEffect(() => {
    let active = true;
    setFiles([]);
    const hashes = commits.filter(c => selection.has(c.hash)).map(c => c.hash);
    if (!hashes.length) return;
    setError('');
    call<Change[]>('files', { root, hashes }).then(changes => {
      if (active) setFiles(changes);
    }, e => { if (active) setError(String(e)); });
    return () => { active = false; };
  }, [commits, selection]);
  return <>
    {error && <div class="error-text">{error}</div>}
    <Split initial={480} persistKey="update-info">
      <div class="panel-box" style={{ overflow: 'auto', height: '100%' }}>
        <Checkbox label={t('Select all commits')} checked={!!commits.length && commits.length === selection.size}
          onChange={all => setSelection(new Set(all ? commits.map(c => c.hash) : []))} />
        {commits.map(c => <div key={c.hash} class="tree-row" title={c.subject}>
          <Checkbox label={c.subject} checked={selection.has(c.hash)} onChange={checked => {
            const next = new Set(selection);
            if (checked) next.add(c.hash);
            else next.delete(c.hash);
            setSelection(next);
          }} />
          <span class="secondary">{c.author} · {c.hash.slice(0, 8)}</span>
        </div>)}
      </div>
      <div class="panel-box" style={{ overflow: 'auto', height: '100%' }}>
        <strong>{t('Updated Files')} ({files.length})</strong>
        {files.map(file => <div class="tree-row" key={file.path}>
          <Button onClick={() => call('showDiff', file)}>{t('Show Diff')}</Button>
          <span class={'st-' + file.status}>{file.path}</span>
        </div>)}
      </div>
    </Split>
  </>;
}

registerDialog<{ roots: UpdatedRoot[] }>('ops.updateInfo', ({ props, cancel }) => {
  const [index, setIndex] = useState(0);
  const current = props.roots[index];
  return <DialogFrame title={t('Update Info')} width="95vw" height="85vh" resizable onCancel={cancel}
    buttons={<Button onClick={cancel}>{t('Close')}</Button>}>
    <select class="combo" value={index} onChange={e => setIndex(Number(e.currentTarget.value))}>
      {props.roots.map((r, i) => <option value={i} title={r.root}>{r.name} · {r.summary}</option>)}
    </select>
    {current.detail && <div>{current.detail}</div>}
    <IncomingChanges key={current.root} root={current.root} />
  </DialogFrame>;
});
