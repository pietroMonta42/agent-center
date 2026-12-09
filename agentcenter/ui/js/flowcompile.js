// Flow compiler, shared by the UI (preview) and the server (scan, plans, Claude view).
// Pure module: no DOM, no Node APIs, no imports.
//
// A flow lives in <base>/flows/<name>.json (base = ~/.claude or <repo>/.claude) and compiles to
// native Claude Code files: a slash command, the subagents it creates, a gate script and the
// PreToolUse hook that runs it. Claude Code ignores the flows/ folder; AgentCenter reads it back.

export const NODE_TYPES = ['trigger', 'plan', 'step', 'decision', 'skill', 'agent', 'shell', 'gate'];
// How a decision branch ends once its own steps are done.
export const BRANCH_THEN = ['continue', 'end', 'goto'];

/**
 * A decision holds its branches: { type: 'decision', name, note, branches: [{ label, nodes: [...],
 * then: 'continue' | 'end' | 'goto', to?: <node id> }] }. "continue" goes on with the step after
 * the decision, "goto" jumps to any step (a loop when it points back).
 */
export function walkNodes(nodes, fn, depth = 0) {
  for (const n of nodes || []) {
    fn(n, depth);
    if (n?.type === 'decision') for (const b of n.branches || []) walkNodes(b.nodes, fn, depth + 1);
  }
}
export const allNodes = (f) => { const out = []; walkNodes(f?.nodes, (n) => out.push(n)); return out; };

/** Step numbers as they appear in the generated command (the trigger is 1 only if it has a note). */
export function numbering(f) {
  const map = new Map(); let k = 0;
  const trig = (f.nodes || []).find((n) => n.type === 'trigger');
  if (trig?.note) map.set(trig.id, ++k);
  walkNodes((f.nodes || []).filter((n) => n.type !== 'trigger'), (n) => map.set(n.id, ++k));
  return map;
}

export const slug = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'flusso';
// A JSON string is a valid YAML double-quoted scalar: safe for descriptions with ':' or '#'.
export const yq = (s) => { const v = String(s ?? '').replace(/\s+/g, ' ').trim(); return /^[\w .,()/-]*$/.test(v) && !/^[\s-]/.test(v) ? v : JSON.stringify(v); };

export const flowPath = (base, name) => `${base}/flows/${slug(name)}.json`;
/** <base>/flows/x.json -> <base> */
export const baseOfFlowPath = (p) => String(p).replace(/\\/g, '/').replace(/\/flows\/[^/]+\.json$/i, '');

/** Problems that make a flow impossible to compile. */
export function validateFlow(f) {
  const errors = [];
  if (!f || typeof f !== 'object') return ['Il flusso non è un oggetto'];
  if (!String(f.name || '').trim()) errors.push('Il flusso non ha un nome');
  if (!Array.isArray(f.nodes) || !f.nodes.length) errors.push('Il flusso non ha passi');
  else {
    const all = allNodes(f);
    const bad = all.filter((n) => !NODE_TYPES.includes(n?.type));
    if (bad.length) errors.push(`Tipi di passo sconosciuti: ${bad.map((n) => n?.type).join(', ')}`);
    if (all.filter((n) => n?.type === 'trigger').length > 1) errors.push('Un flusso ha un solo passo di avvio');
    const ids = new Set(all.map((n) => n?.id).filter(Boolean));
    for (const d of all.filter((n) => n?.type === 'decision')) {
      if (!Array.isArray(d.branches) || d.branches.length < 2) { errors.push(`La decisione "${d.name || ''}" deve avere almeno 2 strade`); continue; }
      for (const b of d.branches) {
        if (b.then && !BRANCH_THEN.includes(b.then)) errors.push(`Strada "${b.label}": fine sconosciuta (${b.then})`);
        if (b.then === 'goto' && !ids.has(b.to)) errors.push(`Strada "${b.label}" di "${d.name}": il passo a cui torna non esiste`);
      }
    }
  }
  return errors;
}

/** The JSON stored on disk for a flow. */
export function flowFileContent(f) {
  const nodes = (f.nodes || []).map(({ id, ...n }) => ({ id: id || undefined, ...n }));
  return JSON.stringify({ agentcenter: 'flow', version: 1, name: f.name, description: f.description || '', nodes }, null, 2) + '\n';
}

