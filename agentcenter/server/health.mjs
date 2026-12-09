// Health rules ("configuration smells"). Pure function over the inventory (+ optional usage).
import path from 'node:path';
import fs from 'node:fs';
import { norm } from './util.mjs';

const SCRIPT_EXT = /\.(m?js|cjs|ts|py|sh|ps1|cmd|bat|exe|rb)$/i;

/** Extract file paths referenced by a hook command and check that they exist. */
function brokenPaths(cmd, pluginRoot, baseDir) {
  if (!cmd) return [];
  const expanded = cmd
    .replace(/\$\{?CLAUDE_PLUGIN_ROOT\}?/g, pluginRoot || '<plugin>')
    .replace(/\$\{?CLAUDE_PROJECT_DIR\}?/g, baseDir || '<project>')
    .replace(/%USERPROFILE%|\$HOME|~(?=[\\/])/g, process.env.USERPROFILE || process.env.HOME || '~');
  const tokens = expanded.match(/"[^"]+"|'[^']+'|[^\s;&|]+/g) || [];
  const bad = [];
  for (let t of tokens) {
    t = t.replace(/^["']|["']$/g, '');
    if (!SCRIPT_EXT.test(t)) continue;
    if (t.includes('<plugin>') || t.includes('<project>')) continue;
    if (!/[\\/]/.test(t)) continue; // bare command names resolved via PATH
    const abs = path.isAbsolute(t) ? t : path.resolve(baseDir || '.', t);
    if (!fs.existsSync(abs)) bad.push(norm(abs));
  }
  return bad;
}

export function runHealth(inv, usage, cfg) {
  const F = [];
  const th = cfg.thresholds;
  const add = (sev, rule, item, message, fix) => F.push({ sev, rule, item: item?.id || null, itemName: item?.name || null, kind: item?.kind || null, message, fix: fix || null });

  // --- broken
  for (const it of inv.items) {
    if (it.errors?.length) for (const e of it.errors) add('rotto', 'frontmatter', it, `${it.display}: ${e}`, it.kind === 'skill' || it.kind === 'agent' ? 'Aggiungi name e description nel frontmatter' : null);
    if (it.kind === 'hook') {
      const base = it.repo || null;
      for (const p of brokenPaths(it.extra?.command, it.extra?.pluginRoot, base))
        add('rotto', 'hook-path', it, `L'hook ${it.name} punta a ${p}, che non esiste`, 'Ricompila o correggi il percorso. Se è in una cartella gitignored (es. dist), va generata dopo il clone');
    }
    if (it.kind === 'mcp') {
      const env = it.extra?.env || {};
      for (const [k, v] of Object.entries(env)) {
        const refs = String(v).match(/\$\{([A-Z0-9_]+)(:-[^}]*)?\}/g) || [];
        for (const r of refs) {
          const name = r.replace(/^\$\{|(:-[^}]*)?\}$/g, '');
          if (!process.env[name] && !r.includes(':-')) add('rotto', 'mcp-env', it, `MCP ${it.name}: la variabile ${name} (usata in ${k}) non è impostata`, `Imposta ${name} nelle variabili d'ambiente`);
        }
      }
      const args = [it.extra?.command, ...(it.extra?.args || [])].filter(Boolean).join(' ');
      if (/\bnpx\b/.test(args) && !/@\d+\.\d+/.test(args.replace(/^.*npx/, ''))) add('rischio', 'mcp-unpinned', it, `MCP ${it.name} usa npx senza versione fissata`, 'Fissa la versione: pacchetto@x.y.z');
      if (/\buvx\b/.test(args) && !/[=@]=?\d/.test(args)) add('rischio', 'mcp-unpinned', it, `MCP ${it.name} usa uvx senza versione fissata`, 'Fissa la versione: pacchetto==x.y.z');
    }
  }
  const allEnabled = new Map();
  for (const [scope, st] of [['utente', inv.settings.user], ['utente locale', inv.settings.userLocal], ['gestito', inv.settings.managed], ...Object.entries(inv.settings.repos).flatMap(([r, s]) => [[`progetto ${path.basename(r)}`, s.proj], [`locale ${path.basename(r)}`, s.local]])]) {
    for (const [k, v] of Object.entries(st?.enabledPlugins || {})) if (v) allEnabled.set(k, scope);
  }
  for (const [k, scope] of allEnabled) {
    const p = inv.plugins.find((x) => x.key === k);
    if (!p) add('rotto', 'plugin-missing', null, `Il plugin ${k} è abilitato (${scope}) ma non è installato`, `claude plugin install ${k}`);
    else if (!p.present) add('rotto', 'plugin-missing', null, `Il plugin ${k} è registrato ma la sua cartella non esiste più (${p.display})`, `claude plugin install ${k}`);
  }
  // Settings that only work at the top level, often pasted inside "env" by mistake.
  for (const [label, st] of [['utente', inv.settings.user], ['utente locale', inv.settings.userLocal]]) {
    for (const k of ['awsAuthRefresh', 'awsCredentialExport', 'apiKeyHelper'])
      if (st?.env && typeof st.env[k] === 'string' && st[k] == null)
        add('rotto', 'setting-in-env', null, `In settings.json (${label}) "${k}" è dentro "env": lì è solo una variabile d'ambiente e Claude Code non lo usa${k === 'awsAuthRefresh' ? ', quindi il login AWS scaduto non si rinnova da solo' : ''}`, `Sposta "${k}" al primo livello di settings.json, fuori da "env"`);
  }
  // Flows: the definition in flows/*.json is the source; generated files must match it.
  for (const fl of inv.flows || []) {
    if (fl.errors?.length) { add('rotto', 'flow-invalid', null, `Il flusso ${fl.display} non è valido: ${fl.errors.join('; ')}`, 'Correggilo dalla pagina Flussi o chiedi a Claude'); continue; }
    const miss = fl.files.filter((x) => x.state === 'missing');
    const edited = fl.files.filter((x) => x.state === 'edited');
    if (miss.length) add('rotto', 'flow-missing', null, `Il flusso ${fl.name} (${fl.where}) non è completo: manca ${miss.map((x) => (x.kind === 'settings' ? "l'hook in settings.json" : x.display)).join(', ')}`, 'Riscrivi i file dalla pagina Flussi');
    if (edited.length) add('info', 'flow-edited', null, `Il flusso ${fl.name} (${fl.where}): ${edited.map((x) => x.display).join(', ')} ${edited.length === 1 ? 'è stato modificato' : 'sono stati modificati'} a mano e non corrisponde più al flusso`, 'Porta la modifica nel flusso, altrimenti la prossima scrittura la sovrascrive');
  }
  for (const p of inv.plugins) if (p.present && p.items === 0) add('info', 'plugin-empty', null, `Il plugin ${p.key} non contiene skill, agenti, comandi, hook né MCP riconosciuti`);

  // --- duplicates (same kind + name in different sources, ignoring plugin namespacing for commands)
  const groups = new Map();
  for (const it of inv.items) {
    if (!['skill', 'agent', 'command'].includes(it.kind)) continue;
    const k = `${it.kind}:${it.name.toLowerCase()}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  // Only copies that can load in the same session clash: user, managed and plugins are global,
  // but a repo's files are seen only inside that repo. The same command in two different repos
  // (or in a repo and its worktree) is not a duplicate for the agent.
  const repoOf = (i) => ((i.scope === 'project' || i.scope === 'local') && i.repo ? i.repo.toLowerCase() : null);
  for (const list of groups.values()) {
    if (list.every(repoOf)) continue; // only repo copies: each repo sees just its own
    const srcs = new Set(list.map((i) => i.source.id));
    if (srcs.size > 1) {
      const same = new Set(list.map((i) => i.hash)).size === 1;
      add('duplicato', 'duplicate', list[0], `${list[0].kind} "${list[0].name}" esiste in ${srcs.size} fonti${same ? ' (contenuto identico)' : ' (contenuto diverso)'}: ${list.map((i) => i.source.label).join(', ')}`, same ? 'Tienine una sola copia' : 'Scegli quale versione tenere: le copie sono diverse');
      F[F.length - 1].items = list.map((i) => i.id);
    }
  }

  // --- bloated
  for (const it of inv.items) {
    if (it.kind === 'rule' && it.lines > th.claudeMdLines) add('gonfio', 'claude-md-long', it, `${it.display} ha ${it.lines} righe (soglia ${th.claudeMdLines}), ~${it.tokens} token a ogni avvio`, 'Sposta le procedure rare in skill: si caricano solo quando servono');
    if (it.kind === 'skill' && it.lines > th.skillLines) add('gonfio', 'skill-long', it, `La skill ${it.name} ha ${it.lines} righe (soglia ${th.skillLines})`, 'Dividi in file di riferimento collegati da SKILL.md');
    if ((it.kind === 'skill' || it.kind === 'agent') && typeof it.meta.description === 'string' && it.meta.description.length > 0 && it.meta.description.length < 40)
      add('info', 'vague-description', it, `La description di ${it.name} è molto corta: l'agente fatica a capire quando usarla`, 'Scrivi quando usarla e con quali parole chiave');
    if (it.kind === 'rule' && it.lintHits?.length)
      add('info', 'lint-leakage', it, `${it.display} contiene regole di stile che un linter può applicare da solo (${it.lintHits.join(', ')})`, 'Configura il linter e togli queste righe: risparmi token a ogni avvio');
  }

  // --- risk
  const trustOf = (it) => {
    if (it.scope !== 'plugin') return 'locale';
    const mk = it.plugin?.split('@')[1];
    return inv.marketplaces.find((m) => m.name === mk)?.trust || 'terze parti';
  };
  for (const it of inv.items) {
    if (it.kind !== 'skill' && it.kind !== 'agent' && it.kind !== 'command') continue;
    const tools = it.meta['allowed-tools'] ?? it.meta.tools;
    const t = Array.isArray(tools) ? tools.join(',') : String(tools ?? '');
    if (trustOf(it) === 'terze parti' && /(^|[,\s])Bash($|[,\s])|Bash\(\*\)/.test(t))
      add('rischio', 'wide-tools', it, `${it.kind} di terze parti "${it.name}" può usare Bash senza restrizioni`, 'Restringi a comandi specifici, es. Bash(git status:*)');
  }
  for (const m of inv.marketplaces) {
    if ((m.sourceType === 'github' || m.sourceType === 'git') && !m.pinned && m.trust !== 'ufficiale')
      add('rischio', 'marketplace-unpinned', null, `Il marketplace ${m.name} segue il branch principale senza tag o SHA fissato`, 'Fissa un ref per evitare aggiornamenti non revisionati');
  }

  // --- unused (needs usage index)
  if (usage?.ready) {
    const days = cfg.neverUsedDays;
    const since = Date.now() - days * 864e5;
    for (const it of inv.items) {
      if (!['skill', 'agent', 'command', 'mcp'].includes(it.kind)) continue;
      const u = usageOf(usage, it);
      if (!u || u.last < since) add('info', 'never-used', it, `${it.kind} "${it.name}" non usato negli ultimi ${days} giorni${it.startupTokens ? ` (costa ~${it.startupTokens} token a ogni avvio)` : ''}`, 'Candidato alla rimozione');
    }
  }

  const weights = { rotto: 12, rischio: 6, duplicato: 4, gonfio: 4, info: 0.5 };
  const penalty = F.reduce((a, f) => a + (weights[f.sev] || 0), 0);
  // Asymptotic: a few problems hurt, many problems never collapse the score to a useless 0.
  const score = Math.round(100 * Math.exp(-penalty / 90));
  const counts = F.reduce((a, f) => ((a[f.sev] = (a[f.sev] || 0) + 1), a), {});
  return { findings: F, score, counts };
}

