// Flows live on disk in <base>/flows/<name>.json (read back by the server); what you edit here is
// a draft in localStorage until you write it. Writing and deleting go through a change plan:
// one diff review, one backup, one undo for every file of the flow.
//
// The editor is a vertical diagram: steps go down, a decision opens its branches below it, one at
// a time (full width) or side by side to compare them. Each branch ends by going on after the
// decision, ending the flow, or jumping back to a step (a loop).
import { esc, api, $, $$, diffLines, diffHtml } from '../lib.js';
import { store, toast, render as rerender, loadAll, go } from '../main.js';
import { showOverlay, closeOverlay } from '../palette.js';
import { compile, slug, flowPath, baseOfFlowPath, flowFileContent, numbering, allNodes } from '../flowcompile.js';

const TYPES = {
  trigger: { label: 'Avvio', ink: 'var(--k-command)', hint: 'Il comando slash che fa partire il flusso' },
  step: { label: 'Istruzione', ink: 'var(--k-config)', hint: 'Un passo libero: scrivi cosa deve fare Claude' },
  decision: { label: 'Decisione', ink: 'var(--k-mcp)', hint: 'Un bivio: Claude sceglie la strada, ogni strada ha i suoi passi' },
  plan: { label: 'Piano', ink: 'var(--k-rule)', hint: 'Fa un piano e aspetta la tua approvazione prima di toccare il codice' },
  skill: { label: 'Skill', ink: 'var(--k-skill)', hint: 'Usa una skill già installata' },
  agent: { label: 'Subagente', ink: 'var(--k-agent)', hint: 'Delega a un subagente con contesto minimo, modello e tool scelti' },
  shell: { label: 'Comando shell', ink: 'var(--k-hook)', hint: 'Esegue un comando e si ferma se fallisce' },
  gate: { label: 'Blocco', ink: 'var(--s-broken)', hint: 'Blocca git commit senza review (hook) o chiede conferma' },
};
// who acts in a step: shown on every card
const LANES = { you: ['Tu', 'var(--k-memory)'], main: ['Claude', 'var(--k-skill)'], sub: ['Subagente', 'var(--k-agent)'], git: ['Hook', 'var(--s-broken)'] };
const laneOf = (n) => (n.type === 'plan' || (n.type === 'gate' && n.gate !== 'commit') ? 'you' : n.type === 'agent' ? 'sub' : n.type === 'gate' ? 'git' : 'main');

const uid = () => 'n' + Math.random().toString(36).slice(2, 8);
const TEMPLATE = () => ({
  name: 'dev-flow', description: 'Dal ticket al commit revisionato',
  nodes: [
    { id: uid(), type: 'trigger', name: 'dev-flow', args: '[id ticket] [cosa fare]', note: '' },
    { id: uid(), type: 'decision', name: "C'è l'id di un ticket?", note: 'Guarda se $ARGUMENTS contiene un numero.', branches: [
      { label: 'sì', nodes: [{ id: uid(), type: 'step', name: 'Leggi il ticket', note: 'Leggi titolo, descrizione e criteri di accettazione.' }], then: 'continue' },
      { label: 'no', nodes: [{ id: uid(), type: 'step', name: 'Chiedi cosa fare', note: 'Lavora sulla richiesta scritta; se manca, chiedila.' }], then: 'continue' }] },
    { id: uid(), type: 'step', name: 'Branch', note: 'Crea un branch da master aggiornato. Proponi il nome e aspetta conferma.' },
    { id: uid(), type: 'plan', name: 'Piano', note: 'File da toccare, codice da riusare, test, criteri di accettazione.' },
    { id: 'impl', type: 'step', name: 'Implementazione', note: 'Implementa il piano approvato, riusando il codice esistente.' },
    { id: uid(), type: 'step', name: 'Test', note: 'Lancia i test dei moduli toccati.' },
    { id: uid(), type: 'agent', name: 'code-reviewer', existing: false, model: 'opus', tools: 'Read, Grep, Glob, Bash(git diff:*)', description: 'Rivede il diff staged con contesto minimo prima del commit', note: 'Passagli obiettivo, criteri di accettazione ed elenco dei file.' },
    { id: uid(), type: 'decision', name: 'Esito della review', note: 'Il subagente risponde APPROVATO oppure con un elenco di problemi.', branches: [
      { label: 'APPROVATO', nodes: [{ id: uid(), type: 'gate', name: 'Niente commit senza review', gate: 'commit', note: '' }], then: 'end' },
      { label: 'ci sono problemi', nodes: [], then: 'goto', to: 'impl' }] },
  ],
});

// ------------------------------------------------------------ state: disk flows + drafts
// A draft with `src` holds unsaved edits to the flow file at that path; one without is a new flow.
const KEY = 'agentcenter.flows';
const loadDrafts = () => { try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch { return []; } };
let drafts = loadDrafts();
let cur = null; let selNode = null; let preview = null; let lastPlan = null;
let fileTab = 'command'; const brSel = {}; const sideBy = new Set(); let insAt = null;
const save = () => localStorage.setItem(KEY, JSON.stringify(drafts));
const clone = (x) => JSON.parse(JSON.stringify(x));
const body = (f) => flowFileContent({ name: f.name, description: f.description, nodes: f.nodes });
const lowp = (p) => String(p).replace(/\\/g, '/').toLowerCase();

