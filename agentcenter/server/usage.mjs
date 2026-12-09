// Transcript indexer. Reads ~/.claude/projects/**/*.jsonl incrementally (append-only files:
// we remember the byte offset and only read what's new). Per-file aggregates are cached on disk,
// so the index is always rebuildable and never the source of truth.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { claudeDir, dataDir, listDir, tick } from './util.mjs';

const CACHE_VERSION = 4; // 4: byte-exact offsets (multi-byte characters across chunk boundaries)
const cacheFile = () => path.join(dataDir(), 'usage-cache.json');
const CHUNK = 1 << 20; // 1 MB reads keep memory flat regardless of transcript size

let cache = null;          // { v, files: { [path]: FileAgg } }
let merged = null;         // last merged result
let running = null;        // in-flight promise

async function loadCache() {
  if (cache) return cache;
  try {
    const c = JSON.parse(await fsp.readFile(cacheFile(), 'utf8'));
    cache = c.v === CACHE_VERSION ? c : { v: CACHE_VERSION, files: {} };
  } catch { cache = { v: CACHE_VERSION, files: {} }; }
  return cache;
}
async function saveCache() {
  const tmp = cacheFile() + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(cache));
  await fsp.rename(tmp, cacheFile());
}

async function findTranscripts(dir, depth = 4, out = []) {
  if (depth < 0) return out;
  for (const e of await listDir(dir)) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'memory') await findTranscripts(full, depth - 1, out); }
    else if (e.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

const emptyAgg = () => ({ size: 0, mtime: 0, offset: 0, sid: null, project: null, first: 0, last: 0,
  tok: { in: 0, out: 0, cr: 0, cw: 0 }, models: {}, days: {}, items: {}, lastMsgId: null, msgs: 0 });

function bump(agg, key, ts) {
  const k = key.toLowerCase();
  const it = agg.items[k] || (agg.items[k] = { n: 0, last: 0 });
  it.n++; if (ts > it.last) it.last = ts;
}

const CMD_RE = /<command-name>\/?([^<\s]+)<\/command-name>/;

function processLine(line, agg, seen) {
  const isAssistant = line.includes('"type":"assistant"');
  const hasCmd = !isAssistant && line.includes('<command-name>');
  if (!isAssistant && !hasCmd) return;
  let o; try { o = JSON.parse(line); } catch { return; }
  const ts = o.timestamp ? Date.parse(o.timestamp) || 0 : 0;
  if (ts) { if (!agg.first || ts < agg.first) agg.first = ts; if (ts > agg.last) agg.last = ts; }
  if (!agg.sid && o.sessionId) agg.sid = o.sessionId;
  if (!agg.project && o.cwd) agg.project = o.cwd.replace(/\\/g, '/');
  if (hasCmd && o.type === 'user') {
    const c = o.message?.content;
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => b.text || '').join('') : '';
    const m = CMD_RE.exec(text);
    if (m) bump(agg, `command:${m[1]}`, ts);
    return;
  }
  const msg = o.message || {};
  if (msg.id && msg.usage && !seen.has(msg.id) && msg.model !== '<synthetic>') {
    seen.add(msg.id); agg.lastMsgId = msg.id; agg.msgs++;
    const u = msg.usage;
    const t = { in: u.input_tokens || 0, out: u.output_tokens || 0, cr: u.cache_read_input_tokens || 0, cw: u.cache_creation_input_tokens || 0 };
    for (const k in t) agg.tok[k] += t[k];
    const model = msg.model || 'n/d';
    const mm = agg.models[model] || (agg.models[model] = { in: 0, out: 0, cr: 0, cw: 0, n: 0 });
    for (const k in t) mm[k] += t[k]; mm.n++;
    if (ts) {
      const d = new Date(ts).toISOString().slice(0, 10);
      const dd = agg.days[d] || (agg.days[d] = { in: 0, out: 0, cr: 0, cw: 0 });
      for (const k in t) dd[k] += t[k];
    }
  }
  for (const b of Array.isArray(msg.content) ? msg.content : []) {
    if (b.type !== 'tool_use') continue;
    const name = b.name || '';
    const inp = b.input || {};
    if (name === 'Skill' && inp.skill) bump(agg, `skill:${String(inp.skill).replace(/^\//, '')}`, ts);
    else if ((name === 'Task' || name === 'Agent') && inp.subagent_type) bump(agg, `agent:${inp.subagent_type}`, ts);
    else if (name === 'SlashCommand' && inp.command) bump(agg, `command:${String(inp.command).replace(/^\//, '').split(/\s/)[0]}`, ts);
    if (name.startsWith('mcp__')) {
      const parts = name.split('__');
      bump(agg, `mcp:${parts[1]}`, ts);
      bump(agg, `tool:mcp ${parts[1]}`, ts);
    } else bump(agg, `tool:${name}`, ts);
  }
}

