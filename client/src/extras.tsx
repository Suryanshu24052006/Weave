import { useState, type ReactNode, type RefObject } from 'react';
import type { Session } from './session.ts';

export const TEMPLATES = [
  { name: 'Meeting notes', dye: '#b5382a', text: '# Meeting notes\n\n**Date:** \n**Present:** \n\n## Agenda\n1. \n2. \n\n## Decisions\n- \n\n## To do\n- [ ] Who, what, by when\n' },
  { name: 'Trip plan', dye: '#4d7a3a', text: '# Trip plan\n\n**Leaving:** \n**Back by:** \n\n## Getting there\n- \n\n## Bring\n- [ ] ID card\n- [ ] Water\n- [ ] Charger\n\n## Costs\n- Travel: \n- Food: \n' },
  { name: 'Study plan', dye: '#8a3f86', text: '# Study plan\n\n**Exam:** \n**Date:** \n\n## Topics\n- [ ] Read it once\n- [ ] Solve old papers\n- [ ] Revise weak parts\n\n## Questions to ask\n> Write down what you could not explain to a friend.\n' },
  { name: 'Project brief', dye: '#a06f00', text: '# Project brief\n\n## Problem\n\n\n## Who it is for\n\n\n## What done looks like\n- [ ] \n\n## Out of scope\n- \n\n## Risks\n- \n' },
];

export function applyTheme(dark = localStorage.getItem('theme') === 'dark') { document.documentElement.dataset.theme = dark ? 'dark' : 'light'; }
export function Theme() {
  const [dark, setDark] = useState(document.documentElement.dataset.theme === 'dark');
  return <button type="button" aria-pressed={dark} onClick={() => { localStorage.setItem('theme', dark ? 'light' : 'dark'); applyTheme(!dark); setDark(!dark); }}>Dark</button>;
}

/** Formatting writes plain Markdown marks, so it merges like any other typing. */
export function Format({ session, box }: { session: Session; box: RefObject<HTMLTextAreaElement | null> }) {
  const wrap = (mark: string) => {
    const el = box.current!, { selectionStart: a, selectionEnd: b } = el;
    session.edit(b, 0, mark); session.edit(a, 0, mark); session.select(a + mark.length, b + mark.length);
  };
  const lines = (mark: string) => {
    const el = box.current!, { selectionStart: a, selectionEnd: b, value } = el, starts = [value.lastIndexOf('\n', a - 1) + 1];
    for (let k = value.indexOf('\n', a); k >= 0 && k + 1 < b; k = value.indexOf('\n', k + 1)) if (k >= a) starts.push(k + 1);
    for (const at of [...starts].reverse()) session.edit(at, 0, mark);
    session.select(a + mark.length, b + mark.length * starts.length);
  };
  const tools: [string, string, () => void][] = [['Bold', 'b', () => wrap('**')], ['Italic', 'i', () => wrap('*')], ['Code', 'c', () => wrap('`')], ['Heading', 'h', () => lines('## ')], ['List', 'l', () => lines('- ')], ['Checklist', 't', () => lines('- [ ] ')], ['Quote', 'q', () => lines('> ')]];
  return <div className="format" role="toolbar" aria-label="Formatting">{tools.map(([name, k, run]) => <button key={name} className={`f-${k}`} onMouseDown={(e) => e.preventDefault()} onClick={run}>{name}</button>)}</div>;
}

function inline(s: string): ReactNode[] {
  return s.split(/(\*\*[^*\n]+\*\*|\*[^*\n]+\*|`[^`\n]+`|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))/).map((t, k) => {
    const link = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(t);
    if (link) return <a key={k} href={link[2]} target="_blank" rel="noreferrer">{link[1]}</a>;
    if (/^\*\*[^*]+\*\*$/.test(t)) return <strong key={k}>{t.slice(2, -2)}</strong>;
    if (/^\*[^*]+\*$/.test(t)) return <em key={k}>{t.slice(1, -1)}</em>;
    return /^`[^`]+`$/.test(t) ? <code key={k}>{t.slice(1, -1)}</code> : t;
  });
}
/** A small Markdown reader. It builds elements, never HTML strings, so shared text cannot inject a script. */
export function Preview({ text }: { text: string }) {
  const out: ReactNode[] = [], rows = text.split('\n');
  const take = (re: RegExp, k: number) => { const got: string[] = []; while (k + got.length < rows.length && re.test(rows[k + got.length])) got.push(rows[k + got.length].replace(re, '')); return got; };
  for (let k = 0; k < rows.length;) {
    const row = rows[k], head = /^(#{1,3}) +(.*)/.exec(row); let got: string[];
    if (!row.trim()) k++;
    else if (row.startsWith('```')) { let e = k + 1; while (e < rows.length && !rows[e].startsWith('```')) e++; out.push(<pre key={k}>{rows.slice(k + 1, e).join('\n')}</pre>); k = e + 1; }
    else if (head) { const H = `h${head[1].length}` as 'h1'; out.push(<H key={k}>{inline(head[2])}</H>); k++; }
    else if (/^---+\s*$/.test(row)) { out.push(<hr key={k} />); k++; }
    else if ((got = take(/^[-*] \[(?=[ xX]\] )/, k)).length) { out.push(<ul key={k} className="tasks">{got.map((g, j) => <li key={j}><input type="checkbox" disabled checked={g[0] !== ' '} />{inline(g.slice(3))}</li>)}</ul>); k += got.length; }
    else if ((got = take(/^[-*] (?!\[[ xX]\] )/, k)).length) { out.push(<ul key={k}>{got.map((g, j) => <li key={j}>{inline(g)}</li>)}</ul>); k += got.length; }
    else if ((got = take(/^\d+[.)] /, k)).length) { out.push(<ol key={k}>{got.map((g, j) => <li key={j}>{inline(g)}</li>)}</ol>); k += got.length; }
    else if ((got = take(/^> ?/, k)).length) { out.push(<blockquote key={k}>{inline(got.join('\n'))}</blockquote>); k += got.length; }
    else { const from = k++; while (k < rows.length && rows[k].trim() && !/^(#{1,3} |```|[-*] |\d+[.)] |> ?|---+\s*$)/.test(rows[k])) k++; out.push(<p key={from}>{inline(rows.slice(from, k).join('\n'))}</p>); }
  }
  return <div className="text preview">{out.length ? out : <p>Nothing to preview yet.</p>}</div>;
}
