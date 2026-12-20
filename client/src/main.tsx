import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from './api.ts';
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
  return <Home user={user} leave={() => void api('POST', '/logout', {}).then(() => { localStorage.removeItem('me'); setUser(null); })} />;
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
      <section>
        <p className="mark">Weave</p>
        <h1>Write together, even when the connection drops.</h1>
        <Cloth />
        <p>Everyone has a full copy of the document and can always type. When copies meet again they merge into the same text, with every edit kept.</p>
        <button className="main big" disabled={busy} onClick={() => void run('/guest', {})}>{invited ? 'Join as a guest' : 'Try it without an account'}</button>
      </section>
      <form onSubmit={(e) => { e.preventDefault(); void run(`/${mode}`, Object.fromEntries(new FormData(e.currentTarget))); }}>
        <h2>{mode === 'register' ? 'Create an account' : 'Sign in'}</h2>
        {mode === 'register' && <label>Name<input name="name" required maxLength={40} autoComplete="name" /></label>}
        <label>Email<input name="email" type="email" required autoComplete="email" /></label>
        <label>Password<input name="password" type="password" required minLength={mode === 'register' ? 8 : 1} autoComplete={mode === 'register' ? 'new-password' : 'current-password'} /></label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="main" disabled={busy}>{mode === 'register' ? 'Create account' : 'Sign in'}</button>
        <button type="button" className="plain" onClick={() => { setMode(mode === 'register' ? 'login' : 'register'); setError(''); }}>{mode === 'register' ? 'I already have an account' : 'I need an account'}</button>
      </form>
    </main>
  );
}

/** Three threads, separate on the left and one cloth on the right: what the merge does to three copies. */
const Cloth = () => (
  <svg className="cloth" viewBox="0 0 520 90" role="img" aria-label="Three separate threads joining into one cloth">
    {['#27408b', '#b5382a', '#4d7a3a'].map((c, i) => <path key={c} d={`M0 ${12 + i * 33} C 130 ${12 + i * 33}, 150 ${78 - i * 33}, 250 ${78 - i * 33} S 350 ${36 + i * 9}, 400 ${36 + i * 9} H 520`} stroke={c} fill="none" strokeWidth="8" />)}
  </svg>
);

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
          {d.role === 'owner' && <button onClick={() => { if (confirm(`Delete "${d.title}" for everyone? This cannot be undone.`)) void api('DELETE', `/docs/${d.id}`).then(load); }}>Delete</button>}</li>
      ))}</ul>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
