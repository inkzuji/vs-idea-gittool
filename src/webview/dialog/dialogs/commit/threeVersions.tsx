import { history, redo, undo } from '@codemirror/commands';
import { EditorState } from '@codemirror/state';
import { Decoration, EditorView, lineNumbers } from '@codemirror/view';
import { useEffect, useRef, useState } from 'preact/hooks';
import { diffLines } from '../../../../shared/lineDiff';
import { Button } from '../../../lib/components';
import { t } from '../../../lib/l10n';
import { DialogFrame } from '../../frame';
import { registerDialog } from '../../registry';

interface Versions {
  path: string;
  head: string;
  index: string;
  local: string;
}

function highlight(view: EditorView, lines: Set<number>, color: string) {
  const mark = Decoration.line({ attributes: { style: 'background-color: ' + color } });
  const rows = [...lines].sort((a, b) => a - b).map(i => mark.range(view.state.doc.line(i + 1).from));
  view.setState(EditorState.create({
    doc: view.state.doc,
    extensions: [lineNumbers(), EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.decorations.of(Decoration.set(rows))],
  }));
}

registerDialog<Versions>('commit.threeVersions', ({ props, submit, cancel }) => {
  const container = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    const panes = container.current!.querySelectorAll<HTMLElement>('.version-pane');
    const separator = /\r\n/.test(props.index) && !/(^|[^\r])\n/.test(props.index) ? '\r\n' : '\n';
    let timer: number;
    const views = [props.head, props.index, props.local].map((text, i) => new EditorView({
      parent: panes[i],
      doc: text,
      extensions: [lineNumbers(), EditorState.lineSeparator.of(i === 1 ? separator : '\n'), history(),
        EditorView.updateListener.of(update => {
          if (!update.docChanged) return;
          clearTimeout(timer);
          timer = window.setTimeout(redraw, 180);
        }),
      ],
    }));
    const middle = views[1];
    editor.current = middle;
    function redraw() {
      const index = middle.state.doc.toString().split('\n');
      for (const i of [0, 2]) {
        const side = views[i];
        const lines = new Set<number>();
        for (const block of diffLines(side.state.doc.toString().split('\n'), index)) {
          for (let n = block.a0; n < Math.max(block.a1, block.a0 + 1); n++) lines.add(Math.min(n, side.state.doc.lines - 1));
        }
        const scroll = side.scrollDOM.scrollTop;
        highlight(side, lines, i === 0 ? 'var(--vscode-diffEditor-removedTextBackground, #cf444433)' : 'var(--vscode-diffEditor-insertedTextBackground, #51aa6333)');
        side.scrollDOM.scrollTop = scroll;
      }
    }
    redraw();
    for (const source of views) {
      source.scrollDOM.addEventListener('scroll', () => {
        for (const target of views) {
          if (target === source) continue;
          target.scrollDOM.scrollTop = source.scrollDOM.scrollTop;
          target.scrollDOM.scrollLeft = source.scrollDOM.scrollLeft;
        }
      });
    }
    middle.focus();
    return () => {
      clearTimeout(timer);
      views.forEach(v => v.destroy());
    };
  }, []);
  const replace = (text: string) => {
    const view = editor.current!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
    view.focus();
  };
  const save = async () => {
    setBusy(true);
    try {
      setError(await submit({ text: editor.current!.state.sliceDoc() }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <DialogFrame title={props.path} width="96vw" height="90vh" onCancel={cancel} error={error}
      left={<><Button onClick={() => undo(editor.current!)}>{t('Undo')}</Button><Button onClick={() => redo(editor.current!)}>{t('Redo')}</Button></>}
      buttons={<><Button onClick={cancel}>{t('Cancel')}</Button><Button primary disabled={busy} onClick={save}>{t('Save Staged Version')}</Button></>}>
      <div class="version-grid" ref={container}>
        <div>HEAD <Button onClick={() => replace(props.head)}>{t('Unstage File')}</Button></div>
        <div>{t('Staged')}</div>
        <div><Button onClick={() => replace(props.local)}>{t('Stage File')}</Button> {t('Local')}</div>
        <div class="version-pane" /><div class="version-pane" /><div class="version-pane" />
      </div>
    </DialogFrame>
  );
});
