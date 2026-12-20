import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { diff, diffLines } from '../../shared/crdt.ts';
import type { Role } from '../../shared/protocol.ts';
import { api } from './api.ts';
import { Assist } from './assist.tsx';
import { Format, Preview, Theme } from './extras.tsx';
import { Session } from './session.ts';
import { Facts, Find, Marks, type Search } from './tools.tsx';

type Person = { id: string; name: string; role?: Role };
type Info = { title: string; assist?: boolean; role: Role; members: Person[]; authors: Person[] };
type Sitting = { from: number; to: number; at: number; uid: string };
const DYES = ['#27408b', '#b5382a', '#4d7a3a', '#8a3f86', '#a06f00', '#1f7a8c', '#7a4a2b'];
const when = (t: number) => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export function Editor({ id, uid, home }: { id: string; uid: string; home: () => void }) {
  const [session, setSession] = useState<Session | null>(null);
  useEffect(() => { const s = new Session(id, uid); setSession(s); return () => s.close(); }, [id, uid]);
  return session && <Sheet key={id} id={id} uid={uid} session={session} home={home} />;
}

function Sheet({ id, uid, session, home }: { id: string; uid: string; session: Session; home: () => void }) {
  const version = useSyncExternalStore(session.subscribe, session.getVersion);
  const [info, setInfo] = useState<Info | null>(() => JSON.parse(localStorage.getItem(`info/${uid}/${id}`) ?? 'null'));
  const [threads, setThreads] = useState(false);
  const [panel, setPanel] = useState<'share' | 'history' | null>(null);
  const [past, setPast] = useState<{ seq: number; text: string } | null>(null);
  const [preview, setPreview] = useState(false), [focus, setFocus] = useState(false), [helping, setHelping] = useState(false);
  const [finding, setFinding] = useState(false), [search, setSearch] = useState<Search | null>(null), [problem, setProblem] = useState('');
  const box = useRef<HTMLTextAreaElement>(null);
  // A file opened from the documents page is written in as the first edit.
  useEffect(() => {
    const file = session.status === 'live' && session.canEdit ? sessionStorage.getItem(`import/${id}`) : null;
    if (file !== null) { sessionStorage.removeItem(`import/${id}`); session.edit(0, 0, file); }
  }, [session.status, version]);
  const text = useMemo(() => session.doc.text(), [version]);
  const spans = useMemo(() => session.doc.spans(), [version]);

  // Names arrive with the document, and again whenever someone we have not met shows up.
  const uids = [...new Set([...spans.map((s) => s.s), ...session.peers.keys()].map((s) => s.slice(0, s.lastIndexOf('.'))))];
  const strangers = uids.filter((u) => !info?.authors.some((p) => p.id === u) && !info?.members.some((p) => p.id === u)).join();
  const load = () => api<Info>('GET', `/docs/${id}`).then((i) => { setInfo(i); localStorage.setItem(`info/${uid}/${id}`, JSON.stringify(i)); }, () => {});
  useEffect(() => { void load(); }, [id, strangers, session.status]);
  /** Runs a change that needs the server, then shows its result or why it failed. */
  const change = (method: string, path: string, body?: unknown) => api(method, `/docs/${id}${path}`, body).then((r) => { setProblem(''); void load(); return r; }, (e) => { setProblem((e as Error).message); return null; });
  const people = new Map<string, Person>();
  for (const p of [...(info?.members ?? []), ...(info?.authors ?? [])]) if (!people.has(p.id)) people.set(p.id, p);
  const order = [...people.keys()];
  const color = (u: string) => DYES[Math.max(0, order.indexOf(u)) % DYES.length];
  const nameOf = (u: string) => (u === uid ? 'You' : people.get(u)?.name ?? 'Someone');

  // The text box is written to directly. Anchors put the caret back where it was, whatever arrived meanwhile.
  useLayoutEffect(() => {
    const el = box.current; if (!el || el.value === text) return;
    const { a, h } = session.selection; el.value = text;
    el.setSelectionRange(session.doc.position(a), session.doc.position(h));
  }, [text, past, preview]);
  useEffect(() => {
    const leave = (e: KeyboardEvent) => e.key === 'Escape' && setFocus(false);
    addEventListener('keydown', leave); return () => removeEventListener('keydown', leave);
  }, []);
  useEffect(() => {
    const track = () => { const el = box.current; if (el && document.activeElement === el && el.value === session.doc.text()) session.select(el.selectionStart, el.selectionEnd); };
    document.addEventListener('selectionchange', track); return () => document.removeEventListener('selectionchange', track);
  }, [session]);
  const typed = () => {
    const el = box.current!; const d = diff(session.doc.text(), el.value, el.selectionEnd);
    session.edit(d.pos, d.del, d.text); session.select(el.selectionStart, el.selectionEnd);
  };
  const keys = (e: React.KeyboardEvent) => {
    if (!(e.ctrlKey || e.metaKey)) return; const k = e.key.toLowerCase();
    if (k === 'f') { e.preventDefault(); setFinding(true); }
    if (k === 'z' || k === 'y') { e.preventDefault(); session.undo(k === 'y' || e.shiftKey); }
  };

  // A copy of the text sits behind the box, carrying the thread colours and everyone else's carets.
  const carets = [...session.peers.values()].map((p) => ({ p, at: session.doc.position(p.h) })).sort((x, y) => x.at - y.at);
  const layer: ReactNode[] = []; let at = 0, next = 0;
  const flag = () => { const { p } = carets[next++]; layer.push(<i key={p.site} className="caret" style={{ '--dye': color(p.uid) } as React.CSSProperties}><b>{p.uid === uid ? 'You, other window' : p.name}</b></i>); };
  for (const s of spans) {
    const dye = color(s.s.slice(0, s.s.lastIndexOf('.'))); let from = 0;
    while (next < carets.length && carets[next].at <= at + s.text.length) {
      const cut = Math.max(0, carets[next].at - at);
      if (cut > from) layer.push(<span key={`${at}+${from}`} style={{ textDecorationColor: dye }}>{s.text.slice(from, cut)}</span>);
      from = Math.max(from, cut); flag();
    }
    if (from < s.text.length) layer.push(<span key={`${at}+${from}`} style={{ textDecorationColor: dye }}>{s.text.slice(from)}</span>);
    at += s.text.length;
  }
  while (next < carets.length) flag();

  const share = new Map<string, number>();
  for (const s of spans) { const u = s.s.slice(0, s.s.lastIndexOf('.')); share.set(u, (share.get(u) ?? 0) + s.text.length); }
  const n = session.pending.length;
  const status = session.status === 'live' ? (n ? 'Saving' : 'Saved') : session.status === 'connecting' ? 'Connecting' : n ? `Offline, ${n} ${n === 1 ? 'edit' : 'edits'} kept on this device` : 'Offline';

  const rescue = session.rescued && <button onClick={() => void navigator.clipboard.writeText(session.rescued)}>Copy the unsent text</button>;
  if (session.status === 'gone') return session.signedOut
    ? <main className="empty"><h1>You are signed out</h1><p>Sign in again to carry on. {n ? 'Your unsent edits are kept on this device and will be sent then.' : ''}</p><button className="main" onClick={() => location.reload()}>Sign in</button> {rescue}</main>
    : <main className="empty"><h1>This document is not available</h1><p>It was deleted, or you no longer have access to it. {rescue ? 'Some of your text was never sent. Copy it before you leave.' : ''}</p><button className="main" onClick={home}>Back to your documents</button> {rescue}</main>;
  return (
    <div className={`desk${focus ? ' focus' : ''}`}>
      {focus && <button className="leave" onClick={() => setFocus(false)}>Leave focus</button>}
      <header className="bar">
        <button className="mark" onClick={home} aria-label="Back to your documents">Weave</button>
        {info && <input key={info.title} className="title" aria-label="Document title" defaultValue={info.title} maxLength={120} readOnly={info.role === 'viewer'}
          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
          onBlur={(e) => { const t = e.target.value.trim(); const el = e.target; if (t && t !== info.title) void change('PATCH', '', { title: t }).then((ok) => { if (!ok) el.value = info.title; }); else el.value = info.title; }} />}
        <span className={`status ${session.status}`}>{status}</span><span className="unseen" role="status">{session.status === 'live' ? 'Connected' : session.status === 'offline' ? 'Offline. Your edits are kept on this device.' : ''}</span>
        <span className="faces">{[...new Map([...session.peers.values()].map((p) => [p.uid, p])).values()].map((p) => <span key={p.uid} className="face" title={p.uid === uid ? 'You, in another window' : p.name} style={{ background: color(p.uid) }}>{p.name[0].toUpperCase()}</span>)}</span>
        <nav>
          <button aria-pressed={session.manual} onClick={() => session.setOffline(!session.manual)}>{session.manual ? 'Go online' : 'Work offline'}</button>
          <button aria-pressed={finding} disabled={!!past || preview} onClick={() => setFinding(!finding)}>Find</button>
          <button aria-pressed={threads} onClick={() => setThreads(!threads)}>Show threads</button>
          <button aria-pressed={panel === 'history'} disabled={session.status !== 'live'} onClick={() => { setPreview(false); setFinding(false); setPanel(panel === 'history' ? null : 'history'); setPast(null); }}>History</button>
          <Theme />
          {info?.role === 'owner' && <button className="main" aria-pressed={panel === 'share'} onClick={() => { setPanel(panel === 'share' ? null : 'share'); setPast(null); }}>Share</button>}
        </nav>
      </header>
      {session.notice && <p className="notice" role="alert">{session.notice}{rescue}<button onClick={() => session.dismiss()}>Dismiss</button></p>}
      {problem && <p className="notice" role="alert">{problem}<button onClick={() => setProblem('')}>Dismiss</button></p>}
      {panel === 'share' && info && <Share info={info} change={change} />}
      {finding && !past && !preview && <Find session={session} text={text} show={setSearch} close={() => { setFinding(false); box.current?.focus(); }} />}
      <article className={`sheet${threads ? ' threads' : ''}`}>
        <div className="selvedge" aria-hidden="true">{[...share].map(([u, c]) => <span key={u} style={{ flexGrow: c, background: color(u) }} />)}</div>
        {threads && <p className="legend">{[...share].map(([u, c]) => <span key={u}><i style={{ background: color(u) }} />{nameOf(u)} {Math.round((c / text.length) * 100)}%</span>)}</p>}
        {!past && <div className="tools">{session.canEdit && !preview && <Format session={session} box={box} />}
          {info?.assist && session.canEdit && !preview && <button aria-pressed={helping} onMouseDown={(e) => e.preventDefault()} onClick={() => setHelping(!helping)}>Writing helper</button>}
          <button aria-pressed={preview} onClick={() => { setPreview(!preview); setFinding(false); }}>{preview ? 'Back to writing' : 'Preview'}</button><button onClick={() => { setFocus(true); setPanel(null); setFinding(false); }}>Focus</button></div>}
        {helping && info?.assist && session.canEdit && !past && !preview && !focus && <Assist id={id} session={session} close={() => setHelping(false)} />}
        {past ? <pre className="text past">{past.text || ' '}</pre> : preview ? <Preview text={text} /> : (
          <div className="stack">
            {search && search.hits.length > 0 && <Marks text={text} search={search} />}
            <div className="text layer" aria-hidden="true">{layer}{'\u200b'}</div>
            <textarea ref={box} className="text" aria-label="Document text" spellCheck={false} readOnly={!session.canEdit} placeholder={!session.loaded ? 'Opening' : session.canEdit ? 'Start writing' : 'Nothing here yet'}
              onInput={(e) => { if (!(e.nativeEvent as InputEvent).isComposing) typed(); }} onKeyDown={keys}
              onCompositionStart={() => session.pause(true)} onCompositionEnd={() => { typed(); session.pause(false); }} />
          </div>
        )}
        {!past && <Facts text={text} title={info?.title ?? ''} />}
      </article>
      {panel === 'history' && <History id={id} nameOf={nameOf} color={color} show={setPast} canRestore={session.canEdit}
        restore={(old) => { session.editAll(diffLines(session.doc.text(), old)); setPast(null); setPanel(null); }} />}
    </div>
  );
}

