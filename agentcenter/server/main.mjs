#!/usr/bin/env node
// AgentCenter — agent control center. Local server + UI, zero dependencies.
// Lifecycle: the process lives only while a window is open. Close the window -> it exits.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { claudeDir, norm, envOpt, APP, IS_WIN } from './util.mjs';
import { scanAll, resolveEnv } from './scan.mjs';
import { runHealth } from './health.mjs';
import { indexUsage, getUsage, isIndexing } from './usage.mjs';
import { readFileChecked, writeFileSafe, targetPath, openExternal, validate } from './writer.mjs';
import { aiDraft, template, which } from './ai.mjs';
import { loadConfig, saveConfig } from './config.mjs';
import { openWindow } from './window.mjs';
import { chatTurn, extractPlan, stopJob } from './chat.mjs';
import { preparePlan, applyPlan, undoPlan } from './plan.mjs';

const VERSION = '0.2.0';
const APP_ID = 'agentcenter';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI = path.join(ROOT, 'ui');
const argv = process.argv.slice(2);
const flag = (f) => argv.includes(f);
const opt = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
const PORT = Number(opt('--port', envOpt('PORT') || 47821));
const STAY = flag('--stay');                 // never auto-exit (dev)
const NO_WINDOW = flag('--no-window');       // don't open a window (dev / tests)
const GRACE_MS = Number(opt('--grace', 4000)); // survive page reloads
const FIRST_CLIENT_MS = 60000;

const log = (...a) => { if (!flag('--quiet')) console.log(new Date().toISOString().slice(11, 19), ...a); };

// ------------------------------------------------------------------ state
let inv = null; let health = null; let scanning = null; let lastScanAt = 0;
const clients = new Set();

async function rescan(reason = 'manuale') {
  if (scanning) return scanning;
  scanning = (async () => {
    const cfg = await loadConfig();
    inv = await scanAll();
    health = runHealth(inv, getUsage(), cfg);
    lastScanAt = Date.now();
    log(`scan (${reason}): ${inv.items.length} elementi in ${inv.ms} ms`);
    broadcast('inventory', { scannedAt: inv.scannedAt, count: inv.items.length, ms: inv.ms, reason });
    resetWatchers();
  })().finally(() => { scanning = null; });
  return scanning;
}
async function ensureInv() { if (!inv) await rescan('avvio'); return inv; }
/** Fire-and-forget variant: a failing background scan must be logged, never crash the process. */
const rescanSoon = (reason) => rescan(reason).catch((e) => log(`scan (${reason}) fallita: ${e.stack || e}`));

async function refreshUsage() {
  if (isIndexing()) return;
  try { await refreshUsageNow(); } catch (e) { log(`usage fallito: ${e.stack || e}`); }
}
async function refreshUsageNow() {
  let lastSent = 0;
  const u = await indexUsage((done, total) => {
    if (Date.now() - lastSent > 250 || done === total) { lastSent = Date.now(); broadcast('usage-progress', { done, total }); }
  });
  if (inv) health = runHealth(inv, u, await loadConfig());
  log(`usage: ${u.files} transcript, ${u.changed} aggiornati, ${u.ms} ms`);
  broadcast('usage', { indexedAt: u.indexedAt });
}

// ------------------------------------------------------------------ watchers (cheap, native)
let watchers = []; let wTimer = null;
const IGNORE = /^(projects|todos|shell-snapshots|statsig|debug|file-history|session-env|telemetry|ide|plans|logs|cache)([\\/]|$)/;
function resetWatchers() {
  for (const w of watchers) try { w.close(); } catch {}
  watchers = [];
  const kick = () => { clearTimeout(wTimer); wTimer = setTimeout(() => rescanSoon('file cambiati'), 500); };
  const watch = (dir, recursive, filter) => {
    try {
      const w = fs.watch(dir, { recursive, persistent: false }, (_e, f) => { if (!filter || filter(String(f || ''))) kick(); });
      w.on('error', () => {}); watchers.push(w);
    } catch { /* missing dir */ }
  };
  watch(claudeDir(), true, (f) => !IGNORE.test(f) || /[\\/]memory[\\/]/.test(f));
  for (const e of inv?.envs || []) {
    if (!e.path || !e.registered) continue;
    watch(path.join(e.path, '.claude'), true);
    watch(e.path, false, (f) => /^(CLAUDE(\.local)?\.md|AGENTS\.md|\.mcp\.json)$/.test(f));
  }
}

// ------------------------------------------------------------------ lifecycle
let exitTimer = null; let everConnected = false;
function scheduleExit(ms, why) {
  if (STAY) return;
  clearTimeout(exitTimer);
  exitTimer = setTimeout(() => { if (clients.size === 0) shutdown(why); }, ms);
}
function shutdown(why) {
  log(`spegnimento: ${why}`);
  broadcast('bye', { why });
  for (const w of watchers) try { w.close(); } catch {}
  server.close(); setTimeout(() => process.exit(0), 150).unref();
}

