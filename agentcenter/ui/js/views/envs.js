import { esc, num, KINDS, api, $, $$ } from '../lib.js';
import { store, setEnv, toast, render as rerender } from '../main.js';
import { budgetBar } from './charts.js';

let cmpId = ''; let cmpEnv = null; let showOff = false; let busyPlugin = null;

function itemsOf(env) {
  const by = {};
  for (const a of env.active) { const it = store.byId.get(a.id); if (!it) continue; (by[it.kind] ||= []).push({ it, a }); }
  return by;
}
const keyOf = (it) => `${it.kind}:${it.plugin ? it.plugin.split('@')[0] + ':' : ''}${it.name}`;

function compare(a, b) {
  const A = new Map(a.active.filter((x) => !x.shadowedBy).map((x) => store.byId.get(x.id)).filter(Boolean).map((i) => [keyOf(i), i]));
  const B = new Map(b.active.filter((x) => !x.shadowedBy).map((x) => store.byId.get(x.id)).filter(Boolean).map((i) => [keyOf(i), i]));
  const only = (X, Y) => [...X.entries()].filter(([k]) => !Y.has(k)).map(([, i]) => i);
  const both = [...A.keys()].filter((k) => B.has(k));
  const li = (i) => `<li data-open="${i.id}" style="cursor:pointer"><i class="swatch" style="--ink-c:${KINDS[i.kind]?.ink}"></i>${esc(i.name)}</li>`;
  return `<div class="cmp">
    <div><h4>Solo in ${esc(a.env.label)} (${only(A, B).length})</h4><ul>${only(A, B).map(li).join('') || '<li class="faint">niente</li>'}</ul></div>
    <div><h4>Solo in ${esc(b.env.label)} (${only(B, A).length})</h4><ul>${only(B, A).map(li).join('') || '<li class="faint">niente</li>'}</ul></div>
    <div><h4>In entrambi</h4><p class="muted small" style="margin:0">${both.length} elementi. Avvio: ${num(a.total)} contro ${num(b.total)} token.</p></div>
  </div>`;
}

