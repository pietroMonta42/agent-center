// Change plans: what the Claude view proposes and the user approves. A plan is a list of
// create / modify / delete / cli steps. Nothing here trusts the model: every step is re-checked
// against the managed roots, applied in order with one shared backup, and recorded in a manifest
// so the whole batch can be undone.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { claudeDir, claudeJson, dataDir, envOpt, readText, readJson, hash, norm, tilde, HOME, IS_WIN } from './util.mjs';
import { allowedRoots, inside, validate } from './writer.mjs';
import { which } from './ai.mjs';
import { expandFlowOps } from './flows.mjs';

const fail = (msg, code = 422) => Object.assign(new Error(msg), { code });
const SAFE_ARG = /^[\w@.:\/\\-]+$/; // inert for cmd.exe: `claude` is a .cmd shim on Windows
const MAX_DELETE_FILES = 300;

export const expandHome = (p) => norm(String(p || '').replace(/^~(?=$|[\\/])/, HOME));
const isCache = (p) => /\/plugins\/cache(\/|$)/i.test(p);
const isClaudeJson = (p) => norm(p).toLowerCase() === norm(claudeJson()).toLowerCase();

/** Kind used by validate(), from the conventional location of the file. */
export function kindOf(p) {
  if (/\/skills\/[^/]+\/SKILL\.md$/i.test(p)) return 'skill';
  if (/\/agents\/[^/]+\.md$/i.test(p)) return 'agent';
  if (/\/commands\/.+\.md$/i.test(p)) return 'command';
  return null;
}

/** Folders that must never go away as a whole, even though they sit inside a managed root. */
function protectedDir(p, inv) {
  const n = norm(p).toLowerCase();
  const cd = norm(claudeDir()).toLowerCase();
  const keep = [cd, ...['skills', 'agents', 'commands', 'plugins', 'projects', 'hooks'].map((d) => `${cd}/${d}`)];
  for (const e of inv.envs) if (e.path) { const r = norm(e.path).toLowerCase(); keep.push(r, `${r}/.claude`, `${r}/.git`, ...['skills', 'agents', 'commands'].map((d) => `${r}/.claude/${d}`)); }
  for (const m of inv.marketplaces) if (m.location) keep.push(m.location.toLowerCase());
  return keep.includes(n);
}

async function listFiles(dir, out = []) {
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) await listFiles(f, out); else out.push(f);
    if (out.length > MAX_DELETE_FILES) break;
  }
  return out;
}

function checkCli(step, inv) {
  const a = step.args;
  if (!Array.isArray(a) || !a.length || !a.every((x) => typeof x === 'string' && SAFE_ARG.test(x))) throw fail('Comando non valido: solo argomenti semplici, senza spazi o caratteri speciali');
  const scopeOk = (i) => i < 0 || ['user', 'project', 'local'].includes(a[i + 1]);
  const si = Math.max(a.indexOf('-s'), a.indexOf('--scope'));
  if (a[0] === 'mcp') { if (a[1] !== 'remove' || !a[2] || a.length > 5 || !scopeOk(si)) throw fail('Per gli MCP è ammesso solo: mcp remove <nome> [-s scope]'); }
  else if (a[0] === 'plugin') { if (!['install', 'uninstall', 'enable', 'disable', 'update'].includes(a[1]) || !a[2] || a.length > 5 || !scopeOk(si)) throw fail('Per i plugin sono ammessi: install, uninstall, enable, disable, update <plugin> [--scope s]'); }
  else throw fail('Sono ammessi solo i comandi claude mcp e claude plugin');
  if (step.cwd) {
    const c = expandHome(step.cwd);
    if (!inv.envs.some((e) => e.path && norm(e.path).toLowerCase() === c.toLowerCase())) throw fail('La cartella del comando deve essere un repo noto');
    return { args: a, cwd: c };
  }
  return { args: a, cwd: null };
}

/**
 * Validate a plan proposed by the model and enrich every step with what the UI needs to show
 * a real diff: the current content and its hash. Invalid steps are kept, with `error`, so the
 * user sees what was refused and why.
 */
