// SVG/HTML charts in the riso style: flat inks, halftone fills, overprint.
import { esc, num, KINDS } from '../lib.js';

export function budgetBar(budget) {
  const entries = Object.entries(budget || {}).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const total = entries.reduce((a, [, v]) => a + v, 0);
  if (!total) return '<div class="empty">Niente caricato all\'avvio.</div>';
  return `<div class="budget" role="img" aria-label="Token all'avvio per tipo: ${entries.map(([k, v]) => `${KINDS[k]?.plural} ${v}`).join(', ')}">
    ${entries.map(([k, v]) => `<div style="--ink-c:${KINDS[k]?.ink};width:${(v / total) * 100}%" title="${KINDS[k]?.plural}: ${v} token"></div>`).join('')}
  </div>
  <div class="legend">${entries.map(([k, v]) => `<span><i class="swatch" style="--ink-c:${KINDS[k]?.ink}"></i>${KINDS[k]?.plural} <b>${num(v)}</b></span>`).join('')}<span>Totale <b>${num(total)}</b></span></div>`;
}

function lastDays(byDay, n) {
  const out = [];
  const today = new Date();
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(today.getTime() - i * 864e5).toISOString().slice(0, 10);
    const v = byDay?.[d];
    out.push({ d, in: v ? v.in + v.cw : 0, cache: v ? v.cr : 0, out: v ? v.out : 0 });
  }
  return out;
}

export function miniDays(byDay, n = 14) {
  const days = lastDays(byDay, n);
  const max = Math.max(1, ...days.map((d) => d.in + d.out + d.cache));
  const W = 100 / n;
  const total = days.reduce((a, d) => a + d.in + d.out + d.cache, 0);
  return `<svg viewBox="0 0 100 34" preserveAspectRatio="none" style="width:100%;height:64px;display:block" aria-label="Token per giorno">
    <defs><pattern id="htm" width="1.2" height="1.2" patternUnits="userSpaceOnUse"><circle cx=".6" cy=".6" r=".38" fill="var(--k-skill)"/></pattern></defs>
    ${days.map((d, i) => { const h = ((d.in + d.out + d.cache) / max) * 32; return `<rect x="${i * W + W * 0.15}" y="${34 - h}" width="${W * 0.7}" height="${h}" fill="url(#htm)"><title>${d.d}: ${num(d.in + d.out + d.cache)} token</title></rect>`; }).join('')}
  </svg><div class="row small muted" style="justify-content:space-between"><span>${days[0].d.slice(5).split('-').reverse().join('/')}</span><span><b style="color:var(--ink)">${num(total)}</b> token</span><span>oggi</span></div>`;
}

export function dayBars(byDay, n = 30) {
  const days = lastDays(byDay, n);
  const max = Math.max(1, ...days.map((d) => d.in + d.out + d.cache));
  const W = 1000 / n; const H = 150;
  const seg = (x, y, h, fill) => (h > 0 ? `<rect x="${x}" y="${y}" width="${W * 0.72}" height="${h}" fill="${fill}" style="mix-blend-mode:var(--blend)"/>` : '');
  return `<svg viewBox="0 0 1000 ${H + 20}" preserveAspectRatio="none" aria-label="Token per giorno, ultimi ${n} giorni">
    <defs>
      <pattern id="ht-c" width="5" height="5" patternUnits="userSpaceOnUse"><circle cx="2.5" cy="2.5" r="1.5" fill="var(--k-skill)"/></pattern>
    </defs>
    ${[0.25, 0.5, 0.75, 1].map((f) => `<line x1="0" x2="1000" y1="${H - H * f}" y2="${H - H * f}" stroke="var(--line)" stroke-dasharray="3 4"/>`).join('')}
    ${days.map((d, i) => {
      const x = i * W + W * 0.14; const hc = (d.cache / max) * H; const hi = (d.in / max) * H; const ho = (d.out / max) * H;
      return `<g><title>${d.d}\nCache letta ${num(d.cache)} · input ${num(d.in)} · output ${num(d.out)}</title>
        ${seg(x, H - hc, hc, 'url(#ht-c)')}${seg(x, H - hc - hi, hi, 'var(--k-skill)')}${seg(x, H - hc - hi - ho, ho, 'var(--k-agent)')}</g>`;
    }).join('')}
    ${days.map((d, i) => (i % Math.ceil(n / 8) === 0 ? `<text x="${i * W + W * 0.5}" y="${H + 15}" font-size="11" text-anchor="middle" fill="var(--ink-3)" style="font-family:var(--f)">${d.d.slice(8)}/${d.d.slice(5, 7)}</text>` : '')).join('')}
  </svg>
  <div class="legend"><span><i class="swatch" style="--ink-c:var(--k-agent)"></i>Output</span><span><i class="swatch" style="--ink-c:var(--k-skill)"></i>Input e scrittura cache</span><span><i class="swatch" style="--ink-c:color-mix(in srgb,var(--k-skill) 45%,transparent)"></i>Cache letta</span></div>`;
}

