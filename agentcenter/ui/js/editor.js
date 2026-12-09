// Focus editor, "Crea con AI", and the diff review that guards every write.
import { esc, api, $, diffLines, diffHtml, KINDS, debounce } from './lib.js';
import { store, toast } from './main.js';
import { showOverlay, closeOverlay } from './palette.js';

export function splitFm(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text || '');
  return m ? { fm: m[1], body: text.slice(m[0].length) } : { fm: '', body: text || '' };
}

// ------------------------------------------------------------ editor
let ed = null; // { path, kind, original, hash, isNew, readOnly, title }
export const isEditorOpen = () => !!ed;
export function closeEditor(force = false) {
  if (!ed) return;
  const ta = $('#ed-ta');
  if (!force && !ed.readOnly && ta && ta.value !== ed.original && !confirm('Ci sono modifiche non salvate. Chiudere comunque?')) return;
  ed = null; const el = $('#editor'); el.hidden = true; el.innerHTML = '';
}

export async function openEditor({ path, kind, content, isNew = false, readOnly = false, title, focusAi = false }) {
  let original = ''; let hash = null;
  if (!isNew) {
    try { const f = await api(`/api/file?path=${encodeURIComponent(path)}`); original = f.content; hash = f.hash; }
    catch (e) { toast(e.message, 'err'); return; }
  }
  ed = { path, kind, original: isNew ? '' : original, hash, isNew, readOnly, title };
  const text = content ?? original;
  const el = $('#editor');
  el.innerHTML = `
    <header>
      <button class="btn sm ghost" id="ed-close">Chiudi</button>
      <div><b>${esc(title || path.split('/').pop())}</b> <span class="tag ink" style="--ink-c:${KINDS[kind]?.ink || 'var(--ink)'}">${KINDS[kind]?.label || 'File'}</span>${isNew ? ' <span class="tag">nuovo, non ancora salvato</span>' : ''}${readOnly ? ' <span class="tag">sola lettura</span>' : ''}<div class="small muted mono">${esc(path)}</div></div>
      <span class="spacer"></span><span class="small muted" id="ed-status"></span>
      ${readOnly ? '' : '<button class="btn primary" id="ed-save">Rivedi e salva <kbd style="background:transparent;color:inherit;border-color:currentColor">Ctrl S</kbd></button>'}
    </header>
    <div class="ed-body">
      <div class="ed-text" id="ed-scroll"><div class="ed-gutter" id="ed-gutter"></div><textarea id="ed-ta" spellcheck="false" ${readOnly ? 'readonly' : ''} aria-label="Contenuto del file"></textarea></div>
      <aside class="ed-side">
        <section><h3 class="h-section" style="font-size:16px;margin-bottom:8px">Controlli</h3><div id="ed-checks" class="stack" style="gap:6px"></div></section>
        ${readOnly ? '<p class="small muted">Questo file è nella cache dei plugin e verrebbe sovrascritto al prossimo aggiornamento. Per cambiarlo, modifica il plugin nel suo marketplace.</p>' : `
        <section><h3 class="h-section" style="font-size:16px;margin-bottom:4px">Modifica a voce</h3>
          <p class="small muted" style="margin:0 0 8px">Descrivi cosa cambiare. Ti mostro la differenza prima di applicarla.</p>
          <textarea class="field" id="ed-ai" rows="3" placeholder="Es. rendi la description più precisa su quando usarla"></textarea>
          <div class="row" style="margin-top:8px"><button class="btn sm" id="ed-ai-go"><span class="spark" style="color:var(--plate)">✳</span>Proponi la modifica</button></div>
        </section>`}
        <section id="ed-sim"></section>
      </aside>
    </div>`;
  el.hidden = false;
  const ta = $('#ed-ta'); ta.value = text;
  const gut = $('#ed-gutter');
  const sync = () => {
    const n = ta.value.split('\n').length;
    if (gut.dataset.n !== String(n)) { gut.textContent = Array.from({ length: n }, (_, i) => i + 1).join('\n'); gut.dataset.n = n; }
    ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 'px';
    const ch = ta.value !== ed.original;
    $('#ed-status').textContent = ed.isNew ? '' : ch ? 'modificato' : 'nessuna modifica';
  };
  const check = debounce(async () => {
    if (!ed) return;
    const v = await api('/api/validate', { path, content: ta.value, kind }).catch(() => ({ errors: [], warnings: [] }));
    const lines = ta.value.split('\n').length;
    const tokens = Math.ceil(ta.value.length / 4);
    $('#ed-checks').innerHTML = [
      ...v.errors.map((e) => `<div class="check" style="--ink-c:var(--s-broken)"><i></i>${esc(e)}</div>`),
      ...v.warnings.map((e) => `<div class="check" style="--ink-c:var(--s-bloat)"><i></i>${esc(e)}</div>`),
      !v.errors.length && !v.warnings.length ? '<div class="check" style="--ink-c:var(--k-mcp)"><i></i>Nessun problema trovato</div>' : '',
      `<div class="check" style="--ink-c:var(--ink-3)"><i></i>${lines} righe, circa ${tokens} token</div>`,
    ].join('');
  }, 250);
  ta.addEventListener('input', () => { sync(); check(); });
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && !readOnly) { e.preventDefault(); const s = ta.selectionStart; ta.setRangeText('  ', s, ta.selectionEnd, 'end'); sync(); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveCurrent(); }
  });
  el.onkeydown = (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveCurrent(); } };
  sync(); check();
  $('#ed-close').onclick = () => closeEditor();
  $('#ed-save')?.addEventListener('click', saveCurrent);
  const aiGo = async () => {
    const instr = $('#ed-ai').value.trim(); if (!instr) return;
    const b = $('#ed-ai-go'); b.disabled = true; b.innerHTML = '<span class="busy"></span> Claude sta lavorando';
    try {
      const r = await api('/api/ai/draft', { kind, current: ta.value, instruction: instr });
      if (!r.ok) throw new Error(r.message);
      const d = diffHtml(diffLines(ta.value, r.content));
      showOverlay(`<div class="dialog wide"><header><h2 class="h-section">Modifica proposta</h2><span class="muted small">+${d.added} righe, −${d.removed}</span></header>
        <div class="content"><div class="diff">${d.html}</div></div>
        <footer><button class="btn ghost" data-close>Scarta</button><button class="btn primary" id="apply-ai">Applica nell'editor</button></footer></div>`);
      $('#apply-ai').onclick = () => { ta.value = r.content; sync(); check(); closeOverlay(); toast('Modifica applicata. Non è ancora salvata.'); };
    } catch (e) { toast(e.message, 'err'); }
    if (b.isConnected) { b.disabled = false; b.innerHTML = '<span class="spark" style="color:var(--plate)">✳</span>Proponi la modifica'; }
  };
  $('#ed-ai-go')?.addEventListener('click', aiGo);
  if (focusAi) $('#ed-ai')?.focus(); else ta.focus();
}