export async function preparePlan(inv, changes) {
  if (!Array.isArray(changes)) throw fail('Il piano deve essere un elenco di modifiche');
  changes = await expandFlowOps(inv, changes);
  const roots = allowedRoots(inv);
  const out = [];
  for (const raw of changes.slice(0, 60)) {
    const s = { op: raw?.op, reason: String(raw?.reason || '').slice(0, 300) };
    if (typeof raw?.flow === 'string') s.flow = raw.flow;
    if (raw?.error) { s.path = raw.path ? expandHome(raw.path) : null; s.display = s.path ? tilde(s.path) : raw.op; s.error = String(raw.error); out.push(s); continue; }
    // keep what was asked for, so a refused step can still be shown
    if (s.op === 'cli') s.args = (Array.isArray(raw.args) ? raw.args : []).map((x) => String(x).slice(0, 80)).slice(0, 8);
    try {
      if (s.op === 'cli') { Object.assign(s, checkCli(raw, inv)); out.push(s); continue; }
      if (!['create', 'modify', 'delete'].includes(s.op)) throw fail(`Operazione sconosciuta: ${s.op}`);
      s.path = expandHome(raw.path);
      s.display = tilde(s.path);
      if (!raw.path || !path.isAbsolute(s.path)) throw fail('Serve un percorso assoluto');
      if (!inside(s.path, roots)) throw fail('Percorso fuori dalle cartelle gestite');
      if (isClaudeJson(s.path)) throw fail('~/.claude.json lo riscrive Claude Code: per gli MCP usa claude mcp remove');
      if (isCache(s.path)) throw fail('È nella cache dei plugin: usa claude plugin uninstall o modifica il plugin nel marketplace');
      const st = await fsp.stat(s.path).catch(() => null);
      if (s.op === 'delete') {
        if (!st) throw fail('Non esiste');
        if (st.isDirectory()) {
          if (protectedDir(s.path, inv)) throw fail('Questa cartella non si elimina per intero');
          const files = await listFiles(s.path);
          if (files.length > MAX_DELETE_FILES) throw fail(`Troppi file (oltre ${MAX_DELETE_FILES})`);
          s.dir = true; s.files = files.map((f) => path.relative(s.path, f).split(path.sep).join('/'));
        } else s.dir = false;
      } else {
        if (typeof raw.content !== 'string') throw fail('Manca il contenuto del file');
        s.content = raw.content.endsWith('\n') ? raw.content : raw.content + '\n';
        if (s.op === 'create' && st) { s.op = 'modify'; } // the model thought it was new: show it as a change
        if (s.op === 'modify') {
          if (!st || !st.isFile()) throw fail('Il file da modificare non esiste');
          s.current = await readText(s.path); s.baseHash = hash(s.current);
          if (s.current === s.content) throw fail('Nessuna differenza con il file attuale');
        }
        s.kind = kindOf(s.path);
        const v = validate(s.path, s.content, s.kind);
        s.warnings = v.warnings;
        if (v.errors.length) throw fail(v.errors.join('; '));
      }
    } catch (e) { s.error = e.message; }
    out.push(s);
  }
  return out;
}

