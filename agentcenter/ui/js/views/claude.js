// Vista Claude: a conversation with the user's Claude Code CLI. Claude only reads; every change it
// proposes lands in "Da applicare", and nothing is written until the user reviews and applies.
import { esc, md, api, $, $$, diffLines, diffHtml, KINDS, ago, fuzzyScore } from '../lib.js';
import { store, toast, render as rerender, go, loadAll } from '../main.js';
import { showOverlay, closeOverlay } from '../palette.js';

const KEY = 'agentcenter.chats';
const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch { return []; } };
let chats = load();
let curId = chats[0]?.id || null;
let draft = ''; let attached = []; let job = null; // job: { id, steps[] }
const save = () => { chats = chats.slice(0, 30); try { localStorage.setItem(KEY, JSON.stringify(chats)); } catch { toast('Conversazioni troppo grandi per essere salvate: cancellane qualcuna', 'err'); } };
const cur = () => chats.find((c) => c.id === curId) || null;
const uid = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

const OPS = {
  create: { label: 'nuovo', icon: '+', ink: 'var(--k-mcp)' },
  modify: { label: 'modifica', icon: '✎', ink: 'var(--k-rule)' },
  delete: { label: 'elimina', icon: '✕', ink: 'var(--s-broken)' },
  cli: { label: 'comando', icon: '›_', ink: 'var(--k-command)' },
};
const CHIPS = [
  ['+ Skill', 'var(--k-skill)', 'Crea una skill che '],
  ['+ Subagente', 'var(--k-agent)', 'Crea un subagente che '],
  ['+ Comando', 'var(--k-command)', 'Crea un comando slash che '],
  ['✎ Modifica', 'var(--k-rule)', 'Modifica '],
  ['✕ Rimuovi', 'var(--s-broken)', 'Togli '],
  ['Pulisci i mai usati', 'var(--s-info)', 'Togli gli elementi che non uso da 30 giorni, tranne '],
];
const label = (c) => (c.op === 'cli' ? `claude ${(c.args || []).join(' ')}` : c.display || c.path || '(senza percorso)');
const pendingOf = (chat) => (chat?.pending || []);