/** Everything the picker shows: { key, disk, draft, f } where f is what the editor works on. */
function entries() {
  const disk = (store.inv.flows || []).filter((fl) => !fl.errors?.length);
  const byPath = new Map(disk.map((fl) => [lowp(fl.path), fl]));
  // a new draft identical to a flow on disk was already written: drop it
  drafts = drafts.filter((d) => d.src || !disk.some((fl) => body(fl.flow) === body(d)));
  const out = disk.map((fl) => {
    const draft = drafts.find((d) => d.src && lowp(d.src) === lowp(fl.path)) || null;
    return { key: fl.id, disk: fl, draft, f: draft || clone(fl.flow) };
  });
  for (const d of drafts) if (!d.src || !byPath.has(lowp(d.src))) out.push({ key: d.id, disk: null, draft: d, f: d });
  return out;
}
const current = (list) => list.find((e) => e.key === cur) || list[0] || null;
const dirty = (e) => !!(e?.disk && e.draft && body(e.draft) !== body(e.disk.flow));

/** Where the flow goes. A flow already on disk stays where it is. */
function placeOf(e, s) {
  if (e.disk) return { scope: e.disk.scope, base: baseOfFlowPath(e.disk.path), label: e.disk.where };
  const repo = s.env.env.path && (preview?.scope || 'repo') === 'repo';
  return repo ? { scope: 'repo', base: `${s.env.env.path}/.claude`, label: s.env.env.label } : { scope: 'user', base: s.inv.paths.claudeDir, label: 'Utente' };
}

// ------------------------------------------------------------ tree helpers
/** The list holding a node and its index, at any depth. */
function locate(list, id) {
  for (let i = 0; i < list.length; i++) {
    const n = list[i];
    if (n.id === id) return { arr: list, i };
    if (n.type === 'decision') for (const b of n.branches || []) { const r = locate(b.nodes || [], id); if (r) return r; }
  }
  return null;
}
/** Container of a list by key: 'root' or '<decision id>:<branch index>'. */
function container(f, key) {
  if (key === 'root') return f.nodes;
  const [id, bi] = key.split(':');
  const d = allNodes(f).find((n) => n.id === id);
  return d?.branches?.[Number(bi)] ? (d.branches[Number(bi)].nodes ||= []) : null;
}
/** For each decision, the step that comes after it ("continue" goes there). */
function afterMap(f) {
  const m = new Map();
  const walk = (list, after) => list.forEach((n, i) => {
    const next = i + 1 < list.length ? list[i + 1].id : after;
    if (n.type === 'decision') { m.set(n.id, next); for (const b of n.branches || []) walk(b.nodes || [], b.then === 'end' ? 'end' : b.then === 'goto' ? b.to : next); }
  });
  walk((f.nodes || []).filter((n) => n.type !== 'trigger'), 'end');
  return m;
}
function newNode(t) {
  const n = { id: uid(), type: t, name: TYPES[t].label, note: '' };
  if (t === 'gate') { n.gate = 'commit'; n.name = 'Niente commit senza review'; }
  if (t === 'agent') { n.name = 'nuovo-subagente'; n.model = 'sonnet'; n.tools = 'Read, Grep, Glob'; n.existing = false; }
  if (t === 'decision') { n.name = 'Domanda?'; n.branches = [{ label: 'sì', nodes: [], then: 'continue' }, { label: 'no', nodes: [], then: 'continue' }]; }
  return n;
}
const reId = (n) => { n.id = uid(); if (n.type === 'decision') for (const b of n.branches) b.nodes.forEach(reId); return n; };

