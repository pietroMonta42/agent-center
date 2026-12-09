import { esc, num, ago, KINDS, fuzzyScore, $, $$, debounce } from '../lib.js';
import { store, useOf, activeIds, render as rerender } from '../main.js';
import { openDrawer } from '../drawer.js';
import { scatter, bindScatterTips } from './charts.js';

const st = {
  kinds: new Set(), q: '', source: '', sort: { key: 'name', dir: 1 },
  mode: localStorage.getItem('agentcenter.catmode') || 'tabella', scope: 'env', unused: false, sel: 0,
};
let rows = [];
const TRACKED = new Set(['skill', 'agent', 'command', 'mcp']);

function filtered(s) {
  const act = activeIds();
  const days = 30; const since = Date.now() - days * 864e5;
  let list = s.inv.items.filter((i) => {
    if (st.kinds.size && !st.kinds.has(i.kind)) return false;
    if (st.source && i.source.id !== st.source) return false;
    if (st.scope === 'env' && !act.has(i.id)) return false;
    if (st.unused) { if (!['skill', 'agent', 'command', 'mcp'].includes(i.kind)) return false; const u = useOf(i); if (u && u.last >= since) return false; }
    return true;
  });
  const val = (i) => {
    const u = useOf(i);
    switch (st.sort.key) {
      case 'kind': return i.kind; case 'source': return i.source.label;
      case 'startup': return i.startupTokens ?? -1; case 'uses': return u?.n || 0; case 'last': return u?.last || 0;
      case 'lines': return i.lines; default: return i.name.toLowerCase();
    }
  };
  if (st.q) {
    list = list.map((i) => ({ i, sc: Math.max(fuzzyScore(st.q, i.name) * 2, fuzzyScore(st.q, i.description || '') * 0.6, fuzzyScore(st.q, i.source.label) * 0.5) }))
      .filter((x) => x.sc > 0).sort((a, b) => b.sc - a.sc).map((x) => x.i);
  } else {
    list.sort((a, b) => { const x = val(a); const y = val(b); return (x > y ? 1 : x < y ? -1 : 0) * st.sort.dir; });
  }
  return list;
}

const th = (key, label, cls = '') => `<th data-sort="${key}" class="${cls}" ${st.sort.key === key && !st.q ? `aria-sort="${st.sort.dir > 0 ? 'ascending' : 'descending'}"` : ''}>${label}</th>`;

export function render(s) {
  const p = s.params;
  if (p.get('kind')) { st.kinds = new Set(p.get('kind').split(',')); st.scope = 'all'; p.delete('kind'); history.replaceState(null, '', '#/catalogo'); }
  if (p.get('unused')) { st.unused = true; p.delete('unused'); }
  rows = filtered(s);
  if (st.sel >= rows.length) st.sel = Math.max(0, rows.length - 1);
  const counts = {}; for (const i of s.inv.items) counts[i.kind] = (counts[i.kind] || 0) + 1;
  const sources = [...new Map(s.inv.items.map((i) => [i.source.id, i.source])).values()].sort((a, b) => a.label.localeCompare(b.label));

  let body;
  if (!rows.length) body = `<div class="empty">Nessun elemento con questi filtri. ${st.scope === 'env' ? 'Prova a guardare tutte le fonti invece del solo ambiente corrente.' : ''}</div>`;
  else if (st.mode === 'schede') {
    body = `<div class="cards">${rows.map((i) => { const u = useOf(i); return `<button class="card" style="--ink-c:${KINDS[i.kind]?.ink}" data-open="${i.id}">
      <span class="row small muted"><span>${KINDS[i.kind]?.label}</span><span class="spacer"></span><span>${esc(i.source.label)}</span></span>
      <b>${esc(i.name)}</b><p>${esc(i.description || i.display)}</p>
      <span class="foot"><span class="tag">${i.startupTokens == null ? 'avvio n/d' : `${num(i.startupTokens)} token`}</span>${TRACKED.has(i.kind) ? `<span class="tag">${u ? `${u.n} usi` : 'mai usato'}</span>` : ''}${i.errors?.length ? '<span class="tag ink" style="--ink-c:var(--s-broken)">errori</span>' : ''}</span>
    </button>`; }).join('')}</div>`;
  } else if (st.mode === 'mappa') {
    const pts = rows.filter((i) => ['skill', 'agent', 'command', 'rule', 'memory'].includes(i.kind)).map((i) => ({ id: i.id, x: i.startupTokens || 0, y: useOf(i)?.n || 0, kind: i.kind, name: i.name }));
    body = `<section class="panel">${scatter(pts)}<p class="small muted" style="margin:8px 0 0">Ogni punto è un elemento. In basso a destra ci sono quelli che costano token a ogni avvio ma non vengono mai usati: i primi candidati da togliere. I cerchi tratteggiati non sono mai stati usati.</p></section>`;
  } else {
    body = `<table class="tbl"><thead><tr>${th('name', 'Nome')}${th('kind', 'Tipo')}${th('source', 'Fonte')}${th('startup', 'Avvio', 'r')}${th('uses', 'Usi', 'r')}${th('last', 'Ultimo uso')}${th('lines', 'Righe', 'r')}</tr></thead><tbody>
      ${rows.map((i, idx) => { const u = useOf(i); return `<tr class="item ${idx === st.sel ? 'sel' : ''}" data-open="${i.id}" data-idx="${idx}">
        <td><div class="nm"><i class="swatch" style="--ink-c:${KINDS[i.kind]?.ink}"></i>${esc(i.name)}${i.errors?.length ? ' <span class="tag ink" style="--ink-c:var(--s-broken)">errori</span>' : ''}</div><div class="ds">${esc(i.description || '')}</div></td>
        <td>${KINDS[i.kind]?.label || i.kind}</td>
        <td class="muted">${esc(i.source.label)}</td>
        <td class="r">${i.startupTokens == null ? '<span class="faint" title="Dipende dai tool esposti dal server">n/d</span>' : num(i.startupTokens)}</td>
        ${TRACKED.has(i.kind) ? `<td class="r">${u ? u.n : '<span class="faint">0</span>'}</td>
        <td class="muted">${u ? ago(u.last) : '<span class="faint">mai</span>'}</td>` : '<td class="r faint" title="Non misurabile dai transcript">–</td><td></td>'}
        <td class="r muted">${i.lines || ''}</td></tr>`; }).join('')}
    </tbody></table>`;
  }

  return `
  <h1 class="riso h-display">Catalogo</h1>
  <p class="lede">${rows.length} di ${s.inv.items.length} elementi${st.scope === 'env' ? `, attivi in ${esc(s.env.env.label)}` : ', da tutte le fonti'}. Frecce o J/K per muoverti, Invio per aprire.</p>
  <div class="toolbar">
    <input class="field" id="cat-q" placeholder="Filtra per nome, description o fonte" value="${esc(st.q)}" style="width:300px" aria-label="Filtra">
    <div class="seg" role="group" aria-label="Ambito">
      <button data-scope="env" aria-pressed="${st.scope === 'env'}">Attivi qui</button><button data-scope="all" aria-pressed="${st.scope === 'all'}">Tutte le fonti</button>
    </div>
    <select class="field" id="cat-src" aria-label="Fonte"><option value="">Ogni fonte</option>${sources.map((x) => `<option value="${esc(x.id)}" ${st.source === x.id ? 'selected' : ''}>${esc(x.label)}</option>`).join('')}</select>
    <button class="chip" id="cat-unused" aria-pressed="${st.unused}" style="--ink-c:var(--s-broken)"><i></i>Mai usati in 30 giorni</button>
    <span class="spacer"></span>
    <div class="seg" role="group" aria-label="Vista">${['tabella', 'schede', 'mappa'].map((m) => `<button data-mode="${m}" aria-pressed="${st.mode === m}">${m[0].toUpperCase() + m.slice(1)}</button>`).join('')}</div>
  </div>
  <div class="row" style="margin-bottom:16px">${Object.keys(KINDS).filter((k) => counts[k]).map((k) => `<button class="chip" data-kind="${k}" aria-pressed="${st.kinds.has(k)}" style="--ink-c:${KINDS[k].ink}"><i></i>${KINDS[k].plural} <span class="n">${counts[k]}</span></button>`).join('')}</div>
  ${body}`;
}