function History({ id, nameOf, color, show, restore, canRestore }: { id: string; nameOf: (u: string) => string; color: (u: string) => string; show: (v: { seq: number; text: string } | null) => void; restore: (t: string) => void; canRestore: boolean }) {
  const [log, setLog] = useState<Sitting[] | null>(null);
  const [seq, setSeq] = useState(0);
  const [old, setOld] = useState('');
  useEffect(() => { void api<{ history: Sitting[] }>('GET', `/docs/${id}/history`).then((r) => { setLog(r.history); setSeq(r.history.at(-1)?.to ?? 0); }, () => setLog([])); }, [id]);
  useEffect(() => {
    if (!log?.length) return; let stale = false;
    const t = setTimeout(() => void api('GET', `/docs/${id}/history/${seq}`).then((v) => { if (!stale) { show(v); setOld(v.text); } }, () => {}), 40);
    return () => { stale = true; clearTimeout(t); };
  }, [seq, log]);
  if (!log) return null;
  const last = log.at(-1)?.to ?? 0, now = log.find((s) => seq >= s.from && seq <= s.to);
  if (!last) return <footer className="history"><p>No edits yet. History starts with the first character.</p></footer>;
  return (
    <footer className="history">
      <div className="track">
        <div className="sittings" aria-hidden="true">{log.map((s) => <span key={s.from} style={{ flexGrow: s.to - s.from + 1, background: color(s.uid) }} />)}</div>
        <input type="range" min={0} max={last} value={seq} aria-label="Version" onChange={(e) => setSeq(Number(e.target.value))} />
      </div>
      <p>Edit {seq} of {last}{now ? `, ${nameOf(now.uid)}, ${when(now.at)}` : ', before the first edit'}</p>
      {canRestore && <button className="main" disabled={seq === last} onClick={() => restore(old)}>Restore this version</button>}
    </footer>
  );
}

