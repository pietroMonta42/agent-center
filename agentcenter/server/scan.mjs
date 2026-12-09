// Inventory scanner: reads the native files and builds a light, in-memory index.
// Bodies are NOT kept in memory: only metadata. The body is read on demand (GET /api/item).
import path from 'node:path';
import fsp from 'node:fs/promises';
import { claudeDir, claudeJson, readText, readJson, listDir, walkMd, isDir, exists,
  hash, tokens, lineCount, norm, tilde, IS_WIN } from './util.mjs';
import { parseDoc } from './frontmatter.mjs';
import { loadConfig } from './config.mjs';
import { scanFlows } from './flows.mjs';

const MANAGED = IS_WIN
  ? ['C:/Program Files/ClaudeCode/managed-settings.json', 'C:/ProgramData/ClaudeCode/managed-settings.json']
  : ['/Library/Application Support/ClaudeCode/managed-settings.json', '/etc/claude-code/managed-settings.json'];

const short = (s, n = 220) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, n) : '');

function mkItem(o) {
  const id = hash(`${o.kind}|${o.path}|${o.name}|${o.sub || ''}`);
  return { id, errors: [], meta: {}, startupTokens: 0, tokens: 0, lines: 0, ...o };
}

/** Markdown-with-frontmatter element (skill, agent, command, rule, memory). */
async function mdItem(file, kind, src, extra = {}) {
  const text = await readText(file);
  if (text == null) return null;
  const doc = parseDoc(text);
  const base = path.basename(file, '.md');
  let name = kind === 'skill' ? path.basename(path.dirname(file)) : base;
  if (kind === 'skill' || kind === 'agent') name = (typeof doc.meta.name === 'string' && doc.meta.name) || name;
  if (kind === 'command' && extra.cmdRoot) {
    name = path.relative(extra.cmdRoot, file).replace(/\\/g, '/').replace(/\.md$/i, '').replace(/\//g, ':');
  }
  const desc = short(doc.meta.description || (kind === 'rule' || kind === 'memory' ? doc.body.split('\n').find((l) => l.trim() && !l.startsWith('---')) : ''));
  const errors = [...doc.errors];
  if ((kind === 'skill' || kind === 'agent') && !doc.hasFrontmatter) errors.push('frontmatter mancante');
  if ((kind === 'skill' || kind === 'agent') && doc.hasFrontmatter && !doc.meta.description) errors.push('manca "description"');
  if (kind === 'skill' && doc.hasFrontmatter && !doc.meta.name) errors.push('manca "name"');
  const meta = {};
  for (const k of ['name', 'description', 'model', 'tools', 'allowed-tools', 'argument-hint', 'color', 'disable-model-invocation', 'version'])
    if (doc.meta[k] !== undefined) meta[k] = doc.meta[k];
  const full = tokens(text);
  let startup = 0;
  if (kind === 'skill' || kind === 'agent') startup = tokens(`${name}: ${doc.meta.description || ''}`) + 4;
  else if (kind === 'command') startup = doc.meta['disable-model-invocation'] ? 0 : tokens(`${name} ${doc.meta.description || ''}`);
  else if (kind === 'rule') startup = full;
  else if (kind === 'memory') startup = path.basename(file) === 'MEMORY.md' ? tokens(text.split('\n').slice(0, 200).join('\n')) : 0;
  let lintHits;
  if (kind === 'rule') {
    const re = /\b(indentazione|indent(ation)? with|punto e virgola|semicolons?|virgolette (singole|doppie)|single quotes|double quotes|trailing commas?|max(imum)? line length|lunghezza (massima )?(della )?riga|2 spazi|4 spazi|two spaces|four spaces|camelCase|snake_case)\b/gi;
    lintHits = [...new Set((doc.body.match(re) || []).map((s) => s.toLowerCase()))].slice(0, 4);
  }
  return mkItem({
    kind, name, description: desc, lintHits, path: norm(file), display: tilde(file), source: src,
    lines: lineCount(text), tokens: full, startupTokens: startup, hash: hash(text), meta, errors,
    mtime: (await fsp.stat(file).catch(() => null))?.mtimeMs || 0, ...extra.fields,
  });
}

async function scanMdSet(root, src, out, fields = {}) {
  // skills/<name>/SKILL.md
  for (const e of await listDir(path.join(root, 'skills'))) {
    if (!e.isDirectory()) continue;
    const f = path.join(root, 'skills', e.name, 'SKILL.md');
    if (await exists(f)) { const it = await mdItem(f, 'skill', src, { fields }); if (it) out.push(it); }
  }
  for (const f of await walkMd(path.join(root, 'agents'), 1)) {
    const it = await mdItem(f, 'agent', src, { fields }); if (it) out.push(it);
  }
  const cmdRoot = path.join(root, 'commands');
  for (const f of await walkMd(cmdRoot, 3)) {
    const it = await mdItem(f, 'command', src, { fields, cmdRoot }); if (it) out.push(it);
  }
}

function hookItems(hooksObj, file, src, out, fields = {}, pluginRoot = null) {
  if (!hooksObj || typeof hooksObj !== 'object') return;
  for (const [event, groups] of Object.entries(hooksObj)) {
    if (!Array.isArray(groups)) continue;
    groups.forEach((g, gi) => (g.hooks || []).forEach((h, hi) => {
      const cmd = h.command || h.prompt || h.url || '';
      const name = `${event}${g.matcher ? ` su ${g.matcher}` : ''}`;
      out.push(mkItem({
        kind: 'hook', name, sub: `${gi}.${hi}`, description: short(cmd, 160), path: norm(file), display: tilde(file),
        source: src, meta: { event, matcher: g.matcher || '*', type: h.type || 'command', timeout: h.timeout },
        extra: { command: cmd, pluginRoot }, hash: hash(cmd), ...fields,
      }));
    }));
  }
}

function mcpItems(servers, file, src, out, fields = {}, pluginRoot = null) {
  if (!servers || typeof servers !== 'object') return;
  for (const [name, cfg] of Object.entries(servers)) {
    const c = cfg || {};
    const line = c.url || [c.command, ...(c.args || [])].filter(Boolean).join(' ');
    out.push(mkItem({
      kind: 'mcp', name, description: short(line, 160), path: norm(file), display: tilde(file), source: src,
      meta: { type: c.type || (c.url ? 'http' : 'stdio') }, startupTokens: null,
      extra: { command: c.command, args: c.args || [], url: c.url, env: c.env || {}, headers: c.headers ? Object.keys(c.headers) : [], pluginRoot },
      hash: hash(JSON.stringify(c)), ...fields,
    }));
  }
}

async function scanSettings(file, src, out, fields) {
  const r = await readJson(file);
  if (r.missing) return null;
  if (!r.ok) {
    out.push(mkItem({ kind: 'config', name: path.basename(file), path: norm(file), display: tilde(file), source: src, errors: [`JSON non valido: ${r.error}`], ...fields }));
    return null;
  }
  hookItems(r.data.hooks, file, src, out, fields);
  if (r.data.mcpServers) mcpItems(r.data.mcpServers, file, src, out, fields);
  return r.data;
}

/** A plugin directory (installed cache or marketplace source). */
export async function scanPlugin(dir, src, out, fields = {}) {
  const man = await readJson(path.join(dir, '.claude-plugin', 'plugin.json'));
  const m = man.data || {};
  const roots = (v, def) => (v == null ? [def] : (Array.isArray(v) ? v : [v])).map((p) => path.resolve(dir, p));
  const f = { ...fields };
  // skills / agents / commands (default folders + custom paths from manifest)
  const tmp = [];
  await scanMdSet(dir, src, tmp, f);
  for (const r of [...(m.commands ? roots(m.commands) : [])]) {
    if (await isDir(r)) for (const file of await walkMd(r, 3)) { const it = await mdItem(file, 'command', src, { fields: f, cmdRoot: r }); if (it) tmp.push(it); }
    else if (r.endsWith('.md')) { const it = await mdItem(r, 'command', src, { fields: f }); if (it) tmp.push(it); }
  }
  for (const r of [...(m.agents ? roots(m.agents) : [])]) {
    if (await isDir(r)) for (const file of await walkMd(r, 1)) { const it = await mdItem(file, 'agent', src, { fields: f }); if (it) tmp.push(it); }
    else if (r.endsWith('.md')) { const it = await mdItem(r, 'agent', src, { fields: f }); if (it) tmp.push(it); }
  }
  // hooks
  const hookFiles = m.hooks && typeof m.hooks === 'string' ? [path.resolve(dir, m.hooks)] : [path.join(dir, 'hooks', 'hooks.json')];
  for (const hf of hookFiles) {
    const h = await readJson(hf);
    if (h.ok) hookItems(h.data.hooks || h.data, hf, src, tmp, f, dir);
    else if (!h.missing) tmp.push(mkItem({ kind: 'config', name: 'hooks.json', path: norm(hf), display: tilde(hf), source: src, errors: [`JSON non valido: ${h.error}`], ...f }));
  }
  if (m.hooks && typeof m.hooks === 'object') hookItems(m.hooks.hooks || m.hooks, path.join(dir, '.claude-plugin', 'plugin.json'), src, tmp, f, dir);
  // mcp
  const mcpFile = path.join(dir, '.mcp.json');
  const mj = await readJson(mcpFile);
  if (mj.ok) mcpItems(mj.data.mcpServers || mj.data, mcpFile, src, tmp, f, dir);
  if (m.mcpServers && typeof m.mcpServers === 'object') mcpItems(m.mcpServers, path.join(dir, '.claude-plugin', 'plugin.json'), src, tmp, f, dir);
  out.push(...tmp);
  return { manifest: m, manifestOk: man.ok, manifestMissing: man.missing, items: tmp.length, startupTokens: tmp.reduce((a, b) => a + (b.startupTokens || 0), 0) };
}

function parseInstalled(data) {
  // v1: { plugins: { "p@m": {installPath, version} } } · v2: { plugins: { "p@m": [ {scope, installPath, version, projectPath} ] } }
  const res = [];
  for (const [key, val] of Object.entries(data?.plugins || {})) {
    for (const v of Array.isArray(val) ? val : [val]) res.push({ key, ...v });
  }
  return res;
}

async function scanRepoFiles(repo, out) {
  const src = { type: 'repo', id: `repo:${norm(repo)}`, label: path.basename(repo) };
  const fields = { scope: 'project', repo: norm(repo) };
  const cl = path.join(repo, '.claude');
  await scanMdSet(cl, src, out, fields);
  for (const f of ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md', 'AGENTS.md']) {
    const full = path.join(repo, f);
    if (await exists(full)) {
      const it = await mdItem(full, 'rule', src, { fields: { ...fields, scope: f.includes('local') ? 'local' : 'project', target: f === 'AGENTS.md' ? 'agents-md' : 'claude' } });
      if (it) { if (f === 'AGENTS.md') it.startupTokens = 0; it.name = f; out.push(it); }
    }
  }
  const proj = await scanSettings(path.join(cl, 'settings.json'), src, out, fields);
  const local = await scanSettings(path.join(cl, 'settings.local.json'), src, out, { ...fields, scope: 'local' });
  const mcp = await readJson(path.join(repo, '.mcp.json'));
  if (mcp.ok) mcpItems(mcp.data.mcpServers || {}, path.join(repo, '.mcp.json'), src, out, fields);
  return { proj, local };
}

/**
 * Full scan. Returns { items, plugins, marketplaces, envs, settings, scannedAt, ms }.
 */
export async function scanAll() {
  const t0 = Date.now();
  const cd = claudeDir();
  const items = [];
  const cfg = await loadConfig();

  // ---- user level
  const userSrc = { type: 'user', id: 'user', label: 'Utente (~/.claude)' };
  const uf = { scope: 'user', repo: null };
  await scanMdSet(cd, userSrc, items, uf);
  const userClaude = path.join(cd, 'CLAUDE.md');
  if (await exists(userClaude)) { const it = await mdItem(userClaude, 'rule', userSrc, { fields: uf }); if (it) { it.name = 'CLAUDE.md'; items.push(it); } }
  const userSettings = (await scanSettings(path.join(cd, 'settings.json'), userSrc, items, uf)) || {};
  const userLocalSettings = (await scanSettings(path.join(cd, 'settings.local.json'), userSrc, items, uf)) || {};

  // ---- ~/.claude.json: user MCP + per-project local MCP + known projects
  const cj = await readJson(claudeJson());
  const cjd = cj.data || {};
  if (cjd.mcpServers) mcpItems(cjd.mcpServers, claudeJson(), userSrc, items, uf);

  // ---- managed
  let managed = null;
  for (const m of MANAGED) {
    if (await exists(m)) {
      const src = { type: 'managed', id: 'managed', label: 'Gestito (policy)' };
      managed = await scanSettings(m, src, items, { scope: 'managed', repo: null });
      break;
    }
  }

  // ---- memory (auto memory per project)
  const projectsDir = path.join(cd, 'projects');
  for (const p of await listDir(projectsDir)) {
    if (!p.isDirectory()) continue;
    const mdir = path.join(projectsDir, p.name, 'memory');
    if (!(await isDir(mdir))) continue;
    const src = { type: 'memory', id: `memory:${p.name}`, label: `Memory ${p.name.slice(-28)}` };
    for (const f of await walkMd(mdir, 1)) {
      const it = await mdItem(f, 'memory', src, { fields: { scope: 'memory', repo: null, projectSlug: p.name } });
      if (it) items.push(it);
    }
  }

  // ---- marketplaces
  const km = await readJson(path.join(cd, 'plugins', 'known_marketplaces.json'));
  const marketplaces = [];
  for (const [name, m] of Object.entries(km.data || {})) {
    const loc = m.installLocation || m.source?.path || null;
    const mp = await readJson(loc ? path.join(loc, '.claude-plugin', 'marketplace.json') : '');
    const src = m.source || {};
    const pinned = !!(src.ref || src.sha || src.commit);
    marketplaces.push({
      name, location: loc ? norm(loc) : null, display: loc ? tilde(loc) : null, sourceType: src.source || 'n/d',
      sourceRef: src.repo || src.url || src.path || '', pinned, lastUpdated: m.lastUpdated || null,
      owner: mp.data?.owner?.name || null, available: (mp.data?.plugins || []).map((p) => ({
        name: p.name, description: short(p.description, 200), version: p.version || null, category: p.category || null,
        source: typeof p.source === 'string' ? p.source : (p.source?.source || 'n/d'),
      })),
      trust: cfg.trust?.[name] || (name === 'claude-plugins-official' || name.startsWith('anthropic') ? 'ufficiale' : src.source === 'directory' ? 'personale' : 'terze parti'),
    });
  }

  // ---- installed plugins
  const inst = await readJson(path.join(cd, 'plugins', 'installed_plugins.json'));
  const plugins = [];
  for (const p of parseInstalled(inst.data)) {
    const [pname, mkt] = p.key.split('@');
    const dir = p.installPath;
    const src = { type: 'plugin', id: `plugin:${p.key}`, label: p.key };
    const present = dir && (await isDir(dir));
    let info = { manifest: {}, items: 0, startupTokens: 0 };
    if (present) info = await scanPlugin(dir, src, items, { scope: 'plugin', repo: p.projectPath ? norm(p.projectPath) : null, plugin: p.key });
    plugins.push({
      key: p.key, name: pname, marketplace: mkt || null, version: p.version || info.manifest.version || null,
      sha: p.gitCommitSha || null, scope: p.scope || 'user', projectPath: p.projectPath ? norm(p.projectPath) : null,
      installPath: dir ? norm(dir) : null, display: dir ? tilde(dir) : null, present, description: short(info.manifest.description, 200),
      items: info.items, startupTokens: info.startupTokens, installedAt: p.installedAt || null, lastUpdated: p.lastUpdated || null,
    });
  }

  // ---- environments (repos): config + projects known to ~/.claude.json
  const repoPaths = new Map();
  for (const r of cfg.repos || []) repoPaths.set(norm(r).toLowerCase(), { path: norm(r), registered: true });
  for (const p of Object.keys(cjd.projects || {})) {
    const k = norm(p).toLowerCase();
    if (!repoPaths.has(k)) repoPaths.set(k, { path: norm(p), registered: false });
  }
  const envs = [{ id: 'user', label: 'Solo utente', path: null, registered: true }];
  const repoSettings = {};
  for (const { path: rp, registered } of repoPaths.values()) {
    if (!(await isDir(rp))) continue;
    if (norm(rp).toLowerCase() === norm(path.dirname(cd)).toLowerCase()) continue; // home dir itself
    const s = await scanRepoFiles(rp, items);
    const lmcp = cjd.projects?.[rp] || cjd.projects?.[rp.replace(/\//g, '\\')] || null;
    if (lmcp?.mcpServers) mcpItems(lmcp.mcpServers, claudeJson(), { type: 'repo', id: `repo:${rp}`, label: path.basename(rp) }, items, { scope: 'local', repo: rp });
    repoSettings[rp] = s;
    envs.push({ id: `repo:${rp}`, label: path.basename(rp), path: rp, display: tilde(rp), registered, git: await exists(path.join(rp, '.git')) });
  }

  const seen = new Set();
  const unique = items.filter((i) => (seen.has(i.id) ? false : seen.add(i.id)));
  const inv = {
    items: unique, plugins, marketplaces, envs,
    settings: { user: userSettings, userLocal: userLocalSettings, managed, repos: repoSettings },
    paths: { claudeDir: norm(cd), display: tilde(cd), claudeJson: tilde(claudeJson()) },
    scannedAt: Date.now(),
  };
  inv.flows = await scanFlows(inv);
  inv.ms = Date.now() - t0;
  return inv;
}

/** Effective view for one environment: what the agent actually sees there. */
export function resolveEnv(inv, envId) {
  const env = inv.envs.find((e) => e.id === envId) || inv.envs[0];
  const repo = env.path;
  const s = inv.settings;
  const enabled = {};
  const layers = [['user', s.user], ['user', s.userLocal]];
  if (repo) layers.push(['project', s.repos[repo]?.proj], ['local', s.repos[repo]?.local]);
  layers.push(['managed', s.managed]);
  const why = {};
  for (const [scope, st] of layers) {
    for (const [k, v] of Object.entries(st?.enabledPlugins || {})) { enabled[k] = !!v; why[k] = scope; }
  }
  const pluginOn = (key) => {
    const p = inv.plugins.find((x) => x.key === key);
    if (!p || !p.present) return false;
    if (p.scope !== 'user' && p.projectPath && repo && p.projectPath.toLowerCase() !== repo.toLowerCase()) return false;
    if (p.scope !== 'user' && p.projectPath && !repo) return false;
    return enabled[key] !== false && (key in enabled);
  };
  const active = []; const off = [];
  for (const it of inv.items) {
    let on = false; let reason = '';
    if (it.scope === 'user') { on = true; reason = 'livello utente'; }
    else if (it.scope === 'managed') { on = true; reason = 'policy gestita'; }
    else if (it.scope === 'memory') { on = false; reason = 'memory di progetto'; if (repo && it.projectSlug && slugOf(repo) === it.projectSlug) { on = true; reason = 'memory di questo progetto'; } }
    else if (it.scope === 'plugin') {
      on = pluginOn(it.plugin);
      reason = on ? `plugin abilitato (${why[it.plugin] || 'user'})` : (it.plugin in enabled ? `plugin disabilitato (${why[it.plugin]})` : 'plugin non abilitato');
    } else if (it.repo && repo && it.repo.toLowerCase() === repo.toLowerCase()) { on = true; reason = it.scope === 'local' ? 'locale del repo' : 'progetto'; }
    else continue;
    (on ? active : off).push({ id: it.id, reason });
  }
  // shadowing: same kind+name, higher precedence wins (managed > local > project > user > plugin)
  const rank = { managed: 5, local: 4, project: 3, user: 2, plugin: 1, memory: 0 };
  const byKey = new Map();
  const itemById = new Map(inv.items.map((i) => [i.id, i]));
  for (const a of active) {
    const it = itemById.get(a.id);
    if (!['skill', 'agent', 'command'].includes(it.kind)) continue;
    const key = `${it.kind}:${it.plugin ? `${it.plugin.split('@')[0]}:` : ''}${it.name}`;
    const plainKey = `${it.kind}:${it.name}`;
    for (const k of it.plugin ? [key] : [plainKey]) {
      const prev = byKey.get(k);
      if (!prev) byKey.set(k, a);
      else {
        const pi = itemById.get(prev.id);
        const [win, lose] = rank[it.scope] > rank[pi.scope] ? [a, prev] : [prev, a];
        lose.shadowedBy = win.id; byKey.set(k, win);
      }
    }
  }
  const budget = {};
  let total = 0;
  for (const a of active) {
    if (a.shadowedBy) continue;
    const it = itemById.get(a.id);
    const t = it.startupTokens || 0;
    budget[it.kind] = (budget[it.kind] || 0) + t; total += t;
  }
  const mcpCount = active.filter((a) => itemById.get(a.id).kind === 'mcp').length;
  return { env, active, off, budget, total, mcpCount, enabledPlugins: enabled, enabledWhy: why };
}

/** Claude Code stores projects as path with separators replaced by '-'. */
export function slugOf(p) { return norm(p).replace(/[:/\\. _]/g, '-'); }
