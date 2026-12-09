// Minimal, tolerant YAML frontmatter parser (enough for SKILL.md / agents / commands).
// Supports: scalars, quoted strings, inline [a, b] lists, "- item" lists, | and > block scalars.

export function splitFrontmatter(text) {
  const t = (text || '').replace(/^﻿/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(t);
  if (!m) return { has: false, raw: '', body: t };
  return { has: true, raw: m[1], body: t.slice(m[0].length) };
}

function scalar(v) {
  v = v.trim();
  if (v === '') return '';
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    const inner = v.slice(1, -1);
    if (v[0] === "'") return inner.replace(/''/g, "'");
    try { return JSON.parse(v); } catch { return inner.replace(/\\n/g, '\n').replace(/\\"/g, '"'); }
  }
  if (v.startsWith('[') && v.endsWith(']')) {
    return v.slice(1, -1).split(',').map((s) => scalar(s)).filter((s) => s !== '');
  }
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v === 'null' || v === '~') return null;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v.replace(/\s+#.*$/, '');
}

/** Returns { data, errors[] }. Never throws. */
export function parseYaml(raw) {
  const data = {}; const errors = [];
  const lines = raw.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) { i++; continue; }
    const m = /^([A-Za-z0-9_.-]+)\s*:(.*)$/.exec(line);
    if (!m) {
      if (/^\s/.test(line)) { i++; continue; } // nested content we don't model
      errors.push(`riga ${i + 1}: "${line.trim().slice(0, 40)}" non è una coppia chiave: valore`);
      i++; continue;
    }
    const key = m[1]; const rest = m[2].trim();
    if (rest === '|' || rest === '>' || rest === '|-' || rest === '>-') {
      const buf = []; i++;
      while (i < lines.length && (/^\s+/.test(lines[i]) || lines[i] === '')) { buf.push(lines[i].replace(/^\s{1,4}/, '')); i++; }
      data[key] = rest.startsWith('>') ? buf.join(' ').replace(/\s+/g, ' ').trim() : buf.join('\n').trimEnd();
      continue;
    }
    if (rest === '') {
      // maybe a list or a nested map
      const items = []; let j = i + 1; let nested = false;
      while (j < lines.length && (/^\s+/.test(lines[j]) || lines[j] === '')) {
        const lm = /^\s*-\s+(.*)$/.exec(lines[j]);
        if (lm) items.push(scalar(lm[1])); else if (lines[j].trim()) nested = true;
        j++;
      }
      data[key] = items.length ? items : nested ? {} : '';
      i = j; continue;
    }
    if (key in data) errors.push(`chiave "${key}" ripetuta`);
    data[key] = scalar(rest);
    i++;
  }
  return { data, errors };
}

export function parseDoc(text) {
  const fm = splitFrontmatter(text);
  const { data, errors } = fm.has ? parseYaml(fm.raw) : { data: {}, errors: [] };
  return { hasFrontmatter: fm.has, meta: data, errors, body: fm.body };
}