// ------------------------------------------------------------ render
function changeDetail(c) {
  if (c.error) return `<p class="small" style="color:var(--s-broken);margin:0">Rifiutato: ${esc(c.error)}</p>`;
  const why = c.reason ? `<p class="small muted" style="margin:0 0 6px">${esc(c.reason)}</p>` : '';
  if (c.op === 'cli') return `${why}<div class="cli">${c.cwd ? `cd ${esc(c.cwd)}<br>` : ''}claude ${esc((c.args || []).join(' '))}</div>`;
  if (c.op === 'delete') return `${why}<p class="small muted" style="margin:0">${c.dir ? `Cartella con ${c.files.length} file: ${esc(c.files.slice(0, 8).join(', '))}${c.files.length > 8 ? '…' : ''}` : 'File'} · copia nel backup prima di eliminarlo</p>`;
  const d = diffHtml(diffLines(c.op === 'modify' ? c.current : '', c.content));
  return `${why}${c.warnings?.length ? `<p class="small" style="color:var(--s-bloat);margin:0 0 6px">${c.warnings.map(esc).join(' · ')}</p>` : ''}<div class="diff">${d.html}</div>`;
}
function changeRow(c, { checkbox = true } = {}) {
  const o = OPS[c.op] || OPS.cli;
  const stat = c.op === 'modify' || c.op === 'create' ? (() => { const d = diffHtml(diffLines(c.op === 'modify' ? c.current : '', c.content)); return `+${d.added} −${d.removed}`; })() : c.op === 'delete' && c.dir ? `${c.files.length} file` : '';
  return `<div class="chg ${c.error ? 'bad' : ''}" data-cid="${c.cid}">
    <button class="chg-h" data-tog><span class="car">▸</span><span class="tag ink" style="--ink-c:${c.error ? 'var(--s-broken)' : o.ink}">${o.icon} ${c.error ? 'rifiutato' : o.label}</span><span class="p" title="${esc(label(c))}">${esc(label(c))}</span><span class="small muted">${stat}</span>
    ${checkbox && !c.error ? `<input type="checkbox" data-pick="${c.cid}" ${c.on !== false ? 'checked' : ''} aria-label="Includi">` : '<span></span>'}</button>
    <div class="det">${changeDetail(c)}</div></div>`;
}
function messageHtml(m, chat) {
  if (m.role === 'user') return `<div class="msg-u">${esc(m.text)}${m.attached?.length ? `<div class="small" style="opacity:.75;margin-top:4px">${m.attached.map((a) => `@${esc(a)}`).join(' ')}</div>` : ''}</div>`;
  if (m.role === 'result') {
    const r = m.result;
    const okCount = r.results.filter((x) => x.ok).length;
    const list = r.results.map((x) => `<li class="${x.ok ? '' : 'ko'}">${x.ok ? '✓' : '✕'} ${esc(x.path ? x.path.replace(/^.*?\/\.claude\//, '~/.claude/') : `claude ${(x.args || []).join(' ')}`)}${x.error ? ` · ${esc(x.error)}` : ''}</li>`).join('');
    const undo = m.undone ? `<p class="small muted" style="margin:6px 0 0">${m.undone}</p>` : `<div class="row" style="margin-top:8px"><button class="btn sm" data-undo="${esc(r.id)}">Annulla tutto</button><button class="btn sm ghost" data-reveal="${esc(r.backupDir)}">Copia il percorso del backup</button></div>`;
    return `<div class="${r.error ? 'err-box' : 'done-box'}"><b>${r.error ? `Mi sono fermato: ${okCount} di ${r.total} fatte.` : `Fatto: ${okCount} ${okCount === 1 ? 'modifica applicata' : 'modifiche applicate'}.`}</b>
      ${m.score ? `<span class="small"> Salute ${m.score[0]} → ${m.score[1]}.</span>` : ''}<ul class="res">${list}</ul>
      ${r.error ? '<p class="small" style="margin:4px 0 0">Le voci non fatte restano in Da applicare.</p>' : ''}${undo}</div>`;
  }
  // assistant
  const plan = (m.plan || []).map((c) => chat.pending.find((p) => p.cid === c.cid) || { ...c, gone: true });
  return `<div class="msg-a"><div class="who"><span class="spark">✳</span>Claude${m.turns ? ` <span class="faint" style="text-transform:none;letter-spacing:0;font-weight:500">· ${m.turns} passaggi${m.cost ? `, ${m.cost.toFixed(2)} $` : ''}</span>` : ''}</div>
    ${m.error ? errorHtml(m, chat) : `<div class="prose">${md(m.text)}</div>`}
    ${m.planError ? `<div class="err-box small">${esc(m.planError)}</div>` : ''}
    ${plan.length ? `<div class="plan"><header><span>Piano di modifiche</span><span class="tag">${plan.length} voci</span><span class="spacer"></span><span class="small muted">${plan.every((c) => c.gone) ? 'applicato o scartato' : 'aggiunto a Da applicare'}</span></header>
      ${plan.map((c) => (c.gone ? `<div class="chg done"><div class="chg-h"><span></span><span class="tag">${OPS[c.op]?.icon || ''} fatto o tolto</span><span class="p">${esc(label(c))}</span></div></div>` : changeRow(c))).join('')}</div>` : ''}</div>`;
}
function errorHtml(m, chat) {
  const last = chat.messages[chat.messages.length - 1] === m;
  const retry = last && !job ? '<div class="row" style="margin-top:8px"><button class="btn sm primary" id="retry">Riprova</button></div>' : '';
  if (/aws sso login|Token is expired|Could not load AWS credentials/i.test(m.error)) {
    return `<div class="err-box"><b>Le credenziali AWS (Bedrock) sono scadute.</b><br><span class="small">Rinnovale in PowerShell, poi premi Riprova:</span>
      <div class="cli" style="margin-top:6px">${esc(store.sys?.awsRefresh || 'aws sso login')}</div>${retry}</div>`;
  }
  return `<div class="err-box">${esc(m.error)}${retry}</div>`;
}
function emptyHtml(s) {
  const h = s.health; const f = h.findings;
  const sug = [];
  const dup = f.filter((x) => x.sev === 'duplicato'); const broken = f.filter((x) => x.sev === 'rotto'); const risk = f.filter((x) => x.sev === 'rischio'); const never = f.filter((x) => x.rule === 'never-used');
  if (broken.length) sug.push(['var(--s-broken)', `<b>${broken.length} ${broken.length === 1 ? 'cosa rotta' : 'cose rotte'}</b> · ${esc(broken[0].message)}`, `Sistema le cose rotte che trovi nei controlli: ${broken.map((x) => x.message).join('; ')}`]);
  if (dup.length) sug.push(['var(--s-dup)', `<b>${dup.length} ${dup.length === 1 ? 'doppione' : 'doppioni'}</b> · ${esc(dup.map((x) => x.itemName).join(', '))}`, `Sistema questi doppioni, tenendo la versione migliore: ${dup.map((x) => x.message).join('; ')}`]);
  if (risk.length) sug.push(['var(--s-risk)', `<b>${risk.length} ${risk.length === 1 ? 'rischio' : 'rischi'}</b> · ${esc(risk[0].message)}`, `Riduci questi rischi: ${risk.map((x) => x.message).join('; ')}`]);
  if (never.length) sug.push(['var(--s-info)', `<b>${never.length} mai usati</b> in 30 giorni`, 'Quali elementi non uso da 30 giorni? Dimmeli prima di proporre di toglierli.']);
  return `<div class="hello"><div class="who"><span class="spark">✳</span>Claude · la tua CLI, con i permessi di sola lettura</div>
    <h2 class="riso h-display">Cosa sistemo?</h2>
    <p class="lede">Posso creare, modificare o togliere skill, subagenti, comandi, hook, MCP e regole. Leggo i file da solo; ti propongo le modifiche e le scrivo solo quando le applichi tu, con backup.</p>
    ${sug.length ? `<div class="sugg">${sug.map(([ink, t, q]) => `<button style="--ink-c:${ink}" data-fill="${esc(q)}"><i></i><span>${t}</span></button>`).join('')}</div>` : ''}</div>`;
}
function workingHtml() {
  const st = job?.steps || [];
  return `<div class="msg-a" id="working"><div class="who"><span class="spark">✳</span>Claude</div><div class="thinking">
    ${st.map((x) => `<span class="step">${esc(x)}</span>`).join('')}<span class="step now"><span class="busy"></span>${st.length ? 'Continuo…' : 'Leggo l\'inventario…'}</span></div>
    <button class="btn sm ghost" id="stop" style="margin-top:6px">Ferma</button></div>`;
}
function pendingHtml(chat) {
  const p = pendingOf(chat).filter((c) => !c.error);
  const on = p.filter((c) => c.on !== false);
  return `<div class="row"><h3 class="h-section">Da applicare</h3><span class="spacer"></span><span class="tag">${on.length}${on.length !== p.length ? ` di ${p.length}` : ''}</span></div>
    ${p.length ? `<div class="pend-list">${p.map((c) => `<label class="pend"><input type="checkbox" data-pick="${c.cid}" ${c.on !== false ? 'checked' : ''}><span class="tag ink" style="--ink-c:${OPS[c.op].ink}">${OPS[c.op].icon}</span><span class="mono" title="${esc(label(c))}">${esc(label(c).replace(/^.*\/\.claude\//, ''))}</span><button class="x" data-drop="${c.cid}" title="Togli dalla lista">×</button></label>`).join('')}</div>
      <p class="small muted" style="margin:0">Si accumulano dai vari messaggi. Se Claude ripropone lo stesso file, vale l'ultima versione.</p>
      <button class="btn primary" id="apply" ${on.length ? '' : 'disabled'}>Rivedi e applica ${on.length === 1 ? '1 modifica' : `${on.length} modifiche`}</button>`
      : '<p class="small muted" style="margin:0">Qui compaiono le modifiche proposte. Niente è scritto finché non le applichi.</p>'}`;
}
function composerHtml(s) {
  const env = s.env.env;
  return `${`<div class="chips-bar">${CHIPS.map(([l, c, f]) => `<button class="chip" style="--ink-c:${c}" data-fill="${esc(f)}"><i></i>${l}</button>`).join('')}</div>`}
    <div class="composer"><div class="box"><textarea id="ask" rows="2" placeholder="Chiedi qualcosa, es. togli agent-room, crea un comando per le release, accorcia il mio CLAUDE.md" ${job ? 'disabled' : ''}>${esc(draft)}</textarea>
      <div class="bar"><span class="ctx" title="Claude lavora in questo ambiente">${esc(env.label)}</span>
        ${attached.map((id) => { const it = s.byId.get(id); return it ? `<span class="ctx"><i class="swatch" style="--ink-c:${KINDS[it.kind]?.ink}"></i>${esc(it.name)}<button data-unattach="${id}" title="Togli">×</button></span>` : ''; }).join('')}
        <button class="ctx add" id="attach">@ allega elemento</button><span class="spacer"></span><span class="small faint">Invio per mandare, Maiusc+Invio per andare a capo</span>
        <button class="btn sm primary" id="send" ${job ? 'disabled' : ''}>Invia</button></div></div></div>`;
}
function historyHtml() {
  return `<div class="hr" style="margin:4px 0"></div><div class="row"><h3 class="h-section" style="font-size:15px">Conversazioni</h3><span class="spacer"></span><button class="btn sm ghost" id="new-chat">Nuova</button></div>
    <div class="chat-list">${chats.length ? chats.map((c) => `<div class="chat-item ${c.id === curId ? 'on' : ''}"><button data-chat="${c.id}"><span>${esc(c.title)}</span><span class="faint small">${ago(c.at)}</span></button><button class="x" data-del-chat="${c.id}" title="Cancella">×</button></div>`).join('') : '<span class="small faint">Nessuna ancora.</span>'}</div>`;
}

