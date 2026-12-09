import { esc, num, KINDS, SEV, $$ } from '../lib.js';
import { store, render as rerender } from '../main.js';
import { budgetBar, miniDays } from './charts.js';

let sevFilter = 'tutti';
let showNotes = false;

function headline(counts) {
  const parts = [];
  const c = (k) => counts[k] || 0;
  if (c('rotto')) parts.push(`${c('rotto')} ${c('rotto') === 1 ? 'cosa rotta' : 'cose rotte'}`);
  if (c('rischio')) parts.push(`${c('rischio')} ${c('rischio') === 1 ? 'rischio' : 'rischi'}`);
  if (c('duplicato')) parts.push(`${c('duplicato')} ${c('duplicato') === 1 ? 'doppione' : 'doppioni'}`);
  if (c('gonfio')) parts.push(`${c('gonfio')} ${c('gonfio') === 1 ? 'file gonfio' : 'file gonfi'}`);
  if (!parts.length) return 'Tutto in ordine. Niente di rotto, niente di doppio.';
  const last = parts.pop();
  return `${parts.length ? `${parts.join(', ')} e ${last}` : last} da sistemare.`;
}

function ring(score) {
  const r = 58; const C = 2 * Math.PI * r; const off = C * (1 - score / 100);
  const col = score >= 80 ? 'var(--k-mcp)' : score >= 50 ? 'var(--k-memory)' : 'var(--s-broken)';
  return `<div class="score" title="Punteggio di salute: scende con ogni problema, pesando di più quelli rotti">
    <svg viewBox="0 0 132 132" aria-hidden="true">
      <defs><pattern id="ht" width="4" height="4" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1.3" fill="${col}"/></pattern></defs>
      <circle cx="66" cy="66" r="${r}" fill="url(#ht)" opacity=".28"/>
      <circle cx="66" cy="66" r="${r}" fill="none" stroke="var(--line)" stroke-width="6"/>
      <circle cx="66" cy="66" r="${r}" fill="none" stroke="${col}" stroke-width="6" stroke-dasharray="${C}" stroke-dashoffset="${off}" transform="rotate(-90 66 66)" stroke-linecap="round" style="mix-blend-mode:var(--blend)"/>
    </svg>
    <b>${score}</b><small>salute</small></div>`;
}

export function findingRow(f) {
  const it = f.item ? store.byId.get(f.item) : null;
  const others = (f.items || []).filter((x) => x !== f.item).map((x) => store.byId.get(x)).filter(Boolean);
  return `<div class="finding" style="--ink-c:${SEV[f.sev].ink}">
    <div class="bar"></div>
    <div>
      <div class="msg">${esc(f.message)}</div>
      ${f.fix ? `<div class="fix">${esc(f.fix)}</div>` : ''}
      <div class="meta"><span class="tag ink" style="--ink-c:${SEV[f.sev].ink}">${SEV[f.sev].label}</span>${it ? `<span class="tag ink" style="--ink-c:${KINDS[it.kind]?.ink}">${KINDS[it.kind]?.label}</span><span class="tag">${esc(it.source.label)}</span>` : ''}</div>
    </div>
    <div class="row">${it ? `<button class="btn sm" data-open="${it.id}">Apri</button>` : ''}<button class="btn sm ghost" data-go="claude?${esc(new URLSearchParams({ q: `Sistema questo problema: ${f.message}`, new: '1', ...(it ? { attach: it.id } : {}) }).toString())}" title="Chiedi a Claude di sistemarlo"><span class="spark" style="color:var(--plate)">✳</span>Sistema</button>${others.map((o) => `<button class="btn sm ghost" data-open="${o.id}" title="${esc(o.display)}">${esc(o.source.label)}</button>`).join('')}</div>
  </div>`;
}