// ------------------------------------------------------------ plan review (same API as the Claude view)
const OPS = { create: ['nuovo', 'var(--k-mcp)'], modify: ['modifica', 'var(--k-rule)'], delete: ['elimina', 'var(--s-broken)'] };
async function runPlan(changes, title) {
  let plan;
  try { plan = (await api('/api/plan/prepare', { changes })).plan; } catch (e) { toast(e.message, 'err'); return null; }
  const bad = plan.filter((c) => c.error);
  return new Promise((resolve) => {
    showOverlay(`<div class="dialog wide"><header><h2 class="h-section">${esc(title)}</h2><span class="muted small">${plan.length} ${plan.length === 1 ? 'modifica' : 'modifiche'}</span></header>
      <div class="content stack" style="gap:14px;max-height:66vh;overflow:auto">
        ${plan.map((c) => {
          const [lb, ink] = OPS[c.op] || ['rifiutato', 'var(--s-broken)'];
          const d = c.op === 'create' || c.op === 'modify' ? diffHtml(diffLines(c.op === 'modify' ? c.current : '', c.content)) : null;
          return `<div><div class="row small" style="margin-bottom:6px"><span class="tag ink" style="--ink-c:${c.error ? 'var(--s-broken)' : ink}">${c.error ? 'rifiutato' : lb}</span><span class="mono">${esc(c.display || c.path || '')}</span><span class="spacer"></span>${d ? `<span class="muted">+${d.added} −${d.removed}</span>` : ''}</div>
            ${c.reason ? `<p class="small muted" style="margin:0 0 6px">${esc(c.reason)}</p>` : ''}
            ${c.error ? `<p class="small" style="color:var(--s-broken);margin:0">${esc(c.error)}</p>` : d ? `<div class="diff">${d.html}</div>` : ''}</div>`;
        }).join('')}
        <p class="small muted" style="margin:0">Prima di ogni modifica salvo una copia di backup. Dopo puoi annullare tutto con un clic.</p>
      </div>
      <footer><button class="btn ghost" data-close>Annulla</button><button class="btn primary" id="do-plan" ${bad.length ? 'disabled' : ''}>${bad.length ? 'Ci sono voci rifiutate' : 'Applica'}</button></footer></div>`, () => resolve(null));
    $('#do-plan').onclick = async () => {
      const b = $('#do-plan'); b.disabled = true; b.innerHTML = '<span class="busy"></span> Applico';
      try {
        const r = await api('/api/plan/apply', { changes: plan.map((c) => ({ op: c.op, path: c.path, content: c.content, reason: c.reason, baseHash: c.baseHash })) });
        closeOverlay(true);
        if (r.error) toast(`Mi sono fermato: ${r.error}`, 'err'); else toast(`Fatto: ${r.done} file`);
        lastPlan = { id: r.id, title };
        await loadAll().catch(() => {});
        resolve(r);
      } catch (e) { b.disabled = false; b.textContent = 'Riprova'; toast(e.message, 'err'); }
    };
  });
}