export function render(s) {
  const env = s.env;
  const by = itemsOf(env);
  const order = ['rule', 'memory', 'skill', 'agent', 'command', 'mcp', 'hook', 'config'];
  const plugins = s.inv.plugins.filter((p) => !p.projectPath || (env.env.path && p.projectPath.toLowerCase() === env.env.path.toLowerCase()));
  const offItems = env.off.map((o) => ({ it: store.byId.get(o.id), o })).filter((x) => x.it);

  return `
  <h1 class="riso h-display">Ambienti</h1>
  <p class="lede">Cosa vede davvero l'agente in ogni progetto: livello utente, plugin abilitati, file del repo. Precedenza: gestito, poi locale, poi progetto, poi utente.</p>
  <div class="env-grid" style="margin-top:22px">
    <aside>
      <div class="env-list">
        ${s.inv.envs.map((e) => `<button class="env-item" data-env="${esc(e.id)}" aria-current="${e.id === s.envId}"><b>${esc(e.label)}</b><span>${esc(e.display || 'solo ~/.claude')}${e.registered ? '' : ', visto nei transcript'}</span></button>`).join('')}
      </div>
      <div class="hr"></div>
      <label class="lbl" for="add-repo">Aggiungi un repo</label>
      <div class="row"><input class="field" id="add-repo" placeholder="C:\\src\\mio-repo" style="flex:1"><button class="btn sm" id="add-repo-btn">Aggiungi</button></div>
      <p class="small faint">I progetti aperti con Claude Code compaiono da soli. Quelli aggiunti qui vengono anche osservati per le modifiche.</p>
    </aside>

    <div class="stack">
      <section class="panel">
        <div class="panel-head"><h2 class="h-section">${esc(env.env.label)}</h2><span class="muted small">${esc(env.env.display || '')}</span><span class="spacer"></span>
          ${env.env.path && env.env.registered ? `<button class="btn sm ghost" id="unreg">Smetti di osservare</button>` : ''}</div>
        <h3 class="small muted" style="margin:0 0 8px;font-weight:600">Contesto all'avvio, ${num(env.total)} token${env.mcpCount ? ` più ${env.mcpCount} server MCP` : ''}</h3>
        ${budgetBar(env.budget)}
        ${order.filter((k) => by[k]).map((k) => `<div class="eff-group"><h4><i class="swatch" style="--ink-c:${KINDS[k].ink}"></i>${KINDS[k].plural} <span class="faint">${by[k].length}</span></h4>
          ${by[k].sort((x, y) => x.it.name.localeCompare(y.it.name)).map(({ it, a }) => `<div class="eff-row ${a.shadowedBy ? 'shadowed' : ''}" data-open="${it.id}">
            <span class="nm">${esc(it.name)}${a.shadowedBy ? ` <span class="tag">sostituito da ${esc(store.byId.get(a.shadowedBy)?.source.label || '')}</span>` : ''}</span>
            <span class="why">${esc(a.reason)}, ${esc(it.source.label)}</span>
            <span class="small muted">${it.startupTokens == null ? 'n/d' : num(it.startupTokens)}</span></div>`).join('')}</div>`).join('')}
        ${offItems.length ? `<div class="hr"></div><button class="btn ghost sm" id="toggle-off">${showOff ? 'Nascondi' : 'Mostra'} ${offItems.length} elementi spenti qui</button>
          ${showOff ? offItems.map(({ it, o }) => `<div class="eff-row shadowed" data-open="${it.id}"><span class="nm">${esc(it.name)}</span><span class="why">${esc(o.reason)}</span><span class="small">${KINDS[it.kind]?.label}</span></div>`).join('') : ''}` : ''}
      </section>

      <section class="panel">
        <div class="panel-head"><h2 class="h-section">Plugin</h2><span class="faint small">abilita e disabilita con la CLI ufficiale</span></div>
        ${plugins.length ? plugins.map((p) => { const on = env.enabledPlugins[p.key] === true; const why = env.enabledWhy[p.key]; return `<div class="eff-row" style="cursor:default">
          <span class="nm">${esc(p.name)} <span class="faint small">${esc(p.marketplace || '')} ${esc(p.version || '')}</span>${p.present ? '' : ' <span class="tag ink" style="--ink-c:var(--s-broken)">cartella mancante</span>'}</span>
          <span class="why">${on ? `attivo (${esc(why)})` : why ? `spento (${esc(why)})` : 'non abilitato'}, ${p.items} elementi, ${num(p.startupTokens)} tok</span>
          <button class="btn sm" data-plugin="${esc(p.key)}" data-action="${on ? 'disable' : 'enable'}" ${busyPlugin === p.key ? 'disabled' : ''}>${busyPlugin === p.key ? '<span class="busy"></span>' : on ? 'Disabilita' : 'Abilita'}</button></div>`; }).join('') : '<div class="empty">Nessun plugin installato.</div>'}
        ${s.inv.marketplaces.length ? `<div class="hr"></div><h3 class="small muted" style="margin:0 0 6px;font-weight:600">Marketplace</h3>${s.inv.marketplaces.map((m) => `<div class="eff-row" style="cursor:default"><span class="nm">${esc(m.name)} <span class="tag">${esc(m.trust)}</span></span><span class="why">${esc(m.sourceType)}${m.pinned ? ', versione fissata' : ''}, ${m.available.length} plugin disponibili</span><span class="small faint">${esc(m.owner || '')}</span></div>`).join('')}` : ''}
      </section>

      <section class="panel">
        <div class="panel-head"><h2 class="h-section">Confronta</h2><span class="spacer"></span>
          <select class="field" id="cmp" style="width:auto"><option value="">Scegli un altro ambiente</option>${s.inv.envs.filter((e) => e.id !== s.envId).map((e) => `<option value="${esc(e.id)}" ${cmpId === e.id ? 'selected' : ''}>${esc(e.label)}</option>`).join('')}</select></div>
        ${cmpEnv && cmpId ? compare(env, cmpEnv) : '<p class="muted small" style="margin:0">Scegli un ambiente per vedere cosa cambia tra i due.</p>'}
      </section>
    </div>
  </div>`;
}

export function mount(root, s) {
  $$('[data-env]', root).forEach((b) => b.addEventListener('click', async () => { await setEnv(b.dataset.env); if (cmpId === b.dataset.env) { cmpId = ''; cmpEnv = null; } if (cmpId) { cmpEnv = await api(`/api/env?id=${encodeURIComponent(cmpId)}`); rerender(); } }));
  $('#toggle-off', root)?.addEventListener('click', () => { showOff = !showOff; rerender(); });
  $('#cmp', root).addEventListener('change', async (e) => { cmpId = e.target.value; cmpEnv = cmpId ? await api(`/api/env?id=${encodeURIComponent(cmpId)}`) : null; rerender(); });
  const add = async () => {
    const v = $('#add-repo', root).value.trim(); if (!v) return;
    try { await api('/api/config/repos', { add: v }); toast('Repo aggiunto'); } catch (e) { toast(e.message, 'err'); }
  };
  $('#add-repo-btn', root).addEventListener('click', add);
  $('#add-repo', root).addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
  $('#unreg', root)?.addEventListener('click', async () => { await api('/api/config/repos', { remove: s.env.env.path }); toast('Non lo osservo più'); });
  $$('[data-plugin]', root).forEach((b) => b.addEventListener('click', async () => {
    busyPlugin = b.dataset.plugin; rerender();
    try {
      const r = await api('/api/plugin', { action: b.dataset.action, key: b.dataset.plugin });
      toast(r.code === 0 ? `${b.dataset.action === 'enable' ? 'Abilitato' : 'Disabilitato'} ${b.dataset.plugin}` : `La CLI ha risposto: ${r.output || r.code}`, r.code === 0 ? '' : 'err');
    } catch (e) { toast(e.message, 'err'); }
    busyPlugin = null; rerender();
  }));
}
