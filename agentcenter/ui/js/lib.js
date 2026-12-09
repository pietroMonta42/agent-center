// Tiny UI toolkit: escaping, formatting, markdown, diff, fuzzy search. No dependencies.

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export const KINDS = {
  skill: { label: 'Skill', plural: 'Skill', ink: 'var(--k-skill)' },
  agent: { label: 'Subagente', plural: 'Subagenti', ink: 'var(--k-agent)' },
  command: { label: 'Comando', plural: 'Comandi', ink: 'var(--k-command)' },
  hook: { label: 'Hook', plural: 'Hook', ink: 'var(--k-hook)' },
  mcp: { label: 'MCP', plural: 'MCP', ink: 'var(--k-mcp)' },
  rule: { label: 'Regole', plural: 'Regole', ink: 'var(--k-rule)' },
  memory: { label: 'Memoria', plural: 'Memoria', ink: 'var(--k-memory)' },
  config: { label: 'Config', plural: 'Config', ink: 'var(--k-config)' },
};
export const SEV = {
  rotto: { label: 'Rotto', plural: 'rotti', ink: 'var(--s-broken)' },
  rischio: { label: 'Rischio', plural: 'rischi', ink: 'var(--s-risk)' },
  duplicato: { label: 'Doppione', plural: 'doppioni', ink: 'var(--s-dup)' },
  gonfio: { label: 'Gonfio', plural: 'gonfi', ink: 'var(--s-bloat)' },
  info: { label: 'Nota', plural: 'note', ink: 'var(--s-info)' },
};

export function num(n) {
  if (n == null) return '–';
  if (n >= 1e9) return (n / 1e9).toFixed(1).replace('.', ',') + ' mld';
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace('.', ',') + ' M';
  if (n >= 1e4) return Math.round(n / 1e3) + 'k';
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace('.', ',') + 'k';
  return String(Math.round(n));
}
export const mb = (b) => `${Math.round(b / 1048576)} MB`;
export function ago(ts) {
  if (!ts) return 'mai';
  const d = (Date.now() - ts) / 1000;
  if (d < 60) return 'ora';
  if (d < 3600) return `${Math.round(d / 60)} min fa`;
  if (d < 86400) return `${Math.round(d / 3600)} h fa`;
  if (d < 86400 * 45) return `${Math.round(d / 86400)} g fa`;
  return new Date(ts).toLocaleDateString('it-IT', { day: 'numeric', month: 'short', year: '2-digit' });
}