export function render(s) {
  const p = s.params;
  if (p.get('q') != null || p.get('attach')) {
    if (p.get('new')) curId = null;
    if (p.get('q') != null) draft = p.get('q');
    if (p.get('attach') && !attached.includes(p.get('attach'))) attached.push(p.get('attach'));
    history.replaceState(null, '', '#/claude');
    s.params = new URLSearchParams();
  }
  const chat = cur();
  const msgs = chat?.messages || [];
  return `<div class="claude-view">
    <div class="claude-main">
      <div class="claude-log" id="log">${msgs.length || job ? msgs.map((m) => messageHtml(m, chat)).join('') + (job ? workingHtml() : '') : emptyHtml(s)}</div>
      ${composerHtml(s)}
    </div>
    <aside class="claude-side">${pendingHtml(chat)}${historyHtml()}</aside>
  </div>`;
}

// ------------------------------------------------------------ actions
function ensureChat(firstText) {
  let c = cur();
  if (!c) { c = { id: uid('c'), title: firstText.slice(0, 60), at: Date.now(), sid: null, messages: [], pending: [] }; chats.unshift(c); curId = c.id; }
  return c;
}
function addPlan(chat, plan) {
  const out = [];
  for (const raw of plan) {
    const c = { ...raw, cid: uid('x'), on: !raw.error };
    // a newer proposal for the same file or command replaces the older one
    const same = (x) => (c.op === 'cli' ? x.op === 'cli' && label(x) === label(c) : x.path && x.path.toLowerCase() === c.path?.toLowerCase());
    chat.pending = chat.pending.filter((x) => !same(x));
    chat.pending.push(c); out.push(c);
  }
  return out;
}