// ------------------------------------------------------------------ apply / undo
const runClaude = (args, cwd) => new Promise((res) => {
  // With a test config (AGENTCENTER_CLAUDE_DIR) the CLI must act on that one, never on the real ~/.claude.
  const env = envOpt('CLAUDE_DIR') ? { ...process.env, CLAUDE_CONFIG_DIR: claudeDir() } : process.env;
  const c = spawn('claude', args, { shell: IS_WIN, windowsHide: true, cwd: cwd || HOME, env });
  let o = ''; c.stdout.on('data', (d) => { o += d; }); c.stderr.on('data', (d) => { o += d; });
  c.on('close', (code) => res({ code, output: o.trim().slice(0, 2000) })); c.on('error', (e) => res({ code: -1, output: e.message }));
});
const mangle = (p) => norm(p).replace(/^([A-Za-z]):/, '$1').replace(/^\//, '');
const inverseCli = (args) => {
  const [g, v, ...rest] = args;
  if (g !== 'plugin') return null;
  const inv = { install: 'uninstall', uninstall: 'install', enable: 'disable', disable: 'enable' }[v];
  return inv ? [g, inv, ...rest] : null;
};

/** Apply steps in order. Stops at the first failure; what was done stays recorded for undo. */
export async function applyPlan(inv, changes) {
  changes = await expandFlowOps(inv, changes); // so that changes[i] lines up with steps[i]
  const steps = await preparePlan(inv, changes);
  const bad = steps.find((s) => s.error);
  if (bad) throw fail(`${bad.display || bad.args?.join(' ')}: ${bad.error}`);
  // stale check: the user reviewed a diff against a precise version of each file
  for (const [i, s] of steps.entries()) {
    if (s.op === 'modify' && changes[i].baseHash && changes[i].baseHash !== s.baseHash)
      throw fail(`${s.display} è cambiato dopo la proposta. Fai rileggere e riproporre.`, 409);
  }
  if (steps.some((s) => s.op === 'cli') && !(await which('claude'))) throw fail('CLI claude non trovata nel PATH', 424);

  const id = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19) + '-piano';
  const dir = path.join(dataDir(), 'backups', id);
  const files = path.join(dir, 'files');
  await fsp.mkdir(files, { recursive: true });
  const manifest = { id, at: Date.now(), steps: [] };
  const save = () => fsp.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const results = [];
  let error = null;
  for (const s of steps) {
    const rec = { op: s.op, path: s.path || null };
    try {
      if (s.op === 'create') {
        await fsp.mkdir(path.dirname(s.path), { recursive: true });
        await fsp.writeFile(s.path, s.content, { flag: 'wx' });
        rec.hash = hash(s.content);
      } else if (s.op === 'modify') {
        rec.backup = mangle(s.path);
        await fsp.mkdir(path.dirname(path.join(files, rec.backup)), { recursive: true });
        await fsp.writeFile(path.join(files, rec.backup), s.current);
        const tmp = s.path + '.agentcenter-tmp';
        await fsp.writeFile(tmp, s.content);
        try { await fsp.rename(tmp, s.path); } catch (e) { await fsp.rm(tmp, { force: true }); throw e; }
        rec.hash = hash(s.content);
      } else if (s.op === 'delete') {
        rec.backup = mangle(s.path); rec.dir = s.dir;
        await fsp.mkdir(path.dirname(path.join(files, rec.backup)), { recursive: true });
        await fsp.cp(s.path, path.join(files, rec.backup), { recursive: true });
        await fsp.rm(s.path, { recursive: true, force: true });
      } else if (s.op === 'cli') {
        rec.args = s.args; rec.cwd = s.cwd;
        if (s.args[0] === 'mcp') {
          // `mcp remove` edits ~/.claude.json (user/local scope) or the repo's .mcp.json:
          // keep both, so undo can put back exactly that one server.
          rec.claudeJson = 'claude.json';
          await fsp.copyFile(claudeJson(), path.join(files, rec.claudeJson)).catch(() => { rec.claudeJson = null; });
          if (s.cwd && fs.existsSync(path.join(s.cwd, '.mcp.json'))) { rec.mcpJson = mangle(path.join(s.cwd, '.mcp.json')); await fsp.mkdir(path.dirname(path.join(files, rec.mcpJson)), { recursive: true }); await fsp.copyFile(path.join(s.cwd, '.mcp.json'), path.join(files, rec.mcpJson)); }
        }
        const r = await runClaude(s.args, s.cwd);
        rec.output = r.output;
        if (r.code !== 0) throw fail(`claude ${s.args.join(' ')}: ${r.output || `uscita ${r.code}`}`, 502);
      }
      rec.done = true;
      manifest.steps.push(rec); results.push({ ...rec, ok: true });
      await save();
    } catch (e) {
      error = e.message;
      results.push({ ...rec, ok: false, error: e.message });
      break;
    }
  }
  await save();
  return { id, backupDir: norm(dir), results, done: manifest.steps.length, total: steps.length, error };
}