// ---------------------------------------------------------------- markdown (small, safe)
export function md(src) {
  const lines = String(src || '').split('\n');
  let html = ''; let inCode = false; let list = null; let para = [];
  const inline = (s) => esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    // Only web links: a `javascript:` href in a third-party skill would run with this page's rights,
    // and this page can write hooks to disk.
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (all, text, href) => (/^(https?:|mailto:|#)/i.test(href)
      ? `<a href="${href}" target="_blank" rel="noreferrer noopener">${text}</a>` : `${text} <span class="faint">(${href})</span>`));
  const flush = () => { if (para.length) { html += `<p>${inline(para.join(' '))}</p>`; para = []; } };
  const closeList = () => { if (list) { html += `</${list}>`; list = null; } };
  for (const l of lines) {
    if (l.startsWith('```')) { flush(); closeList(); html += inCode ? '</code></pre>' : '<pre><code>'; inCode = !inCode; continue; }
    if (inCode) { html += esc(l) + '\n'; continue; }
    const h = /^(#{1,4})\s+(.*)$/.exec(l);
    if (h) { flush(); closeList(); html += `<h${h[1].length + 2}>${inline(h[2])}</h${h[1].length + 2}>`; continue; }
    const li = /^\s*([-*]|\d+\.)\s+(.*)$/.exec(l);
    if (li) { flush(); const t = /\d/.test(li[1]) ? 'ol' : 'ul'; if (list !== t) { closeList(); html += `<${t}>`; list = t; } html += `<li>${inline(li[2])}</li>`; continue; }
    if (!l.trim()) { flush(); closeList(); continue; }
    if (/^\|/.test(l)) { flush(); closeList(); html += `<div class="md-table">${inline(l)}</div>`; continue; }
    para.push(l.trim());
  }
  flush(); closeList(); if (inCode) html += '</code></pre>';
  return html;
}

// ---------------------------------------------------------------- line diff (LCS)
export function diffLines(a, b) {
  const A = a.split('\n'); const B = b.split('\n');
  if (A.length * B.length > 9e6) return [...A.map((t) => ({ t: '-', s: t })), ...B.map((t) => ({ t: '+', s: t }))];
  // trim common prefix/suffix for speed
  let pre = 0; while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0; while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const a2 = A.slice(pre, A.length - suf); const b2 = B.slice(pre, B.length - suf);
  const n = a2.length; const m = b2.length;
  const dp = new Uint32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    dp[i * (m + 1) + j] = a2[i] === b2[j] ? dp[(i + 1) * (m + 1) + j + 1] + 1 : Math.max(dp[(i + 1) * (m + 1) + j], dp[i * (m + 1) + j + 1]);
  const out = A.slice(0, pre).map((s) => ({ t: ' ', s }));
  let i = 0; let j = 0;
  while (i < n && j < m) {
    if (a2[i] === b2[j]) { out.push({ t: ' ', s: a2[i] }); i++; j++; }
    else if (dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + j + 1]) out.push({ t: '-', s: a2[i++] });
    else out.push({ t: '+', s: b2[j++] });
  }
  while (i < n) out.push({ t: '-', s: a2[i++] });
  while (j < m) out.push({ t: '+', s: b2[j++] });
  out.push(...A.slice(A.length - suf).map((s) => ({ t: ' ', s })));
  return out;
}
/** Render a diff with collapsed unchanged regions. */
export function diffHtml(d, ctx = 3) {
  const keep = new Array(d.length).fill(false);
  d.forEach((x, i) => { if (x.t !== ' ') for (let k = Math.max(0, i - ctx); k <= Math.min(d.length - 1, i + ctx); k++) keep[k] = true; });
  let html = ''; let skipped = 0; let ln = 0;
  const added = d.filter((x) => x.t === '+').length; const removed = d.filter((x) => x.t === '-').length;
  d.forEach((x, i) => {
    if (x.t !== '+') ln++;
    if (!keep[i]) { skipped++; return; }
    if (skipped) { html += `<div class="dl skip">${skipped} righe uguali</div>`; skipped = 0; }
    html += `<div class="dl ${x.t === '+' ? 'add' : x.t === '-' ? 'del' : ''}"><span class="ln">${x.t === '+' ? '' : ln}</span><span class="mk">${x.t === ' ' ? '' : x.t}</span>${esc(x.s) || ' '}</div>`;
  });
  if (skipped) html += `<div class="dl skip">${skipped} righe uguali</div>`;
  return { html, added, removed };
}

// ---------------------------------------------------------------- fuzzy
export function fuzzyScore(q, s) {
  q = q.toLowerCase(); s = s.toLowerCase();
  if (!q) return 1;
  const idx = s.indexOf(q);
  if (idx >= 0) return 100 - idx + (idx === 0 ? 50 : 0) - s.length * 0.1;
  let si = 0; let score = 0; let streak = 0;
  for (const c of q) {
    const f = s.indexOf(c, si);
    if (f < 0) return 0;
    streak = f === si ? streak + 1 : 0; score += 1 + streak * 2; si = f + 1;
  }
  return score - s.length * 0.05;
}

/** Word-overlap similarity for "simili già esistenti". */
const STOP = new Set('il lo la i gli le un una di da in con su per tra fra e o che quando come del della dei delle al alla a the and or to of for with when use usa questa questo skill agent'.split(' '));
export const words = (s) => new Set(String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w)));
export function similarity(a, b) {
  const A = words(a); const B = words(b);
  if (!A.size || !B.size) return 0;
  let inter = 0; for (const w of A) if (B.has(w) || [...B].some((x) => x.length > 4 && w.length > 4 && (x.startsWith(w.slice(0, 5)) || w.startsWith(x.slice(0, 5))))) inter++;
  return inter / Math.min(A.size, B.size + 2);
}

export async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', 'x-agentcenter': '1' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `Errore ${r.status}`), { status: r.status, validation: j.validation });
  return j;
}

export function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