async function send(text) {
  text = text.trim(); if (!text || job) return;
  const chat = ensureChat(text);
  const env = store.envId;
  const att = attached.slice();
  chat.messages.push({ role: 'user', text, attached: att.map((id) => store.byId.get(id)?.name).filter(Boolean) });
  chat.at = Date.now(); draft = ''; attached = [];
  job = { id: uid('j'), steps: [] };
  save(); rerender();
  try {
    const history = chat.messages.filter((m) => m.role !== 'result').map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', text: m.text || m.error || '' }));
    const r = await api('/api/chat', { message: text, sid: chat.sid, envId: env, attached: att, jobId: job.id, history: history.slice(0, -1) });
    if (!r.ok) chat.messages.push({ role: 'assistant', error: r.reason === 'stopped' ? 'Fermato. Puoi riformulare la richiesta.' : `Claude non ha risposto: ${r.message}` });
    else {
      chat.sid = r.sid || chat.sid;
      const plan = r.plan ? addPlan(chat, r.plan) : [];
      chat.messages.push({ role: 'assistant', text: r.text, plan, planError: r.planError, turns: r.turns, cost: r.cost });
    }
  } catch (e) { chat.messages.push({ role: 'assistant', error: e.message }); }
  job = null; save(); rerender();
}

const strip = (c) => ({ op: c.op, path: c.path, content: c.content, args: c.args, cwd: c.cwd, reason: c.reason, baseHash: c.baseHash });
function review() {
  const chat = cur(); if (!chat) return;
  const on = chat.pending.filter((c) => c.on !== false && !c.error);
  if (!on.length) return;
  showOverlay(`<div class="dialog wide"><header><h2 class="h-section">Rivedi prima di applicare</h2><span class="muted small">${on.length} ${on.length === 1 ? 'modifica' : 'modifiche'}, nell'ordine</span></header>
    <div class="content stack" style="gap:10px;max-height:68vh;overflow:auto"><div class="plan review">${on.map((c) => changeRow(c, { checkbox: false }).replace('class="chg ', 'class="chg open ')).join('')}</div>
      <p class="small muted" style="margin:0">Prima di ogni modifica salvo una copia in ${esc('%LOCALAPPDATA%\\AgentCenter\\backups')}. Se un file è cambiato dopo la proposta mi fermo. "Annulla tutto" rimette ogni cosa com'era.</p></div>
    <footer><button class="btn ghost" data-close>Annulla</button><button class="btn primary" id="do-apply">Applica ${on.length === 1 ? '1 modifica' : `${on.length} modifiche`}</button></footer></div>`);
  $$('#overlay [data-tog]').forEach((b) => { b.onclick = () => b.parentElement.classList.toggle('open'); });
  $('#do-apply').onclick = async () => {
    const b = $('#do-apply'); b.disabled = true; b.innerHTML = '<span class="busy"></span> Applico';
    const before = store.health.score;
    try {
      const r = await api('/api/plan/apply', { changes: on.map(strip) });
      closeOverlay(true);
      const doneIdx = r.results.filter((x) => x.ok).length;
      const doneIds = new Set(on.slice(0, doneIdx).map((c) => c.cid));
      chat.pending = chat.pending.filter((c) => !doneIds.has(c.cid));
      await loadAll().catch(() => {});
      chat.messages.push({ role: 'result', result: r, score: [before, store.health.score] });
      chat.at = Date.now(); save(); rerender();
      toast(r.error ? 'Applicato in parte: guarda il dettaglio' : 'Modifiche applicate', r.error ? 'err' : '');
    } catch (e) { b.disabled = false; b.textContent = 'Riprova'; toast(e.message, 'err'); }
  };
}

