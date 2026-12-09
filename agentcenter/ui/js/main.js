// App shell: state, routing, live updates, keyboard. Views render HTML strings and bind via delegation.
import { $, $$, esc, api, mb } from './lib.js';
import * as home from './views/home.js';
import * as catalog from './views/catalog.js';
import * as usage from './views/usage.js';
import * as envs from './views/envs.js';
import * as flows from './views/flows.js';
import * as claude from './views/claude.js';
import { openDrawer, closeDrawer, isDrawerOpen } from './drawer.js';
import { openPalette, closeOverlay, isOverlayOpen } from './palette.js';
import { isEditorOpen, closeEditor } from './editor.js';

const VIEWS = { claude, home, catalogo: catalog, uso: usage, ambienti: envs, flussi: flows };

export const store = {
  inv: null, health: null, usage: { ready: false }, env: null, sys: null,
  envId: localStorage.getItem('agentcenter.env') || 'user',
  view: 'home', params: new URLSearchParams(),
  byId: new Map(),
  progress: null,
};

// ------------------------------------------------------------ usage join (mirror of server usageKeys)
export function usageKeys(it) {
  const k = (s) => `${it.kind}:${s}`.toLowerCase();
  if (it.kind === 'mcp' && it.plugin) return [k(`plugin_${it.plugin.split('@')[0]}_${it.name}`), k(it.name)];
  const ns = it.plugin ? `${it.plugin.split('@')[0]}:` : '';
  return ns ? [k(ns + it.name), k(it.name)] : [k(it.name)];
}
// Skills and commands share one namespace (/read-wiki is logged as a command even for a skill):
// usage is the sum of the first matching key of each kind. Mirror of server mergeUsage.
let useCache = { src: null, map: new Map() };
export function useOf(it) {
  const b = store.usage?.byItem; if (!b) return null;
  if (useCache.src !== b) useCache = { src: b, map: new Map() };
  const groups = [usageKeys(it)];
  if (it.kind === 'skill' || it.kind === 'command') groups.push(usageKeys({ ...it, kind: it.kind === 'skill' ? 'command' : 'skill' }));
  const hits = groups.map((g) => g.find((k) => b[k])).filter(Boolean);
  if (!hits.length) return null;
  const id = hits.join('|');
  // Same object for the same keys: views dedupe copies of one element by identity.
  if (!useCache.map.has(id)) {
    const parts = hits.map((k) => b[k]);
    useCache.map.set(id, parts.length === 1 ? { ...parts[0], keys: hits } : {
      n: parts.reduce((a, p) => a + p.n, 0), sessions: Math.max(...parts.map((p) => p.sessions)),
      last: Math.max(...parts.map((p) => p.last)), projects: [...new Set(parts.flatMap((p) => p.projects || []))].slice(0, 12), keys: hits,
    });
  }
  return useCache.map.get(id);
}
export const activeIds = () => new Set((store.env?.active || []).filter((a) => !a.shadowedBy).map((a) => a.id));

// ------------------------------------------------------------ data
export async function loadAll() {
  const [inv, health, u] = await Promise.all([api('/api/inventory'), api('/api/health'), api('/api/usage')]);
  store.inv = inv; store.health = health; store.usage = u;
  store.byId = new Map(inv.items.map((i) => [i.id, i]));
  if (!inv.envs.some((e) => e.id === store.envId)) store.envId = 'user';
  store.env = await api(`/api/env?id=${encodeURIComponent(store.envId)}`);
  renderEnvPicker();
}
export async function setEnv(id) {
  store.envId = id; localStorage.setItem('agentcenter.env', id);
  store.env = await api(`/api/env?id=${encodeURIComponent(id)}`);
  $('#env').value = id;
  render();
}

function renderEnvPicker() {
  const sel = $('#env');
  sel.innerHTML = store.inv.envs.map((e) => `<option value="${esc(e.id)}">${esc(e.label)}${e.path ? '' : ' (~/.claude)'}</option>`).join('');
  sel.value = store.envId;
}

