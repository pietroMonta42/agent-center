// Flows on disk: <base>/flows/<name>.json, base = ~/.claude or <repo>/.claude.
// The scan recompiles each flow and compares the result with the files on disk, so hand edits to
// generated files show up. Plan ops "flow" and "flow-delete" expand into plain create / modify /
// delete steps: the user always reviews real diffs, and one backup covers the whole flow.
import path from 'node:path';
import { compile, validateFlow, slug, hasGateHook, addGateHook, removeGateHook, flowFileContent, gateMarker } from '../ui/js/flowcompile.js';
import { claudeDir, readText, readJson, listDir, norm, tilde, HOME } from './util.mjs';

const fail = (msg, code = 422) => Object.assign(new Error(msg), { code });
const same = (a, b) => a != null && b != null && a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n');
const low = (p) => norm(p).toLowerCase();

export function flowBases(inv) {
  const out = [{ scope: 'user', base: norm(claudeDir()), repo: null, env: 'user', label: 'Utente' }];
  for (const e of inv.envs) if (e.path) out.push({ scope: 'repo', base: `${norm(e.path)}/.claude`, repo: norm(e.path), env: e.id, label: e.label });
  return out;
}

/** The base a flow file belongs to, or null if the path is not <base>/flows/<name>.json. */
export function baseOf(inv, file) {
  const p = norm(file);
  if (!/\/flows\/[^/]+\.json$/i.test(p)) return null;
  const dir = low(path.dirname(path.dirname(p)));
  return flowBases(inv).find((b) => b.base.toLowerCase() === dir) || null;
}

/** State of every generated file: ok, missing, edited (content differs) or hook missing. */
export async function flowFiles(f, b) {
  const out = [];
  for (const x of compile(f, b)) {
    const cur = await readText(x.path);
    let state;
    if (x.kind === 'settings') state = cur == null || !hasGateHook(cur, f.name) ? 'missing' : 'ok';
    else state = cur == null ? 'missing' : same(cur, x.content) ? 'ok' : 'edited';
    out.push({ path: norm(x.path), display: tilde(x.path), kind: x.kind, state });
  }
  return out;
}

// every step gets an id (decisions point at ids), also inside branches
const clean = (f) => {
  let k = 0;
  const fix = (list) => (Array.isArray(list) ? list : []).map((n) => {
    const m = { ...n, id: n?.id || `s${++k}` };
    if (m.type === 'decision') m.branches = (m.branches || []).map((b) => ({ label: String(b.label || ''), nodes: fix(b.nodes), then: b.then || 'continue', ...(b.then === 'goto' ? { to: b.to } : {}) }));
    return m;
  });
  return { name: String(f.name || '').trim(), description: String(f.description || ''), nodes: fix(f.nodes) };
};

export async function scanFlows(inv) {
  const flows = [];
  for (const b of flowBases(inv)) {
    for (const e of await listDir(`${b.base}/flows`)) {
      if (!e.isFile() || !e.name.endsWith('.json')) continue;
      const p = `${b.base}/flows/${e.name}`;
      const j = await readJson(p);
      const base = { id: `flow:${low(p)}`, path: p, display: tilde(p), scope: b.scope, repo: b.repo, env: b.env, where: b.label };
      if (!j.ok) { flows.push({ ...base, name: e.name.replace(/\.json$/, ''), errors: ['JSON non valido'], files: [] }); continue; }
      const f = clean(j.data);
      const errors = validateFlow(f);
      if (!errors.length && slug(f.name) !== e.name.replace(/\.json$/i, '')) errors.push(`Il nome "${f.name}" non corrisponde al file ${e.name}`);
      flows.push({ ...base, name: f.name || e.name, description: f.description, flow: f, errors, files: errors.length ? [] : await flowFiles(f, b) });
    }
  }
  return flows;
}

/** Expand "flow" / "flow-delete" steps into plain steps; other steps pass through untouched. */
export async function expandFlowOps(inv, changes) {
  if (!Array.isArray(changes) || !changes.some((c) => c?.op === 'flow' || c?.op === 'flow-delete')) return changes;
  const out = [];
  for (const raw of changes) {
    if (raw?.op !== 'flow' && raw?.op !== 'flow-delete') { out.push(raw); continue; }
    try { out.push(...(raw.op === 'flow' ? await expandWrite(inv, raw) : await expandDelete(inv, raw))); }
    // a refused flow stays visible as one refused step
    catch (e) { out.push({ op: raw.op, path: raw.path, reason: raw.reason, error: e.message }); }
  }
  return out;
}