async function undo(id, btn) {
  if (!confirm('Rimetto tutto com\'era prima di questo piano?')) return;
  btn.disabled = true;
  const chat = cur();
  try {
    const r = await api('/api/plan/undo', { id });
    const m = chat.messages.find((x) => x.role === 'result' && x.result.id === id);
    if (m) m.undone = r.ok ? 'Annullato: tutto è tornato com\'era.' : `Annullato in parte: ${r.results.filter((x) => !x.ok).map((x) => `${x.label} (${x.error})`).join('; ')}`;
    await loadAll().catch(() => {});
    save(); rerender();
  } catch (e) { btn.disabled = false; toast(e.message, 'err'); }
}

function attachPicker(root) {
  const btn = $('#attach', root);
  const pop = document.createElement('div');
  pop.className = 'attach-pop';
  pop.innerHTML = '<input class="field" placeholder="Cerca un elemento" autocomplete="off"><ul></ul>';
  btn.parentElement.append(pop);
  const q = $('input', pop); const ul = $('ul', pop);
  const draw = () => {
    const s = q.value.trim();
    const list = store.inv.items.map((i) => ({ i, sc: s ? Math.max(fuzzyScore(s, i.name) * 2, fuzzyScore(s, i.source.label)) : 1 })).filter((x) => x.sc > 0).sort((a, b) => b.sc - a.sc).slice(0, 12);
    ul.innerHTML = list.map(({ i }) => `<li data-id="${i.id}"><i class="swatch" style="--ink-c:${KINDS[i.kind]?.ink}"></i>${esc(i.name)} <span class="faint small">${esc(i.source.label)}</span></li>`).join('') || '<li class="faint">Nessun elemento</li>';
  };
  q.addEventListener('input', draw);
  q.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); pop.remove(); } if (e.key === 'Enter') { e.preventDefault(); $('li[data-id]', ul)?.click(); } });
  ul.addEventListener('click', (e) => { const li = e.target.closest('li[data-id]'); if (!li) return; if (!attached.includes(li.dataset.id)) attached.push(li.dataset.id); draft = $('#ask')?.value || draft; pop.remove(); rerender(); });
  setTimeout(() => document.addEventListener('click', function off(e) { if (!pop.contains(e.target)) { pop.remove(); document.removeEventListener('click', off); } }), 0);
  draw(); q.focus();
}