// ------------------------------------------------------------ pieces
const plain = (s) => String(s || '').replace(/\*\*[^*]+\*\*\s*/g, '').replace(/`/g, '');
const skillNames = () => new Set(store.inv.items.filter((i) => i.kind === 'skill' || i.kind === 'command').flatMap((i) => [i.name, i.plugin ? `${i.plugin.split('@')[0]}:${i.name}` : null]).filter(Boolean));
function badges(n) {
  const b = [];
  if (n.type === 'plan' || (n.type === 'gate' && n.gate !== 'commit')) b.push('<span class="bdg wait">⏸ ti aspetta</span>');
  if (n.type === 'gate' && n.gate === 'commit') b.push('<span class="bdg lock">🔒 blocca git commit</span>');
  if (n.type === 'skill') b.push(skillNames().has(n.name) ? '<span class="bdg ok">✓ installata</span>' : '<span class="bdg warn">⚠ skill non trovata</span>');
  if (n.type === 'agent') {
    const found = store.inv.items.some((i) => i.kind === 'agent' && i.name === slug(n.name));
    b.push(`<span class="bdg">${n.existing ? 'esistente' : 'nuovo'} · ${esc(n.model || 'sonnet')}</span>`);
    if (n.existing && !found) b.push('<span class="bdg warn">⚠ non trovato</span>');
  }
  return b.join(' ');
}
const laneChip = (n) => `<span class="lane-chip" style="--lc:${LANES[laneOf(n)][1]}">${LANES[laneOf(n)][0]}</span>`;
function stats(f) {
  const all = allNodes(f).filter((n) => n.type !== 'trigger');
  const num = numbering(f);
  const dec = all.filter((n) => n.type === 'decision');
  const loops = dec.flatMap((d) => d.branches).filter((b) => b.then === 'goto' && num.get(b.to) <= (num.get(dec.find((d) => d.branches.includes(b)).id) || 0)).length;
  const waits = all.filter((n) => laneOf(n) === 'you').length;
  const locks = all.filter((n) => n.type === 'gate' && n.gate === 'commit').length;
  return [`${all.length} passi`, dec.length ? `◆ ${dec.length} ${dec.length === 1 ? 'decisione' : 'decisioni'}` : '', loops ? `↺ ${loops} ${loops === 1 ? 'ciclo' : 'cicli'}` : '', waits ? `⏸ ti aspetta ${waits === 1 ? '1 volta' : `${waits} volte`}` : '', locks ? '🔒 1 blocco imposto' : ''].filter(Boolean).map((x) => `<span>${x}</span>`).join('');
}

function fields(f, n) {
  const fl = (key, label, ph = '', area = false, rows = 3) => `<div><label class="lbl">${label}</label>${area ? `<textarea class="field" data-field="${key}" rows="${rows}" placeholder="${esc(ph)}">${esc(n[key] || '')}</textarea>` : `<input class="field" data-field="${key}" value="${esc(n[key] || '')}" placeholder="${esc(ph)}">`}</div>`;
  const num = numbering(f);
  const targets = (cur) => allNodes(f).filter((x) => x.type !== 'trigger' && x.id !== n.id).map((x) => `<option value="${x.id}" ${x.id === cur ? 'selected' : ''}>${num.get(x.id)} · ${esc(x.name)}</option>`).join('');
  const skills = [...skillNames()].sort();
  let x = `<p class="small muted" style="margin:0">${TYPES[n.type].hint}</p>`;
  if (n.type === 'trigger') x += `<div class="two">${fl('name', 'Nome del comando')}${fl('args', 'Argomenti', '[id ticket]')}</div>`;
  else if (n.type === 'skill') x += `<div><label class="lbl">Skill</label><select class="field" data-field="name">${skills.map((s) => `<option ${s === n.name ? 'selected' : ''}>${esc(s)}</option>`).join('')}${skills.includes(n.name) ? '' : `<option selected>${esc(n.name)}</option>`}</select></div>`;
  else if (n.type === 'decision') x += fl('name', 'Domanda', "C'è un ticket?");
  else x += fl('name', 'Nome');
  if (n.type === 'shell') x += fl('command', 'Comando', 'npm test');
  if (n.type === 'agent') {
    x += `<label class="row small"><input type="checkbox" data-field="existing" ${n.existing ? 'checked' : ''}> Usa un subagente già esistente</label>`;
    if (!n.existing) x += `${fl('description', 'Description del subagente', 'Cosa fa e quando usarlo')}<div class="two"><div><label class="lbl">Modello</label><select class="field" data-field="model">${['haiku', 'sonnet', 'opus'].map((m) => `<option ${m === (n.model || 'sonnet') ? 'selected' : ''}>${m}</option>`).join('')}</select></div>${fl('tools', 'Tool', 'Read, Grep, Glob')}</div>${fl('prompt', 'Istruzioni del subagente', '', true, 6)}`;
  }
  if (n.type === 'gate') x += `<div><label class="lbl">Tipo di blocco</label><select class="field" data-field="gate"><option value="commit" ${n.gate === 'commit' ? 'selected' : ''}>Blocca git commit senza review (hook)</option><option value="confirm" ${n.gate !== 'commit' ? 'selected' : ''}>Chiedi conferma</option></select></div>`;
  x += fl('note', n.type === 'decision' ? 'Come decide Claude' : n.type === 'agent' ? 'Cosa passargli (lo legge Claude)' : 'Cosa deve fare Claude', '', true, n.type === 'trigger' || n.type === 'decision' ? 2 : 4);
  if (n.type === 'decision') {
    x += `<div class="stack" style="gap:6px"><label class="lbl" style="margin:0">Strade</label>${n.branches.map((b, i) => `<div class="br-ed">
      <input class="field" data-blabel="${i}" value="${esc(b.label)}" aria-label="Nome della strada">
      <select class="field" data-bthen="${i}"><option value="continue" ${b.then === 'continue' ? 'selected' : ''}>alla fine riprende dopo la decisione</option><option value="end" ${b.then === 'end' ? 'selected' : ''}>alla fine il flusso finisce</option><option value="goto" ${b.then === 'goto' ? 'selected' : ''}>alla fine torna a un passo</option></select>
      ${b.then === 'goto' ? `<select class="field" data-bto="${i}">${targets(b.to)}</select>` : '<span></span>'}
      <button class="btn sm ghost danger" data-bdel="${i}" ${n.branches.length <= 2 ? 'disabled' : ''} aria-label="Togli la strada">✕</button></div>`).join('')}
      <button class="btn sm ghost" data-badd style="justify-self:start">+ aggiungi una strada</button></div>`;
  }
  const loc = locate(f.nodes, n.id);
  x += `<div class="row">${n.type !== 'trigger' ? `<button class="btn sm ghost" data-move="-1" ${loc.i === 0 || (loc.arr === f.nodes && loc.i === 1) ? 'disabled' : ''}>↑ Su</button><button class="btn sm ghost" data-move="1" ${loc.i === loc.arr.length - 1 ? 'disabled' : ''}>↓ Giù</button><button class="btn sm ghost" data-dup>Duplica</button><span class="spacer"></span><button class="btn sm ghost danger" data-del>Togli${n.type === 'decision' ? ' con le strade' : ''}</button>` : ''}</div>`;
  return x;
}

function insHtml(key, i, last = false) {
  const open = insAt === `${key}@${i}`;
  return `<div class="f-ins ${last ? 'last' : ''} ${open ? 'open' : ''}"><button data-ins="${key}@${i}" title="Aggiungi un passo qui">+</button>${open ? `<div class="f-pick">${Object.entries(TYPES).filter(([k]) => k !== 'trigger').map(([k, t]) => `<button class="chip" data-add="${k}" style="--ink-c:${t.ink}"><i></i>${t.label}</button>`).join('')}</div>` : ''}</div>`;
}
function cardHtml(f, n, num) {
  const open = n.id === selNode;
  return `<div class="frow ${n.type} ${open ? 'open' : ''}" data-fid="${n.id}" style="--ink-c:${TYPES[n.type].ink}">
    <span class="num"><span>${n.type === 'trigger' ? '▶' : num.get(n.id) ?? ''}</span></span>
    <div class="scard"><i class="lanebar" style="--lc:${LANES[laneOf(n)][1]}"></i>
      <div class="h" data-node="${n.id}">${laneChip(n)}<span class="ty">${TYPES[n.type].label}</span><b data-title>${esc(n.type === 'trigger' ? `/${slug(n.name)}${n.args ? ` ${n.args}` : ''}` : n.name)}</b>${badges(n)}${open ? '' : `<span class="sum">${esc(plain(n.note || n.command || ''))}</span>`}</div>
      ${open ? `<div class="body">${fields(f, n)}</div>` : ''}</div></div>`;
}
function seqHtml(f, list, key, num, after) {
  let h = '';
  list.forEach((n, i) => {
    if (i) h += insHtml(key, i);
    h += cardHtml(f, n, num);
    if (n.type === 'decision') h += branchesHtml(f, n, num, after);
  });
  h += insHtml(key, list.length, true);
  return h;
}
function endHtml(f, b, num, next) {
  const name = (id) => allNodes(f).find((x) => x.id === id)?.name || '?';
  if (b.then === 'end') return '<span class="f-end">■ il flusso finisce qui</span>';
  if (b.then === 'goto') return `<button class="f-end loop" data-flash="${b.to}">↺ torna al passo ${num.get(b.to)} · ${esc(name(b.to))}</button>`;
  return next === 'end' ? '<span class="f-end">■ il flusso finisce qui</span>' : `<span class="f-end">⤵ riprende dal passo ${num.get(next)} · ${esc(name(next))}</span>`;
}
function branchesHtml(f, d, num, after) {
  const next = after.get(d.id);
  const side = sideBy.has(d.id);
  const si = Math.min(brSel[d.id] ?? 0, d.branches.length - 1);
  const shown = side ? d.branches.map((b, i) => [b, i]) : [[d.branches[si], si]];
  return `<div class="f-br ${side ? 'side' : ''}" style="--nb:${shown.length}">
    <div class="f-br-tabs">${d.branches.map((b, i) => `<button data-br="${d.id}:${i}" aria-pressed="${side || i === si}"><span class="ar">↳</span>${esc(b.label || `strada ${i + 1}`)}<span class="n">${(b.nodes || []).length} ${(b.nodes || []).length === 1 ? 'passo' : 'passi'}</span></button>`).join('')}
      <span class="spacer"></span><button class="btn sm ghost" data-side="${d.id}" title="${side ? 'Mostra una strada alla volta' : 'Affianca le strade per confrontarle'}">${side ? '▭ Una alla volta' : '⇆ Affianca'}</button></div>
    <div class="f-br-body">${shown.map(([b, i]) => `<div class="f-path">${side ? `<div class="f-path-h">↳ ${esc(b.label)}</div>` : ''}${seqHtml(f, b.nodes || [], `${d.id}:${i}`, num, after)}${endHtml(f, b, num, next)}</div>`).join('')}</div>
  </div>`;
}

function sideHtml(e, f) {
  const place = placeOf(e, store);
  const states = new Map((e.disk?.files || []).map((x) => [lowp(x.path), x.state]));
  const files = [...compile(f, place), { path: flowPath(place.base, f.name), kind: 'flusso', content: body(f) }];
  const label = (x) => ({ command: 'comando', agent: `subagente ${x.path.split('/').pop().replace(/\.md$/, '')}`, script: 'gate', settings: 'settings.json', flusso: 'definizione' }[x.kind]);
  const keyOf = (x) => (x.kind === 'agent' ? x.path : x.kind);
  const tab = files.find((x) => keyOf(x) === fileTab) || files[0];
  const st = (x) => states.get(lowp(x.path)) || (e.disk ? null : 'new');
  const dot = (x) => ({ edited: 'edited', missing: 'missing', new: 'new' }[st(x)] || '');
  const num = numbering(f).get(selNode);
  const text = tab.kind === 'settings' ? `Aggiunge a settings.json un hook PreToolUse su Bash:\n\n${tab.gateCmd}\n\nIl resto del file non lo tocco.` : tab.content;
  const lines = text.split('\n').map((l) => `<span class="ln ${tab.kind === 'command' && num && l.startsWith(`${num}. `) ? 'hl' : ''}">${esc(l) || ' '}</span>`).join('');
  const where = tab.path.replace(place.base, place.scope === 'user' ? '~/.claude' : `${place.label}/.claude`);
  const sTag = { edited: '<span class="bdg warn">modificato a mano: verrà sovrascritto</span>', missing: '<span class="bdg lock">mancante</span>', new: '<span class="bdg">nuovo</span>' }[st(tab)] || '<span class="bdg ok">uguale al disco</span>';
  return `<div class="tabs">${files.map((x) => `<button data-tab="${esc(keyOf(x))}" aria-pressed="${x === tab}"><i class="dot ${dot(x)}"></i>${esc(label(x))}</button>`).join('')}</div>
    <pre class="code" id="flow-code">${lines}</pre>
    <div class="meta"><span class="mono">${esc(where)}</span><span class="spacer"></span>${sTag}</div>
    <p class="hint">${tab.kind === 'command' ? 'La riga evidenziata è quella del passo aperto. Le decisioni diventano "vai al passo N": le segue Claude, solo il blocco commit è imposto da un hook.' : ''}</p>`;
}

// ------------------------------------------------------------ view
export function render(s) {
  const list = entries();
  const e = current(list);
  if (e) cur = e.key;
  const pick = list.length ? `<select class="field" id="flow-pick" style="width:auto" aria-label="Flusso">${list.map((x) => `<option value="${esc(x.key)}" ${x === e ? 'selected' : ''}>${esc(x.f.name)} · ${x.disk ? esc(x.disk.where) : 'bozza'}${dirty(x) ? ' (modificato)' : ''}</option>`).join('')}</select>` : '';
  const invalid = (s.inv.flows || []).filter((fl) => fl.errors?.length);
  const head = `
  <div class="row" style="align-items:flex-end">
    <div><h1 class="riso h-display">Flussi</h1><p class="lede">Un processo a passi, con decisioni e cicli. AgentCenter lo salva in <span class="mono">.claude/flows/</span> e lo trasforma in un comando slash, nei subagenti che servono e in un hook di blocco: gira anche senza AgentCenter.</p></div>
  </div>
  ${invalid.map((fl) => `<div class="err-box small">${esc(fl.display)}: ${esc(fl.errors.join('; '))}</div>`).join('')}
  <div class="toolbar">${pick}<button class="btn sm" id="flow-new">Nuovo flusso</button><button class="btn sm ghost" id="flow-dev">Parti da un modello</button>
    ${lastPlan ? `<button class="btn sm ghost" id="flow-undo" title="${esc(lastPlan.title)}">Annulla l'ultima scrittura</button>` : ''}</div>`;
  if (!e) return head + `<div class="empty-flow"><b>Nessun flusso</b><span>Parti da un modello (dal ticket al commit, con la decisione sul ticket e il ciclo di review) o da un flusso vuoto. Puoi anche chiederlo a Claude.</span><div class="row"><button class="btn primary sm" data-new="tpl">Parti da un modello</button><button class="btn sm" data-new="empty">Flusso vuoto</button><button class="btn sm" data-askclaude><span class="spark">✳</span>Chiedi a Claude</button></div></div>`;
  const f = e.f;
  const place = placeOf(e, s);
  const trig = f.nodes.find((n) => n.type === 'trigger');
  const edited = (e.disk?.files || []).filter((x) => x.state === 'edited');
  const missing = (e.disk?.files || []).filter((x) => x.state === 'missing');
  const status = e.disk ? (dirty(e) ? '<span class="tag ink" style="--ink-c:var(--s-bloat)">modifiche non scritte</span>' : '<span class="tag">salvato</span>') : '<span class="tag ink" style="--ink-c:var(--k-command)">bozza</span>';
  const banner = dirty(e)
    ? '<div class="banner" style="--ink-c:var(--s-bloat)"><b>Modifiche non scritte</b><span>Sono solo in AgentCenter: Claude Code usa ancora i file su disco.</span><span class="spacer"></span><button class="btn sm ghost" id="flow-discard">Scarta</button><button class="btn sm primary" data-write>Rivedi e scrivi</button></div>'
    : edited.length ? `<div class="banner" style="--ink-c:var(--s-bloat)"><b>${edited.map((x) => esc(x.display.split('/').slice(-2).join('/'))).join(', ')} ${edited.length === 1 ? 'è stato modificato' : 'sono stati modificati'} a mano</b><span>Non ${edited.length === 1 ? 'corrisponde' : 'corrispondono'} più al flusso: se scrivi i file la modifica si perde. Portala nel flusso, o chiedi a Claude di farlo.</span><span class="spacer"></span><button class="btn sm" data-askclaude="edited"><span class="spark">✳</span>Porta la modifica nel flusso</button></div>`
      : missing.length ? `<div class="banner" style="--ink-c:var(--s-broken)"><b>Il flusso non è completo su disco</b><span>Manca ${missing.map((x) => esc(x.kind === 'settings' ? "l'hook in settings.json" : x.display.split('/').pop())).join(', ')}.</span><span class="spacer"></span><button class="btn sm primary" data-write>Riscrivi i file</button></div>` : '';
  const num = numbering(f);
  return head + `
  <div class="fhead"><div class="t">
      <div class="nm"><input class="field ghost-in nm-in" id="flow-name" value="${esc(f.name)}" aria-label="Nome del flusso"><span class="cmd">/${esc(slug(f.name))}${trig?.args ? ` ${esc(trig.args)}` : ''}</span>${status}</div>
      <input class="field ghost-in" id="flow-desc" value="${esc(f.description || '')}" placeholder="Descrizione: cosa fa e quando usarlo" aria-label="Descrizione">
      <div class="stats"><span class="where">${e.disk ? esc(e.disk.display) : `sarà in ${esc(place.label)}/.claude/flows/${esc(slug(f.name))}.json`}</span>${stats(f)}</div></div>
    ${e.disk ? '' : `<div class="seg" role="group" aria-label="Dove scrivere"><button data-scope="user" aria-pressed="${place.scope === 'user'}">Utente</button><button data-scope="repo" aria-pressed="${place.scope === 'repo'}" ${s.env.env.path ? '' : 'disabled title="Scegli un repo come ambiente"'}>${s.env.env.path ? esc(s.env.env.label) : 'Repo'}</button></div>`}
    <button class="btn sm" data-askclaude><span class="spark">✳</span>Chiedi a Claude</button>
    <button class="btn primary sm" data-write>Scrivi i file</button>
    <span class="menu-btn"><button class="btn sm ghost" id="flow-menu" aria-label="Altro">⋯</button></span>
  </div>
  ${banner}
  <div class="f-grid"><div class="fl">${seqHtml(f, f.nodes, 'root', num, afterMap(f))}</div><aside class="f-side" id="flow-side">${sideHtml(e, f)}</aside></div>`;
}

export function mount(root, s) {
  const list = entries();
  const e = current(list);
  const newDraft = (d) => { drafts.push(d); cur = d.id; selNode = null; save(); rerender(); };
  const fresh = (kind) => newDraft(kind === 'tpl' ? { ...TEMPLATE(), id: 'f' + Date.now().toString(36) } : { id: 'f' + Date.now().toString(36), name: 'nuovo-flusso', description: '', nodes: [{ id: uid(), type: 'trigger', name: 'nuovo-flusso', note: '' }] });
  const f = e?.f;
  // the first edit of a flow on disk turns it into a draft
  const persist = () => { if (!drafts.includes(f)) { f.id = 'd' + Date.now().toString(36); if (e.disk) f.src = e.disk.path; drafts.push(f); } save(); };
  const re = () => { persist(); rerender(); };
  const refreshSide = () => { const el = $('#flow-side', root); if (el) { el.innerHTML = sideHtml(e, f); scrollHl(); } };
  const scrollHl = () => { const hl = $('#flow-code .hl', root); if (hl) hl.parentElement.scrollTop = hl.offsetTop - 60; };
  scrollHl();
  const sel = () => (selNode ? locate(f.nodes, selNode) : null);

  root.onclick = async (ev) => {
    const t = ev.target;
    const b = (q) => t.closest(q);
    if (b('#flow-new')) return fresh('empty');
    if (b('#flow-dev')) return fresh('tpl');
    if (b('[data-new]')) return fresh(b('[data-new]').dataset.new);
    if (b('#flow-undo')) {
      if (!confirm("Rimetto i file com'erano prima dell'ultima scrittura?")) return;
      try { const r = await api('/api/plan/undo', { id: lastPlan.id }); toast(r.ok ? 'Annullato' : 'Annullato in parte', r.ok ? '' : 'err'); lastPlan = null; await loadAll(); rerender(); } catch (err) { toast(err.message, 'err'); }
      return;
    }
    if (!e) { if (b('[data-askclaude]')) go('claude', { q: 'Crea un flusso di AgentCenter che ', new: '1' }); return; }
    if (b('#flow-menu')) {
      const host = b('#flow-menu').parentElement;
      if ($('.menu', host)) { $('.menu', host).remove(); return; }
      host.insertAdjacentHTML('beforeend', `<div class="menu">${e.disk ? '<button data-mdup>Duplica come bozza</button><button class="danger" data-mdel>Elimina flusso</button>' : '<button class="danger" data-mdel>Scarta la bozza</button>'}</div>`);
      return;
    }
    $$('.menu', root).forEach((m) => m.remove());
    if (b('[data-mdup]')) { const d = clone(f); d.id = 'f' + Date.now().toString(36); delete d.src; d.name = `${f.name}-copia`; const tr = d.nodes.find((n) => n.type === 'trigger'); if (tr) tr.name = d.name; return newDraft(d); }
    if (b('[data-mdel]')) {
      if (!e.disk) { if (!confirm(`Scarto la bozza ${f.name}?`)) return; drafts = drafts.filter((d) => d !== e.draft); cur = null; save(); rerender(); return; }
      const r = await runPlan([{ op: 'flow-delete', path: e.disk.path }], `Elimina il flusso ${e.disk.name}`);
      if (r && !r.error) { drafts = drafts.filter((d) => d !== e.draft); cur = null; save(); }
      rerender(); return;
    }
    if (b('#flow-discard')) { drafts = drafts.filter((d) => d !== e.draft); save(); rerender(); return; }
    if (b('[data-askclaude]')) {
      const where = e.disk ? e.disk.path : `la bozza ${f.name}`;
      go('claude', { q: b('[data-askclaude]').dataset.askclaude === 'edited' ? `Nel flusso ${where} alcuni file generati sono stati modificati a mano: porta quelle modifiche nella definizione del flusso` : `Nel flusso ${where} `, new: '1' });
      return;
    }
    if (b('[data-write]')) {
      const place = placeOf(e, s);
      const target = flowPath(place.base, f.name);
      const changes = [];
      // renamed: the old command, agents and hook go away with the old definition
      if (e.disk && lowp(e.disk.path) !== lowp(target)) changes.push({ op: 'flow-delete', path: e.disk.path, reason: `Rinominato in ${slug(f.name)}` });
      changes.push({ op: 'flow', path: target, flow: { name: f.name, description: f.description, nodes: f.nodes } });
      const r = await runPlan(changes, `Scrivi il flusso ${f.name}`);
      if (r && !r.error) { drafts = drafts.filter((d) => d !== f && d !== e.draft); save(); cur = `flow:${lowp(target)}`; }
      rerender(); return;
    }
    if (b('[data-scope]')) { preview = { scope: b('[data-scope]').dataset.scope }; rerender(); return; }
    if (b('[data-tab]')) { fileTab = b('[data-tab]').dataset.tab; refreshSide(); return; }
    if (b('[data-side]')) { const id = b('[data-side]').dataset.side; if (sideBy.has(id)) sideBy.delete(id); else sideBy.add(id); rerender(); return; }
    if (b('[data-br]')) { const [id, i] = b('[data-br]').dataset.br.split(':'); brSel[id] = Number(i); sideBy.delete(id); rerender(); return; }
    if (b('[data-flash]')) {
      const id = b('[data-flash]').dataset.flash;
      // open the branch that holds the target, then point at it
      const card = $(`[data-fid="${id}"] .scard`, root);
      if (card) { card.scrollIntoView({ block: 'center', behavior: 'smooth' }); card.classList.remove('flash'); void card.offsetWidth; card.classList.add('flash'); }
      return;
    }
    if (b('[data-ins]')) { const k = b('[data-ins]').dataset.ins; insAt = insAt === k ? null : k; rerender(); return; }
    if (b('[data-add]')) {
      const [key, i] = insAt.split('@'); const arr = container(f, key); if (!arr) return;
      const n = newNode(b('[data-add]').dataset.add);
      arr.splice(Math.max(Number(i), key === 'root' ? 1 : 0), 0, n);
      insAt = null; selNode = n.id; re(); return;
    }
    const L = sel();
    if (L && b('[data-move]')) { const j = L.i + Number(b('[data-move]').dataset.move); if (j < (L.arr === f.nodes ? 1 : 0) || j >= L.arr.length) return; [L.arr[L.i], L.arr[j]] = [L.arr[j], L.arr[L.i]]; re(); return; }
    if (L && b('[data-dup]')) { const c = reId(clone(L.arr[L.i])); c.name = `${c.name} (copia)`; L.arr.splice(L.i + 1, 0, c); selNode = c.id; re(); return; }
    if (L && b('[data-del]')) {
      const n = L.arr[L.i];
      if (n.type === 'decision' && n.branches.some((x) => x.nodes?.length) && !confirm('Tolgo la decisione e tutti i passi delle sue strade?')) return;
      L.arr.splice(L.i, 1); selNode = null; re(); return;
    }
    if (L && b('[data-badd]')) { L.arr[L.i].branches.push({ label: `strada ${L.arr[L.i].branches.length + 1}`, nodes: [], then: 'continue' }); re(); return; }
    if (L && b('[data-bdel]')) {
      const d = L.arr[L.i]; const i = Number(b('[data-bdel]').dataset.bdel);
      if (d.branches[i].nodes?.length && !confirm(`Tolgo la strada "${d.branches[i].label}" con i suoi passi?`)) return;
      d.branches.splice(i, 1); re(); return;
    }
    const h = b('[data-node]');
    if (h && !b('input, select, textarea, button')) { selNode = selNode === h.dataset.node ? null : h.dataset.node; rerender(); }
  };

  root.oninput = (ev) => {
    if (!e) return;
    const t = ev.target;
    if (t.id === 'flow-name') { f.name = t.value; const tr = f.nodes.find((n) => n.type === 'trigger'); if (tr) tr.name = t.value; persist(); refreshSide(); return; }
    if (t.id === 'flow-desc') { f.description = t.value; persist(); refreshSide(); return; }
    const L = sel(); if (!L) return;
    const n = L.arr[L.i];
    if (t.dataset.field && t.type !== 'checkbox' && t.tagName !== 'SELECT') {
      n[t.dataset.field] = t.value; persist(); refreshSide();
      const title = $(`[data-fid="${n.id}"] [data-title]`, root);
      if (title && (t.dataset.field === 'name' || t.dataset.field === 'args')) title.textContent = n.type === 'trigger' ? `/${slug(n.name)}${n.args ? ` ${n.args}` : ''}` : n.name;
      return;
    }
    if (t.dataset.blabel != null) { n.branches[Number(t.dataset.blabel)].label = t.value; persist(); refreshSide(); }
  };
  root.onchange = (ev) => {
    const t = ev.target;
    if (t.id === 'flow-pick') { cur = t.value; selNode = null; insAt = null; rerender(); return; }
    if (!e) return;
    if (t.id === 'flow-name') { rerender(); return; }
    const L = sel(); if (!L) return;
    const n = L.arr[L.i];
    if (t.dataset.field && (t.type === 'checkbox' || t.tagName === 'SELECT')) { n[t.dataset.field] = t.type === 'checkbox' ? t.checked : t.value; re(); return; }
    if (t.dataset.bthen != null) {
      const br = n.branches[Number(t.dataset.bthen)]; br.then = t.value;
      if (t.value === 'goto') br.to ||= allNodes(f).find((x) => x.type !== 'trigger' && x.id !== n.id)?.id; else delete br.to;
      re(); return;
    }
    if (t.dataset.bto != null) { n.branches[Number(t.dataset.bto)].to = t.value; re(); return; }
    if (t.dataset.blabel != null) rerender();
  };
}