const home = (p) => String(p || '').replace(/^~(?=$|[\\/])/, HOME);
function target(inv, raw) {
  const p = norm(home(raw.path));
  if (!raw.path || !path.isAbsolute(home(raw.path))) throw fail('Serve il percorso assoluto del flusso: <~/.claude o repo>/.claude/flows/<nome>.json');
  const b = baseOf(inv, p);
  if (!b) throw fail('Un flusso sta in ~/.claude/flows/<nome>.json o in <repo noto>/.claude/flows/<nome>.json');
  return { p, b, file: path.basename(p, '.json') };
}

async function settingsStep(b, fn, reason, flow) {
  const sp = `${b.base}/settings.json`;
  const cur = await readText(sp);
  let next;
  try { next = fn(cur); } catch (e) { throw fail(`settings.json non è JSON valido: ${e.message}`); }
  if (cur == null && !next.replace(/[{}\s]/g, '')) return [];
  return same(cur, next) ? [] : [{ op: cur == null ? 'create' : 'modify', path: sp, content: next, reason, flow }];
}

async function expandWrite(inv, raw) {
  const { p, b, file } = target(inv, raw);
  const f = clean(raw.flow || {});
  const errors = validateFlow(f);
  if (errors.length) throw fail(errors.join('; '));
  if (slug(f.name) !== file) throw fail(`Il file deve chiamarsi flows/${slug(f.name)}.json, come il flusso`);
  const why = (s) => `Flusso ${f.name}: ${s}`;
  const steps = [];
  const put = async (fp, content, reason) => {
    const cur = await readText(fp);
    if (!same(cur, content)) steps.push({ op: cur == null ? 'create' : 'modify', path: norm(fp), content, reason: fp === p && raw.reason ? why(raw.reason) : reason, flow: f.name });
  };
  await put(p, flowFileContent(f), why('definizione (la rilegge AgentCenter)'));
  const files = compile(f, b);
  for (const x of files.filter((x) => x.kind !== 'settings'))
    await put(x.path, x.content, why({ command: 'comando slash', agent: 'subagente', script: 'script del blocco commit' }[x.kind] || x.kind));
  // what the previous version generated and this one no longer does
  const old = await readJson(p);
  const oldFlow = old.ok && !validateFlow(clean(old.data)).length ? clean(old.data) : null;
  if (oldFlow) {
    const keep = new Set(files.map((x) => low(x.path)));
    for (const x of compile(oldFlow, b)) {
      if (x.kind === 'settings' || keep.has(low(x.path))) continue;
      if ((await readText(x.path)) != null) steps.push({ op: 'delete', path: norm(x.path), reason: why('non serve più'), flow: f.name });
    }
  }
  const gate = files.find((x) => x.kind === 'settings');
  if (gate) steps.push(...await settingsStep(b, (cur) => addGateHook(cur, f.name, gate.gateCmd), why(`hook PreToolUse che esegue ${gateMarker(f.name)}`), f.name));
  else if ((await readText(`${b.base}/settings.json`) || '').includes(gateMarker(f.name)))
    steps.push(...await settingsStep(b, (cur) => removeGateHook(cur, f.name), why('tolgo l\'hook del blocco commit'), f.name));
  if (!steps.length) throw fail('Il flusso è già così su disco: niente da cambiare');
  return steps;
}

async function expandDelete(inv, raw) {
  const { p, b } = target(inv, raw);
  const j = await readJson(p);
  // the definition file may be missing (flow written by an older AgentCenter): then the model
  // or the UI passes the flow itself
  const f = clean(j.ok ? j.data : raw.flow || {});
  const errors = validateFlow(f);
  if (errors.length) throw fail(j.ok ? `Il flusso su disco non è valido: ${errors.join('; ')}` : 'Il flusso non esiste su disco');
  const why = (s) => `Elimino il flusso ${f.name}: ${s}`;
  const steps = [];
  for (const x of compile(f, b)) {
    if (x.kind === 'settings') continue;
    if ((await readText(x.path)) != null) steps.push({ op: 'delete', path: norm(x.path), reason: why({ command: 'comando slash', agent: 'subagente creato dal flusso', script: 'script del blocco commit' }[x.kind] || x.kind), flow: f.name });
  }
  const cur = await readText(`${b.base}/settings.json`);
  if (cur && cur.includes(gateMarker(f.name))) steps.push(...await settingsStep(b, (c) => removeGateHook(c, f.name), why('tolgo l\'hook del blocco commit'), f.name));
  if (j.ok) steps.push({ op: 'delete', path: p, reason: why('definizione'), flow: f.name });
  if (!steps.length) throw fail('Non c\'è niente di questo flusso su disco');
  return steps;
}