/** Keys used to join inventory items with usage events (namespaced first, then plain). */
export function usageKeys(it) {
  const ns = it.plugin ? `${it.plugin.split('@')[0]}:` : '';
  const k = (s) => `${it.kind}:${s}`.toLowerCase();
  if (it.kind === 'mcp' && it.plugin) return [k(`plugin_${it.plugin.split('@')[0]}_${it.name}`), k(it.name)];
  return ns ? [k(ns + it.name), k(it.name)] : [k(it.name)];
}
/**
 * Skills and commands share one namespace: typing /read-wiki shows up as a command in the
 * transcript even when read-wiki is a skill, and the Skill tool can run a command. So the
 * usage of either one is the sum of both kinds (first matching key per kind, namespaced first).
 */
export function usageCandidates(it) {
  const own = usageKeys(it);
  if (it.kind !== 'skill' && it.kind !== 'command') return [own];
  const other = usageKeys({ ...it, kind: it.kind === 'skill' ? 'command' : 'skill' });
  return [own, other];
}
export function mergeUsage(byItem, it) {
  const hits = [];
  for (const keys of usageCandidates(it)) { const k = keys.find((x) => byItem?.[x]); if (k) hits.push(k); }
  if (!hits.length) return null;
  if (hits.length === 1) return { ...byItem[hits[0]], keys: hits };
  const parts = hits.map((k) => byItem[k]);
  return {
    n: parts.reduce((a, p) => a + p.n, 0), sessions: Math.max(...parts.map((p) => p.sessions)),
    last: Math.max(...parts.map((p) => p.last)), projects: [...new Set(parts.flatMap((p) => p.projects || []))].slice(0, 12), keys: hits,
  };
}
export function usageOf(usage, it) { return mergeUsage(usage?.byItem, it); }
