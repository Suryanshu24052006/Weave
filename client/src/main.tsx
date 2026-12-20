import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from './api.ts';
import { Demo } from './demo.tsx';
import { Editor } from './editor.tsx';
import './style.css';

type User = { id: string; name: string; email: string | null };
type Row = { id: string; title: string; updated: number; role: string; people: number };
const go = (path: string) => { history.pushState(null, '', path); dispatchEvent(new PopStateEvent('popstate')); };

function App() {
  const [path, setPath] = useState(location.pathname);
  const [user, setUser] = useState<User | null | undefined>(undefined);
  useEffect(() => { const f = () => setPath(location.pathname); addEventListener('popstate', f); return () => removeEventListener('popstate', f); }, []);
  useEffect(() => {
    // Remember who is signed in, so a saved document still opens with no connection.
    api<{ user: User }>('GET', '/me').then((r) => { localStorage.setItem('me', JSON.stringify(r.user)); setUser(r.user); },
      (e) => setUser(e.status ? null : JSON.parse(localStorage.getItem('me') ?? 'null')));
  }, []);
  const enter = (u: User) => { localStorage.setItem('me', JSON.stringify(u)); setUser(u); };
  if (user === undefined) return null;
  const invite = /^\/join\/([\w-]+)$/.exec(path)?.[1], doc = /^\/d\/([\w-]+)$/.exec(path)?.[1];
  if (!user) return <Welcome invited={!!invite} enter={(u, d) => { enter(u); if (d && !invite) go(`/d/${d}`); }} />;
  if (invite) return <Join token={invite} />;
  if (doc) return <Editor key={doc} id={doc} uid={user.id} home={() => go('/')} />;
  return <Home user={user} leave={() => void api('POST', '/logout', {}).then(() => { localStorage.clear(); indexedDB.deleteDatabase('weave'); setUser(null); })} />;
}

function Join({ token }: { token: string }) {
  const [error, setError] = useState('');
  useEffect(() => { api<{ doc: string }>('POST', `/join/${token}`, {}).then((r) => go(`/d/${r.doc}`), (e) => setError(e.message)); }, [token]);
  return error ? <main className="empty"><h1>That link did not work</h1><p>{error} Ask the owner for a new one.</p><button className="main" onClick={() => go('/')}>Your documents</button></main> : null;
}

function Welcome({ invited, enter }: { invited: boolean; enter: (u: User, doc?: string) => void }) {
  const [mode, setMode] = useState<'register' | 'login'>('register');
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const run = async (path: string, body: unknown) => {
    setBusy(true); setError('');
    try { const r = await api<{ user: User; doc?: string }>('POST', path, body); enter(r.user, r.doc); } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return (
    <main className="welcome">
      <div className="hero">
        <header><p className="mark">Weave</p><a href="#account" onClick={() => setMode('login')}>Sign in</a></header>
        <h1>Write together, even when the connection drops.</h1>
        <p className="lead">Everyone holds a full copy of the document and can always type. When the copies meet again, they merge into the same text.</p>
        <button className="main big" disabled={busy} onClick={() => void run('/guest', {})}>{invited ? 'Join as a guest' : 'Try it without an account'}</button>
        {error && <p className="error" role="alert">{error}</p>}
        <Demo />
      </div>
      <div className="below">
        <dl>
          <div><dt>Keep typing offline</dt><dd>Weave opens and saves with no network at all. Your edits are sent when you are back.</dd></div>
          <div><dt>See whose thread is whose</dt><dd>Every character remembers its author, so you can colour the page by who wrote what.</dd></div>
          <div><dt>Go back to any moment</dt><dd>Drag through the whole history and restore the version you want. Unchanged lines keep their authors.</dd></div>
        </dl>
        <form id="account" onSubmit={(e) => { e.preventDefault(); void run(`/${mode}`, Object.fromEntries(new FormData(e.currentTarget))); }}>
          <h2>{mode === 'register' ? 'Create an account' : 'Sign in'}</h2>
          {mode === 'register' && <label>Name<input name="name" required maxLength={40} autoComplete="name" /></label>}
          <label>Email<input name="email" type="email" required autoComplete="email" /></label>
          <label>Password<input name="password" type="password" required minLength={mode === 'register' ? 8 : 1} autoComplete={mode === 'register' ? 'new-password' : 'current-password'} /></label>
          {error && <p className="error">{error}</p>}
          <button className="main" disabled={busy}>{mode === 'register' ? 'Create account' : 'Sign in'}</button>
          <button type="button" className="plain" onClick={() => { setMode(mode === 'register' ? 'login' : 'register'); setError(''); }}>{mode === 'register' ? 'I already have an account' : 'I need an account'}</button>
        </form>
      </div>
    </main>
  );
}

function Home({ user, leave }: { user: User; leave: () => void }) {
  const [docs, setDocs] = useState<Row[] | null>(null), [error, setError] = useState('');
  const load = () => api<{ docs: Row[] }>('GET', '/docs').then((r) => setDocs(r.docs), (e) => setError(e.message));
  useEffect(() => { void load(); }, []);
  const create = () => api<{ id: string }>('POST', '/docs', { title: 'Untitled' }).then((r) => go(`/d/${r.id}`), (e) => setError(e.message));
  return (
    <main className="home">
      <header className="bar"><p className="mark">Weave</p><span className="who">{user.name}{user.email ? '' : ', guest in this browser only'}</span><nav><button onClick={leave}>Sign out</button></nav></header>
      <div className="head"><h1>Your documents</h1><button className="main" onClick={() => void create()}>New document</button></div>
      {error && <p className="error" role="alert">{error}</p>}
      {docs?.length === 0 && <p>Nothing here yet. Create a document, or open an invite link someone sent you.</p>}
      <ul className="docs">{docs?.map((d) => (
        <li key={d.id}><a href={`/d/${d.id}`} onClick={(e) => { if (e.metaKey || e.ctrlKey) return; e.preventDefault(); go(`/d/${d.id}`); }}><strong>{d.title}</strong><span>{new Date(d.updated).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</span><span>{d.people === 1 ? 'Only you' : `${d.people} people`}</span></a>
          {d.role === 'owner' && <button aria-label={`Delete ${d.title}`} onClick={() => { if (confirm(`Delete "${d.title}" for everyone? This cannot be undone.`)) void api('DELETE', `/docs/${d.id}`).then(load); }}>Delete</button>}</li>
      ))}</ul>
    </main>
  );
}

if ('serviceWorker' in navigator) void navigator.serviceWorker.register('/sw.js').catch(() => {});
createRoot(document.getElementById('root')!).render(<App />);