function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) { try { c.write(msg); } catch { /* closing */ } }
}
const memInfo = () => { const m = process.memoryUsage(); return { rss: m.rss, heap: m.heapUsed }; };
setInterval(() => { if (clients.size) broadcast('mem', memInfo()); }, 15000).unref();

// ------------------------------------------------------------------ http
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };

function send(res, code, body, type = 'application/json; charset=utf-8') {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(data);
}
const readBody = (req) => new Promise((res, rej) => {
  let b = ''; req.on('data', (d) => { b += d; if (b.length > 5e6) { rej(new Error('troppo grande')); req.destroy(); } });
  req.on('end', () => { try { res(b ? JSON.parse(b) : {}); } catch (e) { rej(e); } });
});

function publicInv() {
  const { settings, ...rest } = inv;
  return rest;
}

const routes = {
  'GET /api/ping': async () => ({ app: APP_ID, version: VERSION }),
  'GET /api/sys': async () => ({ awsRefresh: inv?.settings?.user?.awsAuthRefresh || inv?.settings?.user?.env?.awsAuthRefresh || null, version: VERSION, node: process.version, pid: process.pid, uptime: process.uptime(), mem: memInfo(), claudeCli: !!(await which('claude')), stay: STAY, grace: GRACE_MS, platform: process.platform }),
  'GET /api/inventory': async () => { await ensureInv(); return publicInv(); },
  'GET /api/health': async () => { await ensureInv(); return health; },
  'GET /api/env': async (q) => { await ensureInv(); return resolveEnv(inv, q.get('id') || 'user'); },
  'GET /api/usage': async () => { const u = getUsage(); return { ...u, indexing: isIndexing() }; },
  'POST /api/usage/refresh': async () => { refreshUsage(); return { started: true }; },
  'POST /api/rescan': async () => { await rescan('manuale'); return { ok: true, ms: inv.ms }; },
  'GET /api/file': async (q) => { await ensureInv(); return readFileChecked(inv, q.get('path')); },
  'POST /api/validate': async (_q, b) => validate(b.path || '', b.content || '', b.kind),
  'POST /api/write': async (_q, b) => { await ensureInv(); const r = await writeFileSafe(inv, b); rescanSoon('salvataggio'); return r; },
  'POST /api/target': async (_q, b) => { await ensureInv(); return { path: targetPath(inv, b) }; },
  'POST /api/open': async (_q, b) => { await ensureInv(); return { ok: await openExternal(inv, b.path, !!b.reveal) }; },
  'POST /api/ai/draft': async (_q, b) => {
    if (b.dryRun) return { ok: false, reason: 'template', fallback: template(b.kind, b.name, b.request) };
    const r = await aiDraft(b);
    if (!r.ok && !b.current) r.fallback = template(b.kind, b.name, b.request);
    return r;
  },
  'GET /api/config': async () => loadConfig(),
  'POST /api/config/repos': async (_q, b) => {
    const cfg = await loadConfig();
    let repos = cfg.repos.map(norm);
    if (b.add) { const p = norm(b.add); if (!fs.existsSync(p)) throw Object.assign(new Error('Cartella non trovata'), { code: 404 }); if (!repos.includes(p)) repos.push(p); }
    if (b.remove) repos = repos.filter((r) => r.toLowerCase() !== norm(b.remove).toLowerCase());
    await saveConfig({ repos }); await rescan('repo registrati'); return { repos };
  },
  'POST /api/plugin': async (_q, b) => {
    if (!['enable', 'disable', 'update'].includes(b.action) || !/^[\w.-]+(@[\w.-]+)?$/.test(b.key || '')) throw Object.assign(new Error('Azione non valida'), { code: 422 });
    if (!(await which('claude'))) throw Object.assign(new Error('CLI claude non trovata nel PATH'), { code: 424 });
    const out = await new Promise((res) => {
      const c = spawn('claude', ['plugin', b.action, b.key], { shell: IS_WIN, windowsHide: true });
      let o = ''; c.stdout.on('data', (d) => { o += d; }); c.stderr.on('data', (d) => { o += d; });
      c.on('close', (code) => res({ code, output: o.trim().slice(0, 2000) })); c.on('error', (e) => res({ code: -1, output: e.message }));
    });
    await rescan('plugin'); return out;
  },
  // ---- Claude view: conversation (read-only Claude) + change plans the user approves
  'POST /api/chat': async (_q, b) => {
    await ensureInv();
    const jobId = /^[\w-]{1,40}$/.test(b.jobId || '') ? b.jobId : null;
    const step = (text) => broadcast('chat-step', { jobId, text });
    const ask = (sid) => chatTurn({ inv, health, usage: getUsage(), envId: b.envId, message: String(b.message || '').slice(0, 20000), sid, history: b.history, attached: b.attached, jobId }, step);
    let r = await ask(b.sid || null);
    if (!r.ok && r.reason === 'resume-failed') { step("La sessione precedente non c'è più: riparto"); r = await ask(null); }
    if (!r.ok) return r;
    const { text, changes, planError } = extractPlan(r.answer);
    const plan = changes?.length ? await preparePlan(inv, changes) : null;
    return { ok: true, sid: r.sid, text, plan, planError, cost: r.cost, turns: r.turns };
  },
  'POST /api/chat/stop': async (_q, b) => ({ stopped: stopJob(b.jobId) }),
  'POST /api/plan/prepare': async (_q, b) => { await ensureInv(); return { plan: await preparePlan(inv, b.changes) }; },
  'POST /api/plan/apply': async (_q, b) => {
    await ensureInv();
    const r = await applyPlan(inv, b.changes);
    log(`piano ${r.id}: ${r.done}/${r.total}${r.error ? `, fermo: ${r.error}` : ''}`);
    await rescan('piano applicato').catch(() => {});
    return r;
  },
  'POST /api/plan/undo': async (_q, b) => { const r = await undoPlan(b.id); await rescan('piano annullato').catch(() => {}); return r; },
  'POST /api/quit': async () => { setTimeout(() => shutdown('richiesta utente'), 50); return { ok: true }; },
};