async function saveCurrent() {
  if (!ed || ed.readOnly) return;
  const content = $('#ed-ta').value;
  if (!ed.isNew && content === ed.original) { toast('Nessuna modifica da salvare'); return; }
  const ok = await reviewAndWrite([{ path: ed.path, kind: ed.kind, content, baseHash: ed.hash, original: ed.original, isNew: ed.isNew }], ed.title);
  if (ok) { ed.original = content; ed.isNew = false; ed.hash = ok[0]?.hash; closeEditor(true); }
}

// ------------------------------------------------------------ diff review: the only way anything gets written
export async function reviewAndWrite(files, title = '') {
  const prepared = [];
  for (const f of files) {
    let cur = f.original; let hash = f.baseHash ?? null; let isNew = f.isNew;
    if (cur === undefined) {
      try { const r = await api(`/api/file?path=${encodeURIComponent(f.path)}`); cur = r.content; hash = r.hash; isNew = false; }
      catch (e) { if (e.status === 404) { cur = ''; hash = null; isNew = true; } else { toast(e.message, 'err'); return false; } }
    }
    let next = f.content;
    if (f.merge) { try { next = f.merge(cur || null); } catch (e) { toast(`${f.path}: ${e.message}`, 'err'); return false; } }
    if (!isNew && next === cur) continue;
    prepared.push({ ...f, content: next, cur, hash, isNew, diff: diffHtml(diffLines(cur || '', next)) });
  }
  if (!prepared.length) { toast('Nessuna modifica da scrivere: i file sono già aggiornati'); return []; }
  return new Promise((resolve) => {
    showOverlay(`<div class="dialog wide"><header><h2 class="h-section">Rivedi prima di scrivere</h2><span class="muted small">${esc(title)}</span></header>
      <div class="content stack" style="gap:14px;max-height:66vh;overflow:auto">
        ${prepared.map((p) => `<div><div class="row small" style="margin-bottom:6px"><span class="tag ${p.isNew ? 'ink' : ''}" style="--ink-c:var(--k-mcp)">${p.isNew ? 'nuovo' : 'modificato'}</span><span class="mono">${esc(p.path)}</span><span class="spacer"></span><span class="muted">+${p.diff.added} −${p.diff.removed}</span></div><div class="diff">${p.diff.html}</div></div>`).join('')}
        <p class="small muted" style="margin:0">Prima di sovrascrivere salvo una copia di backup. Se il file è in un repo git la modifica resta da committare.</p>
      </div>
      <footer><button class="btn ghost" data-close>Annulla</button><button class="btn primary" id="do-write">Scrivi ${prepared.length === 1 ? 'il file' : `${prepared.length} file`}</button></footer></div>`, () => resolve(false));
    $('#do-write').onclick = async () => {
      const b = $('#do-write'); b.disabled = true; b.innerHTML = '<span class="busy"></span> Scrivo';
      const out = [];
      for (const p of prepared) {
        try { out.push(await api('/api/write', { path: p.path, content: p.content, baseHash: p.isNew ? null : p.hash, kind: p.kind })); }
        catch (e) { toast(`${p.path.split('/').pop()}: ${e.message}`, 'err'); b.disabled = false; b.textContent = 'Riprova'; return; }
      }
      closeOverlay(true);
      toast(out.length === 1 ? `Salvato ${out[0].path.split('/').pop()}${out[0].backup ? ', backup fatto' : ''}` : `Scritti ${out.length} file`);
      resolve(out);
    };
  });
}