export const gateMarker = (name) => `${slug(name)}-gate.mjs`;
export function gateCommand(name, scope, base) {
  return scope === 'user' ? `node "${base}/hooks/${gateMarker(name)}"` : `node "$CLAUDE_PROJECT_DIR/.claude/hooks/${gateMarker(name)}"`;
}
const parseSettings = (text) => (text && text.trim() ? JSON.parse(text) : {});
export function hasGateHook(text, name) {
  try { return JSON.stringify(parseSettings(text).hooks?.PreToolUse || []).includes(gateMarker(name)); } catch { return false; }
}
/** settings.json with the flow's PreToolUse hook added (once). */
export function addGateHook(text, name, cmd) {
  const j = parseSettings(text);
  j.hooks ||= {}; j.hooks.PreToolUse ||= [];
  if (!JSON.stringify(j.hooks.PreToolUse).includes(gateMarker(name))) j.hooks.PreToolUse.push({ matcher: 'Bash', hooks: [{ type: 'command', command: cmd }] });
  return JSON.stringify(j, null, 2) + '\n';
}
/** settings.json without the flow's hook; empty groups and events are dropped. */
export function removeGateHook(text, name) {
  const j = parseSettings(text);
  const m = gateMarker(name);
  for (const ev of Object.keys(j.hooks || {})) {
    j.hooks[ev] = (j.hooks[ev] || []).map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !String(h.command || '').includes(m)) })).filter((g) => g.hooks.length);
    if (!j.hooks[ev].length) delete j.hooks[ev];
  }
  if (j.hooks && !Object.keys(j.hooks).length) delete j.hooks;
  return JSON.stringify(j, null, 2) + '\n';
}

/**
 * Files a flow produces. scope: 'user' | 'repo'; base: ~/.claude or <repo>/.claude (with '/').
 * The settings entry carries the gate command instead of content: it is merged into the
 * existing settings.json, never written whole.
 */