export function render(s) {
  const h = s.health; const inv = s.inv; const env = s.env;
  const sources = new Set(inv.items.map((i) => i.source.id)).size;
  const byKind = {};
  for (const i of inv.items) byKind[i.kind] = (byKind[i.kind] || 0) + 1;
  const order = ['rotto', 'rischio', 'duplicato', 'gonfio', 'info'];
  const fs = h.findings.slice().sort((a, b) => order.indexOf(a.sev) - order.indexOf(b.sev));
  const visible = fs.filter((f) => (sevFilter === 'tutti' ? (showNotes || f.sev !== 'info') : f.sev === sevFilter));
  const hiddenNotes = sevFilter === 'tutti' && !showNotes ? fs.filter((f) => f.sev === 'info').length : 0;
  const u = s.usage;

  return `
  <section class="hero">
    <div>
      <h1 class="riso h-display">${esc(headline(h.counts))}</h1>
      <p class="lede">${inv.items.length} elementi da ${sources} fonti. In <b>${esc(env.env.label)}</b> l'agente carica circa <b>${num(env.total)} token</b> prima che tu scriva qualcosa${env.mcpCount ? `, più i tool di ${env.mcpCount} server MCP` : ''}.</p>
    </div>
    ${ring(h.score)}
  </section>

  <div class="grid-2">
    <section class="panel">
      <div class="panel-head"><h2 class="h-section">Da sistemare</h2><span class="spacer"></span><span class="faint small">letto in ${inv.ms} ms</span></div>
      <div class="sev-tabs" role="group" aria-label="Filtra per gravità">
        <button class="chip" data-sev="tutti" aria-pressed="${sevFilter === 'tutti'}" style="--ink-c:var(--k-skill)"><i></i>Tutti <span class="n">${fs.length}</span></button>
        ${order.filter((k) => h.counts[k]).map((k) => `<button class="chip" data-sev="${k}" aria-pressed="${sevFilter === k}" style="--ink-c:${SEV[k].ink}"><i></i>${SEV[k].label} <span class="n">${h.counts[k]}</span></button>`).join('')}
      </div>
      ${visible.length ? visible.map(findingRow).join('') : `<div class="empty">Nessun problema in questa categoria.</div>`}
      ${hiddenNotes ? `<div class="hr"></div><button class="btn ghost" id="show-notes">Mostra ${hiddenNotes} note (elementi mai usati, description vaghe)</button>` : ''}
    </section>

    <div class="stack">
      <section class="panel">
        <div class="panel-head"><h2 class="h-section">Contesto all'avvio</h2><span class="spacer"></span><a href="#/ambienti" class="small">Dettaglio per ambiente</a></div>
        ${budgetBar(env.budget)}
        <p class="small muted" style="margin:10px 0 0">Stima a 4 caratteri per token. Le skill pesano solo con nome e description, CLAUDE.md pesa per intero.</p>
      </section>

      <section class="panel">
        <div class="panel-head"><h2 class="h-section">Cosa c'è</h2></div>
        <div class="inv-keys">
          ${Object.keys(KINDS).filter((k) => byKind[k]).map((k) => `<button class="inv-key" style="--ink-c:${KINDS[k].ink}" data-go="catalogo?kind=${k}"><b>${byKind[k]}</b><span>${KINDS[k].plural}</span></button>`).join('')}
          <button class="inv-key" style="--ink-c:var(--k-config)" data-go="ambienti"><b>${inv.plugins.length}</b><span>Plugin installati</span></button>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head"><h2 class="h-section">Ultime due settimane</h2><span class="spacer"></span><a href="#/uso" class="small">Uso completo</a></div>
        ${u.ready ? miniDays(u.byDay, 14) : `<div class="muted small"><span class="busy"></span> Sto leggendo i transcript…</div>`}
      </section>
    </div>
  </div>`;
}

export function mount(root) {
  $$('[data-sev]', root).forEach((b) => b.addEventListener('click', () => { sevFilter = b.dataset.sev; rerender(); }));
  root.querySelector('#show-notes')?.addEventListener('click', () => { showNotes = true; rerender(); });
}
