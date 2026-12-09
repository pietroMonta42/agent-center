// Overlay host + Ctrl+K command palette (items and actions in one list).
import { esc, $, $$, fuzzyScore, KINDS } from './lib.js';
import { store, go, setEnv, toast } from './main.js';
import { openDrawer } from './drawer.js';

let onCancel = null;
export const isOverlayOpen = () => !$('#overlay').hidden;
export function showOverlay(html, cancel = null) {
  const o = $('#overlay');
  o.innerHTML = html; o.hidden = false; onCancel = cancel;
  o.onclick = (e) => { if (e.target === o || e.target.closest('[data-close]')) closeOverlay(); };
}
export function closeOverlay(confirmed = false) {
  const o = $('#overlay'); if (o.hidden) return;
  o.hidden = true; o.innerHTML = '';
  const cb = onCancel; onCancel = null;
  if (!confirmed && cb) cb();
}

function actions() {
  const a = [
    { label: 'Vai a Home', hint: '1', run: () => go('home') },
    { label: 'Vai al Catalogo', hint: '2', run: () => go('catalogo') },
    { label: "Vai all'Uso", hint: '3', run: () => go('uso') },
    { label: 'Vai agli Ambienti', hint: '4', run: () => go('ambienti') },
    { label: 'Vai ai Flussi', hint: '5', run: () => go('flussi') },
    { label: 'Chiedi a Claude', hint: '0', run: () => go('claude') },
    { label: 'Crea una skill con Claude', hint: 'N', run: () => go('claude', { q: 'Crea una skill che ' }) },
    { label: 'Crea un subagente con Claude', run: () => go('claude', { q: 'Crea un subagente che ' }) },
    { label: 'Crea un comando con Claude', run: () => go('claude', { q: 'Crea un comando slash che ' }) },
    { label: 'Mostra gli elementi mai usati', run: () => go('catalogo', { unused: 1 }) },
    { label: 'Rileggi tutti i file', hint: 'R', run: () => $('#rescan').click() },
    { label: 'Cambia tema chiaro o scuro', run: () => $('#theme').click() },
    { label: 'Spegni AgentCenter', run: () => $('#quit').click() },
  ];
  for (const e of store.inv.envs) a.push({ label: `Passa all'ambiente ${e.label}`, run: () => setEnv(e.id).then(() => toast(`Ambiente: ${e.label}`)) });
  return a;
}

export function openPalette() {
  showOverlay(`<div class="dialog palette" role="dialog" aria-label="Cerca"><input id="pal-q" placeholder="Cerca skill, subagenti, comandi, hook, MCP o azioni" autocomplete="off" aria-controls="pal-list"><ul id="pal-list" role="listbox"></ul>
    <footer class="small muted" style="justify-content:flex-start;gap:16px"><span><kbd>↑</kbd> <kbd>↓</kbd> per scegliere</span><span><kbd>Invio</kbd> per aprire</span><span><kbd>Esc</kbd> per chiudere</span></footer></div>`);
  const q = $('#pal-q'); const ul = $('#pal-list');
  let results = []; let sel = 0;
  const acts = actions();
  const draw = () => {
    const s = q.value.trim();
    const items = store.inv.items.map((i) => ({ type: 'item', i, sc: s ? Math.max(fuzzyScore(s, i.name) * 2, fuzzyScore(s, i.description || '') * 0.5) : 0 }))
      .filter((x) => !s || x.sc > 0).sort((a, b) => b.sc - a.sc).slice(0, s ? 30 : 8);
    const as = acts.map((a) => ({ type: 'act', a, sc: s ? fuzzyScore(s, a.label) : 0 })).filter((x) => !s || x.sc > 0).sort((a, b) => b.sc - a.sc).slice(0, s ? 6 : 7);
    results = s && items[0] && as[0] && as[0].sc > items[0].sc ? [...as, ...items] : [...items, ...as];
    if (!s) results = [...as, ...items];
    // a sentence rather than a name: offer to ask Claude first
    if (s.split(/\s+/).length >= 3 || (s.length > 18 && !items.length)) results.unshift({ type: 'act', a: { label: `Chiedi a Claude: ${s}`, hint: '↵', run: () => go('claude', { q: s, new: 1 }) }, sc: 1e9 });
    sel = Math.min(sel, Math.max(0, results.length - 1));
    let lastType = null;
    ul.innerHTML = results.map((r, idx) => {
      const head = r.type !== lastType ? `<div class="group">${r.type === 'act' ? 'Azioni' : 'Elementi'}</div>` : '';
      lastType = r.type;
      return head + (r.type === 'item'
        ? `<li role="option" data-idx="${idx}" aria-selected="${idx === sel}"><i class="swatch" style="--ink-c:${KINDS[r.i.kind]?.ink}"></i><span class="t">${esc(r.i.name)}<small class="faint">${esc(r.i.description || '')}</small></span><span class="small faint">${esc(r.i.source.label)}</span></li>`
        : `<li role="option" data-idx="${idx}" aria-selected="${idx === sel}"><span></span><span class="t">${esc(r.a.label)}</span>${r.a.hint ? `<kbd>${r.a.hint}</kbd>` : '<span></span>'}</li>`);
    }).join('') || '<div class="group">Nessun risultato</div>';
  };
  const run = (r) => { if (!r) return; closeOverlay(true); if (r.type === 'item') openDrawer(r.i.id); else r.a.run(); };
  q.addEventListener('input', () => { sel = 0; draw(); });
  q.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(results.length - 1, sel + 1); draw(); $(`li[data-idx="${sel}"]`, ul)?.scrollIntoView({ block: 'nearest' }); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(0, sel - 1); draw(); $(`li[data-idx="${sel}"]`, ul)?.scrollIntoView({ block: 'nearest' }); }
    else if (e.key === 'Enter') { e.preventDefault(); run(results[sel]); }
  });
  ul.addEventListener('click', (e) => { const li = e.target.closest('li[data-idx]'); if (li) run(results[Number(li.dataset.idx)]); });
  ul.addEventListener('mousemove', (e) => { const li = e.target.closest('li[data-idx]'); if (li && Number(li.dataset.idx) !== sel) { sel = Number(li.dataset.idx); $$('li', ul).forEach((x) => x.setAttribute('aria-selected', x === li)); } });
  draw(); q.focus();
}
