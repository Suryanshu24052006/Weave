import { useState } from 'react';
import { diffLines } from '../../shared/crdt.ts';
import { LIMITS } from '../../shared/protocol.ts';
import { api } from './api.ts';
import type { Session } from './session.ts';

const ACTIONS = [['fix', 'Fix grammar'], ['shorten', 'Make shorter'], ['continue', 'Continue writing'], ['summarise', 'Summarise'], ['todos', 'List to-dos']] as const;
type Draft = { name: string; swaps: boolean; from: string; text: string; range: Session['selection'] };

/** Suggestions stay here until accepted. Accepting one is an ordinary edit: it merges, and Ctrl+Z undoes it. */
export function Assist({ id, session, close }: { id: string; session: Session; close: () => void }) {
  const [busy, setBusy] = useState(''), [draft, setDraft] = useState<Draft | null>(null), [error, setError] = useState('');
  const bounds = (r: Session['selection']) => [session.doc.position(r.a), session.doc.position(r.h)].sort((x, y) => x - y);
  const now = draft && bounds(draft.range), moved = !!draft && draft.swaps && session.doc.text().slice(now![0], now![1]) !== draft.from;

  const ask = async (action: string, name: string) => {
    const all = session.doc.text(); let [from, to] = bounds(session.selection); const swaps = action === 'fix' || action === 'shorten';
    if (from === to) { if (action === 'continue') from = Math.max(0, to - LIMITS.assist); else [from, to] = [0, all.length]; }
    const text = all.slice(from, to); setError(''); setDraft(null);
    if (!text.trim()) return setError(action === 'continue' ? 'Put the cursor after some text first.' : 'Write something first.');
    if (text.length > LIMITS.assist) return setError(`Select up to ${LIMITS.assist.toLocaleString()} characters. This is ${text.length.toLocaleString()}.`);
    const range = { a: session.doc.anchor(from), h: session.doc.anchor(to) }; setBusy(name);
    try { const r = await api<{ text: string }>('POST', `/docs/${id}/assist`, { action, text }); setDraft({ name, swaps, from: text, text: r.text, range }); }
    catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };
  const accept = () => {
    const [from, to] = bounds(draft!.range), { swaps, text } = draft!;
    // Lines the helper left alone keep their authors.
    if (swaps) for (const d of diffLines(draft!.from, text)) session.edit(from + d.pos, d.del, d.text);
    else { const before = session.doc.text().slice(0, to); session.edit(to, 0, draft!.name === 'Continue writing' ? (/\s$/.test(before) ? '' : ' ') + text : `\n\n${text}\n`); }
    setDraft(null);
  };
  return (
    <section className="assist" aria-label="Writing helper">
      <div className="asks">{ACTIONS.map(([action, name]) => <button key={action} disabled={!!busy || session.status !== 'live'} onMouseDown={(e) => e.preventDefault()} onClick={() => void ask(action, name)}>{name}</button>)}<button className="end" onClick={close}>Close</button></div>
      <p role="status">{busy ? `${busy}: waiting for Gemini` : error || (session.status !== 'live' ? 'The helper needs a connection.' : draft ? '' : 'Works on the selected text, or the whole page. That text is sent to Google Gemini, so leave out anything private.')}</p>
      {draft && <><h2>{draft.name}</h2><pre>{draft.text}</pre>
        {moved && <p>Someone changed this text meanwhile. Ask again, or copy the suggestion.</p>}
        <div className="asks"><button className="main" disabled={moved || !session.canEdit} onClick={accept}>{draft.swaps ? 'Replace' : 'Insert'}</button><button onClick={() => void navigator.clipboard.writeText(draft.text)}>Copy</button><button onClick={() => setDraft(null)}>Discard</button></div></>}
    </section>
  );
}