const server = http.createServer(async (req, res) => {
  // Only answer to ourselves: blocks DNS-rebinding and cross-site writes.
  const host = (req.headers.host || '').split(':')[0];
  if (!['127.0.0.1', 'localhost'].includes(host)) return send(res, 403, { error: 'host non permesso' });
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(`event: hello\ndata: ${JSON.stringify({ version: VERSION, mem: memInfo() })}\n\n`);
    clients.add(res); everConnected = true; clearTimeout(exitTimer);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); if (clients.size === 0) scheduleExit(GRACE_MS, 'finestra chiusa'); });
    // a window became active: refresh cheaply if stale
    if (inv && Date.now() - lastScanAt > 10000) rescanSoon('finestra riaperta');
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    const key = `${req.method} ${url.pathname}`;
    const h = routes[key];
    if (!h) return send(res, 404, { error: 'non trovato' });
    if (req.method !== 'GET' && req.headers['x-agentcenter'] !== '1') return send(res, 403, { error: 'header mancante' });
    try {
      const body = req.method === 'POST' ? await readBody(req) : null;
      send(res, 200, await h(url.searchParams, body));
    } catch (e) {
      send(res, e.code && Number.isInteger(e.code) ? e.code : 500, { error: e.message, validation: e.validation });
    }
    return;
  }

  // static UI
  let p; try { p = decodeURIComponent(url.pathname); } catch { return send(res, 400, 'URL non valido', 'text/plain'); }
  if (p === '/' || !path.extname(p)) p = '/index.html';
  const file = path.resolve(UI, '.' + path.posix.normalize(p.replace(/\\/g, '/')));
  if (!file.startsWith(UI + path.sep)) return send(res, 403, 'no', 'text/plain');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'non trovato', 'text/plain');
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  });
});

async function alreadyRunning() {
  return new Promise((res) => {
    const r = http.get({ host: '127.0.0.1', port: PORT, path: '/api/ping', timeout: 600 }, (resp) => {
      let b = ''; resp.on('data', (d) => { b += d; }); resp.on('end', () => { try { res(JSON.parse(b).app === APP_ID); } catch { res(false); } });
    });
    r.on('error', () => res(false)); r.on('timeout', () => { r.destroy(); res(false); });
  });
}

server.on('error', async (e) => {
  if (e.code === 'EADDRINUSE') {
    if (await alreadyRunning()) {
      log(`${APP} è già aperto: porto in primo piano una finestra`);
      if (!NO_WINDOW) openWindow(`http://127.0.0.1:${PORT}/`);
      setTimeout(() => process.exit(0), 300);
    } else { console.error(`La porta ${PORT} è occupata da un altro programma. Usa --port <n>.`); process.exit(1); }
  } else { console.error(e); process.exit(1); }
});

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${PORT}/`;
  log(`${APP} ${VERSION} su ${url} (claude dir: ${claudeDir()})`);
  rescan('avvio').catch((e) => log(`scan iniziale fallita: ${e.stack || e}`)).then(() => setTimeout(refreshUsage, 400));
  if (!NO_WINDOW) {
    openWindow(url, () => { if (clients.size === 0) scheduleExit(800, 'finestra chiusa'); });
  }
  if (!STAY) setTimeout(() => { if (!everConnected) shutdown('nessuna finestra collegata'); }, FIRST_CLIENT_MS).unref();
});

process.on('SIGINT', () => shutdown('Ctrl+C'));
process.on('unhandledRejection', (e) => log(`errore non gestito: ${e?.stack || e}`));
process.on('SIGTERM', () => shutdown('SIGTERM'));
