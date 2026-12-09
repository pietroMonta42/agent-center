// Small helpers shared by the server. Node built-ins only.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const HOME = os.homedir();
export const IS_WIN = process.platform === 'win32';

export const APP = 'AgentCenter';

/** AGENTCENTER_<name>, falling back to the old QUADRO_<name> so existing setups keep working. */
export const envOpt = (name) => process.env[`AGENTCENTER_${name}`] || process.env[`QUADRO_${name}`] || '';

/** Where Claude Code keeps its user config. Overridable for tests. */
export function claudeDir() {
  return envOpt('CLAUDE_DIR') || process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
}
/** ~/.claude.json (MCP servers, known projects). */
export function claudeJson() {
  return envOpt('CLAUDE_JSON') || path.join(path.dirname(claudeDir()), '.claude.json');
}

let dataDirCache = null;
/** AgentCenter's own data dir (cache, backups, config). Never the source of truth. */
export function dataDir() {
  if (dataDirCache) return dataDirCache;
  let base = envOpt('DATA_DIR');
  if (!base) {
    const root = IS_WIN ? process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local') : path.join(HOME, '.local', 'share');
    base = path.join(root, IS_WIN ? APP : APP.toLowerCase());
    // One-time move from the old name: keeps registered repos, backups and the window profile
    // (where the saved flows live, in localStorage).
    const old = path.join(root, IS_WIN ? 'Quadro' : 'quadro');
    if (!fs.existsSync(base) && fs.existsSync(old)) { try { fs.renameSync(old, base); } catch { /* in use: start fresh */ } }
  }
  fs.mkdirSync(base, { recursive: true });
  return (dataDirCache = base);
}

export async function exists(p) { try { await fsp.access(p); return true; } catch { return false; } }
export async function isDir(p) { try { return (await fsp.stat(p)).isDirectory(); } catch { return false; } }
export async function readText(p) { try { return await fsp.readFile(p, 'utf8'); } catch { return null; } }
export async function readJson(p) {
  const t = await readText(p);
  if (t == null) return { ok: false, missing: true, data: null };
  try { return { ok: true, data: JSON.parse(t.replace(/^﻿/, '')) }; }
  catch (e) { return { ok: false, error: e.message, data: null }; }
}
export async function listDir(p) {
  try { return await fsp.readdir(p, { withFileTypes: true }); } catch { return []; }
}
/** Recursive .md files under dir (used for commands, which may be nested). */
export async function walkMd(dir, depth = 3, out = []) {
  if (depth < 0) return out;
  for (const e of await listDir(dir)) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walkMd(full, depth - 1, out);
    else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) out.push(full);
  }
  return out;
}

export const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
/** Rough token estimate: ~4 chars per token for mixed English/Italian/code. */
export const tokens = (s) => Math.ceil((s?.length || 0) / 4);
export const lineCount = (s) => (s ? s.split('\n').length : 0);
export const norm = (p) => path.resolve(p).replace(/\\/g, '/');
export const tilde = (p) => {
  const n = norm(p), h = norm(HOME);
  return n.toLowerCase().startsWith(h.toLowerCase()) ? '~' + n.slice(h.length) : n;
};

/** Yield to the event loop so long scans never freeze HTTP/SSE. */
export const tick = () => new Promise((r) => setImmediate(r));