async function indexFile(file, prev, st) {
  // Append-only: resume from previous offset when the file only grew.
  const agg = prev && st.size >= prev.size && prev.offset <= st.size ? prev : emptyAgg();
  const seen = new Set(agg.lastMsgId ? [agg.lastMsgId] : []);
  const fh = await fsp.open(file, 'r');
  try {
    let pos = agg.offset; // first byte not yet consumed
    const buf = Buffer.allocUnsafe(CHUNK);
    let carry = Buffer.alloc(0); // bytes of an incomplete last line
    let lines = 0;
    // Split on the 0x0A byte, never on decoded text: a 1 MB boundary can cut a multi-byte character
    // in half, and 0x0A never occurs inside a UTF-8 sequence, so whole lines always decode cleanly.
    while (pos + carry.length < st.size) {
      const at = pos + carry.length;
      const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, st.size - at), at);
      if (!bytesRead) break;
      const chunk = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      const lastNl = chunk.lastIndexOf(0x0a);
      if (lastNl === -1) { carry = Buffer.from(chunk); continue; }
      for (const line of chunk.toString('utf8', 0, lastNl).split('\n')) { if (line) processLine(line, agg, seen); if (++lines % 2000 === 0) await tick(); }
      pos += lastNl + 1;
      carry = Buffer.from(chunk.subarray(lastNl + 1));
    }
    agg.offset = pos;
  } finally { await fh.close(); }
  agg.size = st.size; agg.mtime = st.mtimeMs;
  return agg;
}

function merge(files) {
  const out = { ready: true, files: 0, sessions: 0, tok: { in: 0, out: 0, cr: 0, cw: 0 }, byModel: {}, byDay: {}, byProject: {}, byItem: {}, first: 0, last: 0 };
  const sessions = new Set();
  for (const a of Object.values(files)) {
    if (!a.msgs && !Object.keys(a.items).length) continue;
    out.files++;
    if (a.sid) sessions.add(a.sid);
    for (const k in a.tok) out.tok[k] += a.tok[k];
    if (a.first && (!out.first || a.first < out.first)) out.first = a.first;
    if (a.last > out.last) out.last = a.last;
    for (const [m, v] of Object.entries(a.models)) {
      const t = out.byModel[m] || (out.byModel[m] = { in: 0, out: 0, cr: 0, cw: 0, n: 0 });
      for (const k in v) t[k] += v[k];
    }
    for (const [d, v] of Object.entries(a.days)) {
      const t = out.byDay[d] || (out.byDay[d] = { in: 0, out: 0, cr: 0, cw: 0 });
      for (const k in v) t[k] += v[k];
    }
    const proj = a.project || 'sconosciuto';
    const p = out.byProject[proj] || (out.byProject[proj] = { tok: 0, sessions: new Set(), last: 0 });
    p.tok += a.tok.in + a.tok.out + a.tok.cr + a.tok.cw; if (a.sid) p.sessions.add(a.sid); if (a.last > p.last) p.last = a.last;
    for (const [k, v] of Object.entries(a.items)) {
      const t = out.byItem[k] || (out.byItem[k] = { n: 0, last: 0, sessions: 0, projects: new Set() });
      t.n += v.n; t.sessions++; if (v.last > t.last) t.last = v.last; t.projects.add(proj);
    }
  }
  out.sessions = sessions.size;
  for (const p of Object.values(out.byProject)) p.sessions = p.sessions.size;
  for (const v of Object.values(out.byItem)) { v.projects = [...v.projects].slice(0, 12); }
  return out;
}

/** Run (or join) an incremental indexing pass. onProgress(done, total). */
export function indexUsage(onProgress) {
  if (running) return running;
  running = (async () => {
    const t0 = Date.now();
    await loadCache();
    const files = await findTranscripts(path.join(claudeDir(), 'projects'));
    const live = new Set(files);
    for (const f of Object.keys(cache.files)) if (!live.has(f)) delete cache.files[f];
    let done = 0; let changed = 0;
    for (const f of files) {
      const st = await fsp.stat(f).catch(() => null);
      if (!st) continue;
      const prev = cache.files[f];
      if (!prev || prev.size !== st.size || prev.mtime !== st.mtimeMs) {
        try { cache.files[f] = await indexFile(f, prev, st); changed++; } catch { /* unreadable: skip */ }
      }
      if (++done % 25 === 0) { onProgress?.(done, files.length); await tick(); }
    }
    if (changed) await saveCache().catch(() => {});
    merged = merge(cache.files);
    merged.indexedAt = Date.now(); merged.ms = Date.now() - t0; merged.changed = changed;
    // Free per-file detail from RAM: the merged view is all the UI needs. The disk cache stays.
    cache = null;
    onProgress?.(files.length, files.length);
    return merged;
  })().finally(() => { running = null; });
  return running;
}

export const getUsage = () => merged || { ready: false };
export const isIndexing = () => !!running;