/** Undo a batch in reverse order. Files changed again since are left alone and reported. */
export async function undoPlan(id) {
  if (!/^[\w-]+-piano$/.test(String(id || ''))) throw fail('Piano sconosciuto', 404);
  const dir = path.join(dataDir(), 'backups', id);
  const m = await readJson(path.join(dir, 'manifest.json'));
  if (!m.ok) throw fail('Backup del piano non trovato', 404);
  const files = path.join(dir, 'files');
  const out = [];
  for (const s of [...m.data.steps].reverse()) {
    if (s.undone) continue;
    const label = s.path ? tilde(s.path) : `claude ${s.args.join(' ')}`;
    try {
      if (s.op === 'create') {
        const cur = await readText(s.path);
        if (cur != null && hash(cur) !== s.hash) throw new Error('modificato dopo, lo lascio');
        await fsp.rm(s.path, { force: true });
      } else if (s.op === 'modify') {
        const cur = await readText(s.path);
        if (cur != null && hash(cur) !== s.hash) throw new Error('modificato dopo, lo lascio');
        await fsp.copyFile(path.join(files, s.backup), s.path);
      } else if (s.op === 'delete') {
        if (fs.existsSync(s.path)) throw new Error('esiste di nuovo, lo lascio');
        await fsp.cp(path.join(files, s.backup), s.path, { recursive: true });
      } else if (s.op === 'cli') {
        if (s.args[0] === 'mcp') await restoreMcp(s, files);
        else {
          const back = inverseCli(s.args);
          if (!back) throw new Error('non si può annullare in automatico');
          const r = await runClaude(back, s.cwd);
          if (r.code !== 0) throw new Error(r.output || `uscita ${r.code}`);
        }
      }
      s.undone = true; out.push({ label, ok: true });
    } catch (e) { out.push({ label, ok: false, error: e.message }); }
  }
  await fsp.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(m.data, null, 2));
  return { results: out, ok: out.every((r) => r.ok) };
}

/** Put back one MCP server that `claude mcp remove` took out, without touching anything else. */
async function restoreMcp(s, files) {
  const name = s.args[2];
  if (s.mcpJson) {
    const old = JSON.parse(await fsp.readFile(path.join(files, s.mcpJson), 'utf8'));
    const p = path.join(s.cwd, '.mcp.json');
    const cur = (await readJson(p)).data || {};
    if (old.mcpServers?.[name] && !cur.mcpServers?.[name]) {
      cur.mcpServers = { ...(cur.mcpServers || {}), [name]: old.mcpServers[name] };
      await fsp.writeFile(p, JSON.stringify(cur, null, 2) + '\n');
      return;
    }
  }
  if (!s.claudeJson) throw new Error('nessun backup di ~/.claude.json');
  const old = JSON.parse(await fsp.readFile(path.join(files, s.claudeJson), 'utf8'));
  const cur = JSON.parse(await fsp.readFile(claudeJson(), 'utf8'));
  const keyOf = (obj) => Object.keys(obj.projects || {}).find((k) => s.cwd && norm(k).toLowerCase() === s.cwd.toLowerCase());
  let restored = false;
  if (old.mcpServers?.[name] && !cur.mcpServers?.[name]) { cur.mcpServers = { ...(cur.mcpServers || {}), [name]: old.mcpServers[name] }; restored = true; }
  const ok = keyOf(old); const ck = keyOf(cur);
  if (!restored && ok && ck && old.projects[ok].mcpServers?.[name] && !cur.projects[ck].mcpServers?.[name]) {
    cur.projects[ck].mcpServers = { ...(cur.projects[ck].mcpServers || {}), [name]: old.projects[ok].mcpServers[name] }; restored = true;
  }
  if (!restored) throw new Error('server MCP non trovato nel backup');
  const tmp = claudeJson() + '.agentcenter-tmp';
  await fsp.writeFile(tmp, JSON.stringify(cur, null, 2));
  await fsp.rename(tmp, claudeJson());
}
