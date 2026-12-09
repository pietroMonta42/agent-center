import { esc, num, ago, KINDS, api, $, $$ } from '../lib.js';
import { store, useOf, render as rerender } from '../main.js';
import { dayBars } from './charts.js';

let range = 30;

function hbars(list, inkFor) {
  const max = Math.max(1, ...list.map((x) => x.v));
  return list.map((x) => `<div class="hbar" ${x.id ? `data-open="${x.id}" style="cursor:pointer"` : ''}>
    <span class="nm" title="${esc(x.label)}">${esc(x.label)}</span>
    <span class="track"><i style="width:${(x.v / max) * 100}%;--ink-c:${inkFor(x)}"></i></span>
    <span class="muted small">${x.fmt || num(x.v)}</span></div>`).join('');
}

export function render(s) {
  const u = s.usage;
  if (!u.ready) {
    const p = s.progress;
    return `<h1 class="riso h-display">Uso</h1><p class="lede">Sto leggendo i transcript di Claude Code in locale. La prima volta richiede qualche secondo, poi legge solo le righe nuove.</p>
      <div class="panel" style="max-width:520px;margin-top:20px"><div class="progress"><i style="width:${p ? (p.done / Math.max(1, p.total)) * 100 : 5}%"></i></div><p class="small muted">${p ? `${p.done} di ${p.total} file` : 'Avvio'}</p></div>`;
  }
  const since = Date.now() - range * 864e5;
  const days = Object.entries(u.byDay).filter(([d]) => Date.parse(d) >= since - 864e5);
  const sum = days.reduce((a, [, v]) => ({ in: a.in + v.in, out: a.out + v.out, cr: a.cr + v.cr, cw: a.cw + v.cw }), { in: 0, out: 0, cr: 0, cw: 0 });
  const totalTok = sum.in + sum.out + sum.cr + sum.cw;
  const cacheShare = totalTok ? Math.round((sum.cr / totalTok) * 100) : 0;

  const models = Object.entries(u.byModel).map(([m, v]) => ({ label: m.replace(/^claude-/, ''), v: v.in + v.out + v.cr + v.cw })).sort((a, b) => b.v - a.v).slice(0, 8);
  const projects = Object.entries(u.byProject).filter(([, v]) => v.last >= since).map(([p, v]) => ({ label: p.split('/').slice(-2).join('/'), v: v.tok, fmt: `${num(v.tok)}, ${v.sessions} sess.` })).sort((a, b) => b.v - a.v).slice(0, 10);

  // join inventory with usage
  const itemsUsed = s.inv.items.filter((i) => ['skill', 'agent', 'command', 'mcp'].includes(i.kind)).map((i) => ({ i, u: useOf(i) }));
  const seenU = new Set();
  const top = itemsUsed.filter((x) => x.u && !seenU.has(x.u) && seenU.add(x.u)).sort((a, b) => b.u.n - a.u.n).slice(0, 14)
    .map((x) => ({ id: x.i.id, label: x.i.plugin ? `${x.i.plugin.split('@')[0]}:${x.i.name}` : x.i.name, v: x.u.n, kind: x.i.kind, fmt: `${x.u.n} in ${x.u.sessions} sess.` }));
  const never = itemsUsed.filter((x) => !x.u || x.u.last < since).sort((a, b) => (b.i.startupTokens || 0) - (a.i.startupTokens || 0));
  const neverTok = never.reduce((a, x) => a + (x.i.startupTokens || 0), 0);
  const tools = Object.entries(u.byItem).filter(([k]) => k.startsWith('tool:')).map(([k, v]) => ({ label: k.slice(5), v: v.n })).sort((a, b) => b.v - a.v).slice(0, 10);
  // usage of things not in the inventory (e.g. built-in agents, removed skills)
  const known = new Set(itemsUsed.flatMap((x) => x.u?.keys || []));
  const orphans = Object.entries(u.byItem).filter(([k]) => /^(skill|agent):/.test(k) && !known.has(k)).sort((a, b) => b[1].n - a[1].n).slice(0, 8);

  return `
  <div class="row" style="align-items:flex-end">
    <div><h1 class="riso h-display">Uso</h1><p class="lede">Dai transcript locali di Claude Code. Niente esce da questa macchina.</p></div>
    <span class="spacer"></span>
    <div class="seg" role="group" aria-label="Periodo">${[7, 30, 90].map((d) => `<button data-range="${d}" aria-pressed="${range === d}">${d} giorni</button>`).join('')}</div>
    <button class="btn sm" id="reindex">${s.usage.indexing ? '<span class="busy"></span>' : ''}Aggiorna</button>
  </div>
  <div class="kpis">
    <div class="kpi"><b>${num(totalTok)}</b><span>token in ${range} giorni</span></div>
    <div class="kpi"><b>${cacheShare}%</b><span>letti dalla cache</span></div>
    <div class="kpi"><b>${u.sessions}</b><span>sessioni indicizzate</span></div>
    <div class="kpi"><b>${never.length}</b><span>elementi mai usati, ${num(neverTok)} token a ogni avvio</span></div>
  </div>
  <section class="panel bars">${dayBars(u.byDay, range)}</section>
  <div class="grid-2" style="margin-top:20px">
    <div class="stack">
      <section class="panel"><div class="panel-head"><h2 class="h-section">Più usati</h2><span class="faint small">skill, subagenti, comandi, MCP</span></div>
        ${top.length ? hbars(top, (x) => KINDS[x.kind].ink) : '<div class="empty">Ancora nessun uso registrato.</div>'}</section>
      <section class="panel"><div class="panel-head"><h2 class="h-section">Mai usati negli ultimi ${range} giorni</h2><span class="spacer"></span><button class="btn sm ghost" data-go="catalogo?unused=1">Vedi nel catalogo</button></div>
        ${never.length ? never.slice(0, 16).map((x) => `<div class="eff-row" data-open="${x.i.id}"><span class="nm"><i class="swatch" style="--ink-c:${KINDS[x.i.kind].ink}"></i> ${esc(x.i.name)}</span><span class="why">${esc(x.i.source.label)}</span><span class="small">${x.i.startupTokens == null ? 'n/d' : `${num(x.i.startupTokens)} tok`}</span></div>`).join('') + (never.length > 16 ? `<p class="small muted">e altri ${never.length - 16}</p>` : '') : '<div class="empty">Tutto quello che è installato viene usato.</div>'}
      </section>
    </div>
    <div class="stack">
      <section class="panel"><div class="panel-head"><h2 class="h-section">Per modello</h2></div>${hbars(models, () => 'var(--k-agent)')}</section>
      <section class="panel"><div class="panel-head"><h2 class="h-section">Per progetto</h2></div>${projects.length ? hbars(projects, () => 'var(--k-command)') : '<div class="muted small">Nessun progetto nel periodo.</div>'}</section>
      <section class="panel"><div class="panel-head"><h2 class="h-section">Tool più chiamati</h2></div>${hbars(tools, () => 'var(--k-hook)')}</section>
      ${orphans.length ? `<section class="panel flat"><div class="panel-head"><h2 class="h-section">Usati ma non installati qui</h2></div><p class="small muted" style="margin-top:0">Subagenti integrati o elementi rimossi che compaiono nei transcript.</p>${orphans.map(([k, v]) => `<div class="eff-row"><span class="nm">${esc(k.replace(':', ': '))}</span><span class="why">${ago(v.last)}</span><span class="small">${v.n}</span></div>`).join('')}</section>` : ''}
    </div>
  </div>
  <p class="small faint">Indicizzati ${u.files} transcript in ${u.ms} ms, ${ago(u.indexedAt)}.</p>`;
}

export function mount(root) {
  $$('[data-range]', root).forEach((b) => b.addEventListener('click', () => { range = Number(b.dataset.range); rerender(); }));
  $('#reindex', root).addEventListener('click', async () => { await api('/api/usage/refresh', {}); store.usage.indexing = true; rerender(); });
}
