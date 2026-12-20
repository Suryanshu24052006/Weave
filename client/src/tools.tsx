import { useEffect, useRef, useState } from 'react';
import { count, findAll } from '../../shared/text.ts';
import type { Session } from './session.ts';

export type Search = { hits: number[]; length: number; at: number };

/** Find and replace. Each replacement is an ordinary edit, so it merges and undoes like typing. */
export function Find({ session, text, show, close }: { session: Session; text: string; show: (s: Search | null) => void; close: () => void }) {
  const [query, setQuery] = useState(''), [swap, setSwap] = useState(''), [exact, setExact] = useState(false), [at, setAt] = useState(0);
  const first = useRef<HTMLInputElement>(null);
  const hits = findAll(text, query, exact), now = Math.min(at, Math.max(0, hits.length - 1));
  useEffect(() => { first.current?.focus(); return () => show(null); }, []);
  useEffect(() => { show({ hits, length: query.length, at: now }); }, [text, query, exact, now]);
  const step = (by: number) => hits.length && setAt((now + by + hits.length) % hits.length);
  return (
    <form className="find" role="search" aria-label="Find and replace" onSubmit={(e) => { e.preventDefault(); step(1); }} onKeyDown={(e) => e.key === 'Escape' && close()}>
      <input ref={first} aria-label="Find" placeholder="Find" value={query} maxLength={200} onChange={(e) => { setQuery(e.target.value); setAt(0); }} />
      <span role="status">{query ? (hits.length ? `${now + 1} of ${hits.length}` : 'No matches') : ''}</span>
      <button type="button" disabled={!hits.length} onClick={() => step(-1)}>Previous</button><button disabled={!hits.length}>Next</button>
      <label className="check"><input type="checkbox" checked={exact} onChange={(e) => setExact(e.target.checked)} />Match case</label>
      {session.canEdit && <>
        <input aria-label="Replace with" placeholder="Replace with" value={swap} maxLength={200} onChange={(e) => setSwap(e.target.value)} />
        <button type="button" disabled={!hits.length} onClick={() => session.edit(hits[now], query.length, swap)}>Replace</button>
        <button type="button" disabled={!hits.length} onClick={() => session.editAll(hits.map((pos) => ({ pos, del: query.length, text: swap })).reverse())}>Replace all</button>
      </>}
      <button type="button" onClick={close}>Close</button>
    </form>
  );
}

/** Lies behind the text and colours the matches. */
export function Marks({ text, search }: { text: string; search: Search }) {
  const here = useRef<HTMLElement>(null);
  useEffect(() => { void here.current?.scrollIntoView({ block: 'center' }); }, [search.at, search.hits[search.at]]);
  const out = []; let end = 0;
  for (const [k, pos] of search.hits.entries()) {
    out.push(text.slice(end, pos), <mark key={k} ref={k === search.at ? here : undefined} className={k === search.at ? 'now' : ''}>{text.slice(pos, pos + search.length)}</mark>); end = pos + search.length;
  }
  return <div className="text layer" aria-hidden="true">{out}{text.slice(end)}{'\u200b'}</div>;
}

export function Facts({ text, title }: { text: string; title: string }) {
  const [copied, setCopied] = useState(false), n = count(text);
  const save = (kind: 'txt' | 'md') => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' })), a = document.createElement('a');
    a.href = url; a.download = `${title.replace(/[\\/:*?"<>|\x00-\x1f]/g, '').trim() || 'document'}.${kind}`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <div className="facts">
      <p>{n.words.toLocaleString()} {n.words === 1 ? 'word' : 'words'}, {n.letters.toLocaleString()} characters{n.words ? `, about ${n.minutes} min to read` : ''}</p>
      <button onClick={() => void navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>{copied ? 'Copied' : 'Copy all'}</button>
      <button onClick={() => save('txt')}>Download .txt</button><button onClick={() => save('md')}>Download .md</button>
    </div>
  );
}