function Share({ info, change }: { info: Info; change: (method: string, path: string, body?: unknown) => Promise<any> }) {
  const [link, setLink] = useState(''), [copied, setCopied] = useState(false);
  const make = async (role: Role) => { const made = await change('POST', '/invites', { role }); if (made) { setLink(`${location.origin}/join/${made.token}`); setCopied(false); } };
  // Taking access away turns old links off on the server, so do not keep showing one.
  const access = (who: string, role: string | null) => change(role ? 'PATCH' : 'DELETE', `/members/${who}`, role ? { role } : undefined).then((ok) => { if (ok && role !== 'editor') setLink(''); });
  return (
    <section className="share" aria-label="Share">
      <div><h2>Invite with a link</h2><p>Links work for 7 days. Removing someone turns off every link, and limiting someone to viewing turns off the links to edit.</p>
        <button onClick={() => void make('editor')}>Link to edit</button> <button onClick={() => void make('viewer')}>Link to view</button>
        {link && <p className="link"><input readOnly value={link} aria-label="Invite link" onFocus={(e) => e.target.select()} /><button className="main" onClick={() => void navigator.clipboard.writeText(link).then(() => setCopied(true))}>{copied ? 'Copied' : 'Copy link'}</button></p>}
      </div>
      <div><h2>People</h2><ul>{info.members.map((m) => <li key={m.id}><span>{m.name}</span>
        {m.role === 'owner' ? <em>Owner</em> : <><select aria-label={`Access for ${m.name}`} value={m.role} onChange={(e) => void access(m.id, e.target.value)}><option value="editor">Can edit</option><option value="viewer">Can view</option></select><button onClick={() => void access(m.id, null)}>Remove</button></>}</li>)}</ul></div>
    </section>
  );
}