export function mount(root) {
  const log = $('#log', root); log.scrollTop = log.scrollHeight;
  const ta = $('#ask', root);
  if (ta) {
    const fit = () => { ta.style.height = 'auto'; ta.style.height = Math.min(220, ta.scrollHeight) + 'px'; };
    ta.addEventListener('input', () => { draft = ta.value; fit(); });
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(ta.value); } });
    fit();
    if (!job) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
  }
  $('#send', root)?.addEventListener('click', () => send(ta.value));
  $('#retry', root)?.addEventListener('click', () => {
    const c = cur(); if (!c) return;
    c.messages.pop(); // the error
    const u = c.messages.pop(); // the question, sent again
    if (u?.role === 'user') send(u.text);
  });
  $('#stop', root)?.addEventListener('click', () => { if (job) api('/api/chat/stop', { jobId: job.id }).catch(() => {}); });
  $('#attach', root)?.addEventListener('click', (e) => { e.stopPropagation(); attachPicker(root); });
  $('#apply', root)?.addEventListener('click', review);
  $('#new-chat', root)?.addEventListener('click', () => { curId = null; attached = []; rerender(); });
  // #view survives re-renders: assign (not add) the delegated handlers, or they pile up
  root.onclick = (e) => {
    const t = e.target;
    const fill = t.closest('[data-fill]'); if (fill) { draft = fill.dataset.fill; rerender(); return; }
    const tog = t.closest('[data-tog]'); if (tog && !t.matches('input')) { tog.parentElement.classList.toggle('open'); return; }
    const un = t.closest('[data-unattach]'); if (un) { attached = attached.filter((x) => x !== un.dataset.unattach); draft = $('#ask')?.value || draft; rerender(); return; }
    const ch = t.closest('[data-chat]'); if (ch) { curId = ch.dataset.chat; rerender(); return; }
    const del = t.closest('[data-del-chat]'); if (del) { if (confirm('Cancello questa conversazione? Le modifiche già applicate restano.')) { chats = chats.filter((c) => c.id !== del.dataset.delChat); if (curId === del.dataset.delChat) curId = chats[0]?.id || null; save(); rerender(); } return; }
    const drop = t.closest('[data-drop]'); if (drop) { e.preventDefault(); const c = cur(); c.pending = c.pending.filter((x) => x.cid !== drop.dataset.drop); save(); rerender(); return; }
    const u = t.closest('[data-undo]'); if (u) { undo(u.dataset.undo, u); return; }
    const rv = t.closest('[data-reveal]'); if (rv) { navigator.clipboard?.writeText(rv.dataset.reveal).then(() => toast('Percorso copiato'), () => toast(rv.dataset.reveal)); return; }
  };
  root.onchange = (e) => {
    const pick = e.target.closest('[data-pick]'); if (!pick) return;
    const c = cur()?.pending.find((x) => x.cid === pick.dataset.pick); if (!c) return;
    c.on = pick.checked; save(); rerender();
  };
}

// live progress from the server (SSE), without re-rendering the whole view
addEventListener('agentcenter:chat-step', (e) => {
  if (!job || e.detail.jobId !== job.id) return;
  job.steps.push(e.detail.text);
  const w = document.getElementById('working');
  if (w && store.view === 'claude') { const n = $('.step.now', w); const s = document.createElement('span'); s.className = 'step'; s.textContent = e.detail.text; n.before(s); n.lastChild.textContent = 'Continuo…'; const log = $('#log'); log.scrollTop = log.scrollHeight; }
});

export function onKey(e) {
  if (e.key === 'Enter' || e.key === 'i') { const ta = $('#ask'); if (ta) { e.preventDefault(); ta.focus(); } }
}
export const askClaude = (q, attach) => go('claude', { q, ...(attach ? { attach } : {}) });
