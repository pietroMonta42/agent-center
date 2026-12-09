// Item card: slides in from the right, keeps the list visible behind it.
import { esc, num, ago, md, KINDS, SEV, api, $ } from './lib.js';
import { store, useOf, toast } from './main.js';
import { openEditor, splitFm } from './editor.js';

let openId = null;
export const isDrawerOpen = () => !!openId;
export function closeDrawer() {
  const d = $('#drawer'); d.classList.remove('open'); d.setAttribute('aria-hidden', 'true'); openId = null;
}

const isCache = (p) => /\/plugins\/cache\//i.test(p || '');

export async function openDrawer(id) {
  const it = store.byId.get(id); if (!it) return;
  openId = id;
  const d = $('#drawer');
  const u = useOf(it);
  const a = store.env.active.find((x) => x.id === id); const off = store.env.off.find((x) => x.id === id);
  const findings = store.health.findings.filter((f) => f.item === id || f.items?.includes(id));
  // ~/.claude.json is rewritten by Claude Code all the time: never edit it from here.
  const editable = ['skill', 'agent', 'command', 'rule', 'memory'].includes(it.kind) || /(settings(\.local)?|hooks|\.mcp)\.json$/.test(it.path);
  d.innerHTML = `
    <header style="--ink-c:${KINDS[it.kind]?.ink}">
      <button class="btn sm ghost x" id="dr-close" aria-label="Chiudi">Chiudi</button>
      <div class="row small"><span class="tag ink" style="--ink-c:${KINDS[it.kind]?.ink}">${KINDS[it.kind]?.label}</span><span class="muted">${esc(it.source.label)}</span></div>
      <h2 class="riso">${esc(it.name)}</h2>
      ${it.description ? `<p class="muted" style="margin:8px 0 0">${esc(it.description)}</p>` : ''}
      <div class="row" style="margin-top:14px">
        ${editable ? `<button class="btn primary sm" id="dr-edit" ${isCache(it.path) ? 'title="File nella cache dei plugin: lo apro in sola lettura"' : ''}>${isCache(it.path) ? 'Leggi a tutto schermo' : 'Modifica'}</button>` : ''}
        <button class="btn sm" id="dr-ask"><span class="spark" style="color:var(--plate)">✳</span>Chiedi a Claude</button>
        <button class="btn sm ghost" id="dr-code">Apri nell'editor</button>
        <button class="btn sm ghost" id="dr-reveal">Mostra nella cartella</button>
      </div>
    </header>
    <div class="body">
      <dl class="facts">
        <dt>Qui</dt><dd>${a ? (a.shadowedBy ? `sostituito da un'altra versione` : `attivo, ${esc(a.reason)}`) : off ? `spento, ${esc(off.reason)}` : `non riguarda ${esc(store.env.env.label)}`}</dd>
        <dt>File</dt><dd class="mono small">${esc(it.display)}</dd>
        ${it.plugin ? `<dt>Plugin</dt><dd>${esc(it.plugin)}</dd>` : ''}
        <dt>Peso</dt><dd>${it.lines ? `${it.lines} righe, ~${num(it.tokens)} token. ` : ''}${it.startupTokens == null ? 'All\'avvio dipende dai tool del server.' : `All'avvio ~${num(it.startupTokens)} token.`}</dd>
        <dt>Uso</dt><dd>${u ? `${u.n} volte in ${u.sessions} sessioni, l'ultima ${ago(u.last)}${u.projects?.length ? `<br><span class="small muted">${u.projects.map((p) => esc(p.split('/').pop())).join(', ')}</span>` : ''}` : ['skill', 'agent', 'command', 'mcp'].includes(it.kind) ? 'Mai usato nei transcript' : '–'}</dd>
        ${Object.keys(it.meta || {}).filter((k) => !['name', 'description'].includes(k)).map((k) => `<dt>${esc(k)}</dt><dd>${esc(Array.isArray(it.meta[k]) ? it.meta[k].join(', ') : typeof it.meta[k] === 'object' ? JSON.stringify(it.meta[k]) : it.meta[k])}</dd>`).join('')}
      </dl>
      ${findings.length ? `<div class="stack" style="gap:0;margin-bottom:16px">${findings.map((f) => `<div class="finding" style="--ink-c:${SEV[f.sev].ink}"><div class="bar"></div><div><div class="msg">${esc(f.message)}</div>${f.fix ? `<div class="fix">${esc(f.fix)}</div>` : ''}</div><span></span></div>`).join('')}</div>` : ''}
      ${it.extra ? `<pre class="fm">${esc(it.kind === 'hook' ? it.extra.command : JSON.stringify({ command: it.extra.command, args: it.extra.args, url: it.extra.url, env: it.extra.env }, null, 2))}</pre>` : ''}
      <div id="dr-content"><span class="busy"></span></div>
    </div>`;
  d.classList.add('open'); d.setAttribute('aria-hidden', 'false');
  $('#dr-close').onclick = closeDrawer;
  $('#dr-ask').onclick = () => { closeDrawer(); location.hash = `#/claude?attach=${encodeURIComponent(id)}&q=`; };
  $('#dr-code').onclick = () => api('/api/open', { path: it.path });
  $('#dr-reveal').onclick = () => api('/api/open', { path: it.path, reveal: true });
  $('#dr-edit')?.addEventListener('click', () => openEditor({ path: it.path, kind: it.kind, readOnly: isCache(it.path), title: it.name }));
  $('#dr-close').focus();

  if (it.kind === 'hook' || it.kind === 'mcp' || it.kind === 'config') { $('#dr-content').innerHTML = ''; return; }
  try {
    const f = await api(`/api/file?path=${encodeURIComponent(it.path)}`);
    if (openId !== id) return;
    const { fm, body } = splitFm(f.content);
    $('#dr-content').innerHTML = `${fm ? `<pre class="fm">${esc(fm)}</pre>` : ''}<div class="prose">${md(body)}</div>`;
  } catch (e) { $('#dr-content').innerHTML = `<div class="empty">${esc(e.message)}</div>`; toast(e.message, 'err'); }
}