/** Weight x usage map. points: {id, x (startup tokens), y (uses), kind, name} */
export function scatter(points) {
  const W = 1000; const H = 440; const P = 46;
  const lx = (v) => Math.log10(1 + v); const maxX = Math.max(1, ...points.map((p) => lx(p.x))); const maxY = Math.max(1, ...points.map((p) => lx(p.y)));
  const X = (v) => P + (lx(v) / maxX) * (W - P * 2); const Y = (v) => H - P - (lx(v) / maxY) * (H - P * 2);
  const midX = X(Math.pow(10, maxX / 2) - 1);
  return `<div class="map-wrap"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Peso all'avvio rispetto all'uso">
    <defs><pattern id="ht-q" width="7" height="7" patternUnits="userSpaceOnUse"><circle cx="3.5" cy="3.5" r="1.1" fill="var(--s-broken)" opacity=".5"/></pattern></defs>
    <rect x="${midX}" y="${Y(0) - 46}" width="${W - P - midX}" height="46" fill="url(#ht-q)"/>
    <text x="${W - P - 8}" y="${Y(0) - 52}" text-anchor="end" font-size="13" fill="var(--s-broken)" style="font-family:var(--f);font-weight:600">Pesano e non si usano</text>
    <line x1="${P}" x2="${W - P}" y1="${H - P}" y2="${H - P}" stroke="var(--line-2)" stroke-width="1.5"/>
    <line x1="${P}" x2="${P}" y1="${P / 2}" y2="${H - P}" stroke="var(--line-2)" stroke-width="1.5"/>
    <text x="${W - P}" y="${H - 14}" text-anchor="end" font-size="12.5" fill="var(--ink-2)" style="font-family:var(--f)">Token all'avvio (scala log)</text>
    <text x="${P - 8}" y="${P / 2 + 2}" text-anchor="start" font-size="12.5" fill="var(--ink-2)" transform="rotate(-90 ${P - 8} ${P / 2 + 2})" style="font-family:var(--f)" dx="-150">Usi (scala log)</text>
    ${points.map((p) => `<circle data-open="${p.id}" data-tip="${esc(p.name)}: ${num(p.x)} token, ${p.y} usi" cx="${X(p.x)}" cy="${Y(p.y)}" r="${p.y ? 7 : 6}" fill="${KINDS[p.kind]?.ink}" fill-opacity=".85" style="mix-blend-mode:var(--blend);cursor:pointer" stroke="${p.y ? 'none' : 'var(--ink)'}" stroke-dasharray="2 2"/>`).join('')}
  </svg><div class="map-tip" hidden></div></div>`;
}

export function bindScatterTips(root) {
  const wrap = root.querySelector('.map-wrap'); if (!wrap) return;
  const tip = wrap.querySelector('.map-tip');
  wrap.addEventListener('mousemove', (e) => {
    const c = e.target.closest('circle[data-tip]');
    if (!c) { tip.hidden = true; return; }
    const r = wrap.getBoundingClientRect(); const b = c.getBoundingClientRect();
    tip.textContent = c.dataset.tip; tip.hidden = false;
    tip.style.left = `${b.left - r.left + b.width / 2}px`; tip.style.top = `${b.top - r.top}px`;
  });
  wrap.addEventListener('mouseleave', () => { tip.hidden = true; });
}