export function mount(root) {
  const q = $('#cat-q', root);
  q.addEventListener('input', debounce(() => { st.q = q.value; st.sel = 0; rerender(); const n = $('#cat-q'); n.focus(); n.setSelectionRange(n.value.length, n.value.length); }, 90));
  q.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown' || e.key === 'Enter') { e.preventDefault(); q.blur(); if (e.key === 'Enter' && rows[0]) openDrawer(rows[0].id); } });
  $('#cat-src', root).addEventListener('change', (e) => { st.source = e.target.value; rerender(); });
  $('#cat-unused', root).addEventListener('click', () => { st.unused = !st.unused; rerender(); });
  $$('[data-kind]', root).forEach((b) => b.addEventListener('click', (e) => {
    const k = b.dataset.kind;
    if (e.shiftKey || e.ctrlKey) { st.kinds.has(k) ? st.kinds.delete(k) : st.kinds.add(k); }
    else st.kinds = st.kinds.size === 1 && st.kinds.has(k) ? new Set() : new Set([k]);
    rerender();
  }));
  $$('[data-scope]', root).forEach((b) => b.addEventListener('click', () => { st.scope = b.dataset.scope; rerender(); }));
  $$('[data-mode]', root).forEach((b) => b.addEventListener('click', () => { st.mode = b.dataset.mode; localStorage.setItem('agentcenter.catmode', st.mode); rerender(); }));
  $$('th[data-sort]', root).forEach((h) => h.addEventListener('click', () => {
    const k = h.dataset.sort; st.sort = { key: k, dir: st.sort.key === k ? -st.sort.dir : (['uses', 'startup', 'last', 'lines'].includes(k) ? -1 : 1) }; st.q = ''; rerender();
  }));
  bindScatterTips(root);
}

export function onKey(e) {
  if (st.mode !== 'tabella' || !rows.length) return;
  const move = (d) => {
    st.sel = Math.max(0, Math.min(rows.length - 1, st.sel + d));
    $$('tr.item').forEach((tr) => tr.classList.toggle('sel', Number(tr.dataset.idx) === st.sel));
    $(`tr.item[data-idx="${st.sel}"]`)?.scrollIntoView({ block: 'nearest' });
  };
  if (e.key === 'ArrowDown' || e.key === 'j') { e.preventDefault(); move(1); }
  else if (e.key === 'ArrowUp' || e.key === 'k') { e.preventDefault(); move(-1); }
  else if (e.key === 'Enter') { e.preventDefault(); openDrawer(rows[st.sel].id); }
  else if (e.key === 'f') { e.preventDefault(); $('#cat-q')?.focus(); }
}