// ------------------------------------------------------------ routing
export function go(view, params = {}) {
  const q = new URLSearchParams(params).toString();
  location.hash = `#/${view}${q ? `?${q}` : ''}`;
}
function parseHash() {
  const [v, q] = location.hash.replace(/^#\/?/, '').split('?');
  store.view = VIEWS[v] ? v : 'home';
  store.params = new URLSearchParams(q || '');
}
let lastView = null;
export function render() {
  if (!store.inv) return;
  const root = $('#view');
  const V = VIEWS[store.view];
  const keepScroll = lastView === store.view;
  const sc = $('#scroll').scrollTop;
  root.onclick = null; root.onchange = null; root.oninput = null; // views that delegate on #view set these again in mount
  try {
    root.innerHTML = V.render(store);
    V.mount?.(root, store);
  } catch (e) {
    console.error(e);
    root.innerHTML = `<div class="empty">Questa vista non si è caricata: ${esc(e.message)}</div>`;
  }
  if (keepScroll) $('#scroll').scrollTop = sc; else $('#scroll').scrollTop = 0;
  lastView = store.view;
  $$('#nav a').forEach((a) => { if (a.dataset.view === store.view) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  document.title = `AgentCenter · ${$(`#nav a[data-view="${store.view}"] span`)?.textContent || ''}`;
}

// ------------------------------------------------------------ toasts
export function toast(msg, kind = '') {
  const t = document.createElement('div');
  t.className = `toast ${kind}`; t.textContent = msg;
  $('#toasts').append(t);
  setTimeout(() => t.remove(), kind === 'err' ? 6500 : 3200);
}

// ------------------------------------------------------------ live: SSE keeps the server alive and pushes changes
function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('hello', (e) => { const d = JSON.parse(e.data); showMem(d.mem); $('#ver').textContent = `v${d.version}`; });
  es.addEventListener('mem', (e) => showMem(JSON.parse(e.data)));
  es.addEventListener('inventory', async () => { await loadAll(); render(); });
  es.addEventListener('usage-progress', (e) => { store.progress = JSON.parse(e.data); if (store.view === 'uso') render(); });
  es.addEventListener('usage', async () => {
    store.progress = null;
    const [u, h] = await Promise.all([api('/api/usage'), api('/api/health')]);
    store.usage = u; store.health = h; render();
  });
  es.addEventListener('chat-step', (e) => dispatchEvent(new CustomEvent('agentcenter:chat-step', { detail: JSON.parse(e.data) })));
  es.addEventListener('bye', () => { document.body.innerHTML = '<div class="empty" style="margin:20vh auto;max-width:420px">AgentCenter è spento. Chiudi questa finestra, oppure riavvialo dal collegamento.</div>'; es.close(); });
  es.onerror = () => { /* the browser retries by itself */ };
}
function showMem(m) { if (m) $('#ram').textContent = mb(m.rss); }

// ------------------------------------------------------------ keyboard
function onKey(e) {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); return; }
  if (e.key === 'Escape') {
    if (isOverlayOpen()) return closeOverlay();
    if (isEditorOpen()) return closeEditor();
    if (isDrawerOpen()) return closeDrawer();
  }
  if (typing || isOverlayOpen() || isEditorOpen() || e.ctrlKey || e.metaKey || e.altKey) return;
  const map = { 0: 'claude', 1: 'home', 2: 'catalogo', 3: 'uso', 4: 'ambienti', 5: 'flussi' };
  if (map[e.key]) { e.preventDefault(); go(map[e.key]); return; }
  if (e.key === '/') { e.preventDefault(); openPalette(); return; }
  if (e.key === 'n') { e.preventDefault(); go('claude', { q: 'Crea una skill che ' }); return; }
  if (e.key === 'r') { e.preventDefault(); $('#rescan').click(); return; }
  VIEWS[store.view].onKey?.(e, store);
}

// ------------------------------------------------------------ boot
async function boot() {
  parseHash();
  connect();
  try { await loadAll(); } catch (e) { $('#view').innerHTML = `<div class="empty">Non riesco a leggere l'inventario: ${esc(e.message)}</div>`; return; }
  render();
  setTimeout(() => document.body.classList.remove('first-load'), 900);
  api('/api/sys').then((s) => { store.sys = s; }).catch(() => {});

  addEventListener('hashchange', () => { parseHash(); render(); });
  addEventListener('keydown', onKey);
  $('#env').addEventListener('change', (e) => setEnv(e.target.value));
  $('#open-palette').addEventListener('click', () => openPalette());
  $('#create').addEventListener('click', () => go('claude'));
  $('#theme').addEventListener('click', () => {
    const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = t; localStorage.setItem('agentcenter.theme', t);
  });
  $('#rescan').addEventListener('click', async () => {
    const r = await api('/api/rescan', {}); toast(`Riletto tutto in ${r.ms} ms`);
  });
  $('#quit').addEventListener('click', async () => { await api('/api/quit', {}).catch(() => {}); });
  // global delegation: anything with data-open opens the item card
  document.addEventListener('click', (e) => {
    const o = e.target.closest('[data-open]');
    if (o) { e.preventDefault(); openDrawer(o.dataset.open); }
    const g = e.target.closest('[data-go]');
    if (g) { e.preventDefault(); const [v, q] = g.dataset.go.split('?'); go(v, Object.fromEntries(new URLSearchParams(q || ''))); }
  });
}
boot();
