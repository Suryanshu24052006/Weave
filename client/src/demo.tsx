import { useLayoutEffect, useRef, useState } from 'react';
import { Doc, diff, type Id, type Op } from '../../shared/crdt.ts';

type Side = { site: string; name: string; dye: string; doc: Doc; outbox: Op[]; sel: { a: Id | null; h: Id | null } };
const START = 'The festival opens at noon on Friday.';

function begin(): [Side, Side] {
  const seed = new Doc().edit('seed', 0, 0, START);
  const side = (site: string, name: string, dye: string): Side => { const doc = new Doc(); seed.forEach((o) => doc.apply(o)); return { site, name, dye, doc, outbox: [], sel: { a: null, h: null } }; };
  return [side('left', 'Your laptop', '#27408b'), side('right', 'Your phone', '#b5382a')];
}

/** Two real replicas running the same merge code as the app. Nothing here is scripted. */
export function Demo() {
  const [sides] = useState(begin), [joined, setJoined] = useState(true), [, draw] = useState(0);
  const deliver = () => sides.forEach((s, k) => { for (const op of s.outbox.splice(0)) sides[1 - k].doc.apply(op); });
  const edit = (s: Side, value: string, caret: number) => {
    const d = diff(s.doc.text(), value, caret); s.outbox.push(...s.doc.edit(s.site, d.pos, d.del, d.text));
    s.sel = { a: s.doc.anchor(caret), h: s.doc.anchor(caret) }; if (joined) deliver(); draw((n) => n + 1);
  };
  const toggle = () => { if (!joined) deliver(); setJoined(!joined); };
  const apart = sides[0].doc.text() !== sides[1].doc.text();
  return (
    <section className={`demo${joined ? '' : ' cut'}`} aria-label="Live demo: two copies of one document">
      <Pane side={sides[0]} edit={edit} />
      <div className="join">
        <svg viewBox="0 0 120 60" preserveAspectRatio="none" aria-hidden="true">{['#7f9be8', '#ef8a7c', '#9fce87'].map((c, k) => <path key={c} d={`M0 ${14 + k * 16} C 40 ${14 + k * 16}, 45 ${46 - k * 16}, 60 ${46 - k * 16} S 80 ${14 + k * 16}, 120 ${14 + k * 16}`} stroke={c} pathLength="100" />)}</svg>
        <button onClick={toggle} aria-pressed={!joined}>{joined ? 'Cut the connection' : 'Reconnect'}</button>
      </div>
      <Pane side={sides[1]} edit={edit} />
      <p role="status">{joined ? 'Connected. Type in either copy.' : apart ? 'The copies have drifted apart. Reconnect to merge them.' : 'Disconnected. Now edit the same sentence in both copies.'}</p>
    </section>
  );
}

function Pane({ side, edit }: { side: Side; edit: (s: Side, value: string, caret: number) => void }) {
  const box = useRef<HTMLTextAreaElement>(null), text = side.doc.text();
  useLayoutEffect(() => {
    const el = box.current!; if (el.value === text) return;
    el.value = text; if (document.activeElement === el) el.setSelectionRange(side.doc.position(side.sel.a), side.doc.position(side.sel.h));
  }, [text]);
  const track = () => { const el = box.current!; side.sel = { a: side.doc.anchor(el.selectionStart), h: side.doc.anchor(el.selectionEnd) }; };
  return (
    <div className="pane threads" style={{ '--dye': side.dye } as React.CSSProperties}>
      <h2>{side.name}</h2>
      <div className="stack">
        <div className="text layer" aria-hidden="true">{side.doc.spans().map((s, k) => <span key={k} style={{ textDecorationColor: s.s === 'left' ? '#27408b' : s.s === 'right' ? '#b5382a' : 'transparent' }}>{s.text}</span>)}{'\u200b'}</div>
        <textarea ref={box} className="text" aria-label={`Document on ${side.name.toLowerCase()}`} spellCheck={false} maxLength={600} defaultValue={text} onSelect={track} onInput={(e) => edit(side, e.currentTarget.value, e.currentTarget.selectionEnd)} />
      </div>
    </div>
  );
}
