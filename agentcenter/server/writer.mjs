// Safe writes: only inside known roots, conflict check by hash, automatic backup, validation.
import path from 'node:path';
import fsp from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { claudeDir, dataDir, readText, hash, norm, IS_WIN } from './util.mjs';
import { parseDoc } from './frontmatter.mjs';
import { which } from './ai.mjs';

export function allowedRoots(inv) {
  const r = [norm(claudeDir())];
  for (const e of inv.envs) if (e.path) r.push(norm(e.path));
  for (const m of inv.marketplaces) if (m.location) r.push(m.location);
  return r;
}
export function inside(p, roots) {
  const n = norm(p).toLowerCase();
  return roots.some((r) => n === r.toLowerCase() || n.startsWith(r.toLowerCase() + '/'));
}

export async function readFileChecked(inv, p) {
  if (!inside(p, allowedRoots(inv))) throw Object.assign(new Error('Percorso fuori dalle cartelle gestite'), { code: 403 });
  const text = await readText(p);
  if (text == null) throw Object.assign(new Error('File non trovato'), { code: 404 });
  return { path: norm(p), content: text, hash: hash(text) };
}

export function validate(p, content, kind) {
  const errors = []; const warnings = [];
  if (p.endsWith('.json')) {
    try { JSON.parse(content); } catch (e) { errors.push(`JSON non valido: ${e.message}`); }
  } else if (p.endsWith('.md')) {
    const d = parseDoc(content);
    warnings.push(...d.errors);
    if (kind === 'skill' || kind === 'agent') {
      if (!d.hasFrontmatter) errors.push('Serve un frontmatter --- in cima al file');
      else {
        if (!d.meta.name) errors.push('Manca "name" nel frontmatter');
        if (!d.meta.description) errors.push('Manca "description" nel frontmatter');
        else if (String(d.meta.description).length < 40) warnings.push('Description molto corta: l\'agente potrebbe non capire quando usarla');
      }
      if (kind === 'skill' && d.meta.name && !/^[a-z0-9][a-z0-9-]*$/.test(d.meta.name)) warnings.push('Il name di una skill dovrebbe essere in minuscolo con trattini');
    }
    if (content.split('\n').length > 500) warnings.push('Più di 500 righe: valuta di dividere il file');
  }
  return { errors, warnings };
}

export async function writeFileSafe(inv, { path: p, content, baseHash, kind }) {
  const roots = allowedRoots(inv);
  if (!inside(p, roots)) throw Object.assign(new Error('Percorso fuori dalle cartelle gestite'), { code: 403 });
  if (/[\\/]plugins[\\/]cache[\\/]/i.test(p)) throw Object.assign(new Error('Questo file è nella cache dei plugin: verrebbe sovrascritto al prossimo aggiornamento. Modifica il plugin nel suo marketplace.'), { code: 409 });
  const current = await readText(p);
  if (current != null && baseHash && hash(current) !== baseHash)
    throw Object.assign(new Error('Il file è cambiato su disco dopo che l\'hai aperto. Ricarica e riapplica le modifiche.'), { code: 409 });
  if (current != null && baseHash == null)
    throw Object.assign(new Error('Esiste già un file con questo nome'), { code: 409 });
  const v = validate(p, content, kind);
  if (v.errors.length) throw Object.assign(new Error(v.errors.join('; ')), { code: 422, validation: v });
  let backup = null;
  if (current != null) {
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    backup = path.join(dataDir(), 'backups', stamp, norm(p).replace(/^([A-Za-z]):/, '$1').replace(/^\//, ''));
    await fsp.mkdir(path.dirname(backup), { recursive: true });
    await fsp.writeFile(backup, current);
  }
  await fsp.mkdir(path.dirname(p), { recursive: true });
  const tmp = p + '.agentcenter-tmp';
  await fsp.writeFile(tmp, content);
  try { await fsp.rename(tmp, p); } catch (e) { await fsp.rm(tmp, { force: true }); throw e; }
  return { ok: true, path: norm(p), hash: hash(content), backup: backup ? norm(backup) : null, warnings: v.warnings };
}

/** Where a new element lands for a given scope. */
export function targetPath(inv, { kind, scope, name }) {
  // ':' is a namespace separator only for commands (folder/name.md); in a skill or agent name it
  // would end up in a file name, which Windows rejects.
  const allowed = kind === 'command' ? /[^a-z0-9:-]+/g : /[^a-z0-9-]+/g;
  const safe = String(name || '').trim().toLowerCase().replace(allowed, '-').replace(/-*:-*/g, ':').replace(/^[-:]+|[-:]+$/g, '');
  if (!safe) throw Object.assign(new Error('Serve un nome'), { code: 422 });
  let base;
  if (scope === 'user') base = claudeDir();
  else if (scope?.startsWith('repo:')) base = path.join(scope.slice(5), '.claude');
  else if (scope?.startsWith('mkt:')) base = scope.slice(4); // a plugin folder inside a personal marketplace
  else throw Object.assign(new Error('Scope non valido'), { code: 422 });
  const rel = kind === 'skill' ? ['skills', safe, 'SKILL.md'] : kind === 'agent' ? ['agents', `${safe}.md`] : ['commands', ...safe.split(':').slice(0, -1), `${safe.split(':').pop()}.md`];
  return norm(path.join(base, ...rel));
}

/**
 * Open a file in VS Code if present, otherwise in the OS default app / file manager.
 * Only paths inside the managed roots, and never characters that cmd.exe could interpret:
 * on Windows `code` is a .cmd shim, so it has to go through the shell.
 */
export async function openExternal(inv, p, reveal = false) {
  if (typeof p !== 'string' || !inside(p, allowedRoots(inv))) throw Object.assign(new Error('Percorso fuori dalle cartelle gestite'), { code: 403 });
  if (/["%^&|<>!\r\n]/.test(p)) throw Object.assign(new Error('Percorso con caratteri non ammessi'), { code: 422 });
  const n = IS_WIN ? path.resolve(p) : p;
  const run = (cmd, args, shell = false) => new Promise((res) => {
    const c = spawn(cmd, args, { shell, detached: true, stdio: 'ignore', windowsHide: true });
    c.on('error', () => res(false)); c.on('spawn', () => { c.unref(); res(true); });
  });
  if (reveal) return IS_WIN ? run('explorer', [`/select,${n}`]) : run('xdg-open', [path.dirname(p)]);
  if (await which('code')) return run('code', IS_WIN ? [`"${n}"`] : [n], IS_WIN);
  return IS_WIN ? run('explorer', [n]) : run('xdg-open', [p]);
}