export function compile(f, { scope, base }) {
  const name = slug(f.name);
  const files = [];
  const steps = (f.nodes || []).filter((n) => n.type !== 'trigger');
  const trig = (f.nodes || []).find((n) => n.type === 'trigger') || { args: '' };
  const every = allNodes({ nodes: steps });
  const gateNode = every.find((n) => n.type === 'gate' && n.gate === 'commit');
  const gateScript = `${base}/hooks/${gateMarker(name)}`;
  const gateCmd = gateCommand(name, scope, base);
  const num = numbering(f);
  const branched = every.some((n) => n.type === 'decision');
  const lines = [];
  if (trig.note) lines.push(`${num.get(trig.id)}. ${trig.note}`);
  // where the flow goes after each step: the next one in its list, or what its branch says
  const go = (t) => (t === 'end' ? 'il flusso finisce qui' : `vai al passo ${num.get(t)}`);
  const emit = (list, after) => list.forEach((n, i) => {
    const next = i + 1 < list.length ? list[i + 1].id : after;
    const k = num.get(n.id);
    if (n.type === 'decision') {
      const outs = (n.branches || []).map((b) => {
        const end = b.then === 'end' ? 'end' : b.then === 'goto' ? b.to : next;
        return { b, first: b.nodes?.length ? b.nodes[0].id : end, end };
      });
      lines.push(`${k}. **${/[?.!:]$/.test(n.name || '') ? n.name : `${n.name}.`}** ${n.note || ''} ${outs.map((o) => `Se ${o.b.label}: ${go(o.first)}.`).join(' ')}`.replace(/\s+/g, ' ').trim());
      for (const o of outs) emit(o.b.nodes || [], o.end);
      return;
    }
    let t = '';
    if (n.type === 'plan') t = `**Piano.** ${n.note || 'Proponi un piano e aspetta conferma.'} Non modificare file prima della conferma.`;
    if (n.type === 'step') t = `**${n.name}.** ${n.note || ''}`.trim();
    if (n.type === 'skill') t = `**${n.name}.** Usa la skill \`${n.name}\`. ${n.note || ''}`.trim();
    if (n.type === 'agent') t = `**Review con \`${slug(n.name)}\`.** Delega al subagente \`${slug(n.name)}\` passando solo quello che serve. ${n.note || ''}`.trim();
    if (n.type === 'shell') t = `**${n.name}.** Esegui \`${n.command || 'echo ok'}\`. Se fallisce fermati, mostra l'errore e correggi prima di proseguire.`;
    if (n.type === 'gate' && n.gate === 'commit') t = `**${n.name}.** Se la review approva, esegui \`${gateCmd.replace(/"\$CLAUDE_PROJECT_DIR/, '".')} --approve\` e solo dopo \`git commit\`. Se il diff cambia, serve una nuova review.${n.note ? ` ${n.note}` : ''}`;
    if (n.type === 'gate' && n.gate !== 'commit') t = `**${n.name}.** ${n.note || 'Chiedi conferma esplicita prima di proseguire.'}`;
    // say where to go only when it is not simply the next number
    const natural = next === 'end' ? k === num.size : num.get(next) === k + 1;
    if (!natural) t += ` Poi ${go(next)}.`;
    lines.push(`${k}. ${t}`);
  });
  emit(steps, 'end');
  const intro = branched ? 'Segui questi passi. Dopo ogni passo vai al successivo, salvo quando il passo dice dove andare.' : 'Segui questi passi in ordine. Non saltarne nessuno.';
  files.push({ path: `${base}/commands/${name}.md`, kind: 'command', content: `---\ndescription: ${yq(f.description || name)}\n${trig.args ? `argument-hint: ${yq(trig.args)}\n` : ''}---\n\n# ${f.name}\n\n${intro}\n\n${lines.join('\n')}\n\nArgomenti: $ARGUMENTS\n` });
  for (const n of every.filter((x) => x.type === 'agent' && !x.existing)) {
    files.push({ path: `${base}/agents/${slug(n.name)}.md`, kind: 'agent', content: `---\nname: ${slug(n.name)}\ndescription: ${yq(n.description || n.note || `Subagente del flusso ${f.name}`)}\ntools: ${yq(n.tools || 'Read, Grep, Glob')}\nmodel: ${slug(n.model || 'sonnet')}\n---\n\nSei il subagente "${n.name}" del flusso ${f.name}.\n\n${n.prompt || n.note || ''}\n\nRispondi con APPROVATO oppure con l'elenco puntuale dei problemi.\n` });
  }
  if (gateNode) {
    files.push({ path: gateScript, kind: 'script', content: GATE_SCRIPT(name) });
    files.push({ path: `${base}/settings.json`, kind: 'settings', gateCmd, merge: (cur) => addGateHook(cur, name, gateCmd) });
  }
  return files;
}

const GATE_SCRIPT = (name) => `#!/usr/bin/env node
// Generato da AgentCenter per il flusso "${name}". Blocca git commit finché il diff staged non è stato approvato.
// Uso: hook PreToolUse (legge il JSON da stdin) oppure "--approve" per registrare l'approvazione.
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const git = (args) => execSync('git ' + args, { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 });
// --git-dir also works in worktrees, where .git is a file and not a folder.
const gitDir = () => path.resolve(git('rev-parse --git-dir').toString().trim());
const diffHash = () => createHash('sha1').update(git('diff --cached')).digest('hex');

if (process.argv.includes('--approve')) {
  const dir = path.join(gitDir(), 'agentcenter-reviews');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, diffHash()), new Date().toISOString());
  console.log('Review registrata per questo diff.');
  process.exit(0);
}
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  let cmd = '';
  try { cmd = JSON.parse(input).tool_input?.command || ''; } catch {}
  if (!/\\bgit\\s+commit\\b/.test(cmd)) process.exit(0);
  let approved = false;
  try { approved = fs.existsSync(path.join(gitDir(), 'agentcenter-reviews', diffHash())); }
  catch { process.exit(0); } // not a git repo: nothing to protect, let git report the error itself
  if (approved) process.exit(0);
  console.error('Commit bloccato dal flusso ${name}: questo diff non ha ancora una review approvata. Fai partire la review, poi esegui lo script con --approve.');
  process.exit(2);
});
`;
