// End-to-end self test on a throwaway fixture: API, write safety, and auto-shutdown.
// Usage: node dev/selftest.mjs
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentcenter-test-'));
const fx = path.join(tmp, 'fx');
execFileSync(process.execPath, [path.join(root, 'dev', 'make-fixture.mjs'), fx]);
const PORT = 47950 + Math.floor(Math.random() * 40);
const env = { ...process.env, AGENTCENTER_CLAUDE_DIR: path.join(fx, '.claude'), AGENTCENTER_CLAUDE_JSON: path.join(fx, '.claude.json'), AGENTCENTER_DATA_DIR: path.join(tmp, 'data') };

let ok = 0; let fail = 0;
const t = (name, cond, extra = '') => { if (cond) { ok++; console.log(`  ok   ${name}`); } else { fail++; console.log(`  FAIL ${name} ${extra}`); } };
const req = (method, p, body, headers = {}) => new Promise((res, rej) => {
  const data = body ? JSON.stringify(body) : null;
  const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method, headers: { 'content-type': 'application/json', ...(method === 'POST' ? { 'x-agentcenter': '1' } : {}), ...headers } }, (resp) => {
    let b = ''; resp.on('data', (d) => { b += d; }); resp.on('end', () => { let j = null; try { j = JSON.parse(b); } catch {} res({ status: resp.statusCode, json: j }); });
  });
  r.on('error', rej); if (data) r.write(data); r.end();
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const t0 = Date.now();
const srv = spawn(process.execPath, ['--max-old-space-size=96', '--max-semi-space-size=2', path.join(root, 'server', 'main.mjs'), '--no-window', '--port', String(PORT), '--grace', '700', '--quiet'], { env, stdio: 'inherit' });
let exited = null; srv.on('exit', (c) => { exited = Date.now(); });
for (let i = 0; i < 50; i++) { try { await req('GET', '/api/ping'); break; } catch { await sleep(50); } }
const startMs = Date.now() - t0;

console.log('API');
t(`avvio in ${startMs} ms (< 1500)`, startMs < 1500);
const inv = (await req('GET', '/api/inventory')).json;
t('inventario letto', inv.items.length >= 25, inv.items.length);
t('3 ambienti (utente + 2 repo esistenti)', inv.envs.length === 3, inv.envs.map((e) => e.id));
t('plugin installati', inv.plugins.length === 3);
const h = (await req('GET', '/api/health')).json;
const rules = new Set(h.findings.map((f) => f.rule));
for (const r of ['frontmatter', 'hook-path', 'plugin-missing', 'duplicate', 'claude-md-long', 'skill-long', 'mcp-env', 'mcp-unpinned', 'wide-tools', 'lint-leakage'])
  t(`health trova ${r}`, rules.has(r));
const envRepo = (await req('GET', `/api/env?id=${encodeURIComponent(inv.envs.find((e) => e.label === 'shop-api').id)}`)).json;
t('agent-wiki disabilitato nel repo', envRepo.enabledPlugins['agent-wiki@personal'] === false);
t('diff-reviewer del repo sostituisce quello utente', envRepo.active.some((a) => a.shadowedBy));
let u = {};
for (let i = 0; i < 50 && !u.ready; i++) { await sleep(100); u = (await req('GET', '/api/usage')).json; }
t('transcript indicizzati', u.ready && u.sessions === 14, JSON.stringify({ r: u.ready, s: u.sessions }));
t('usage dedup per message id', u.tok.out === 14 * 6 * 400, u.tok?.out);

console.log('Scrittura');
const skill = inv.items.find((i) => i.kind === 'skill' && i.name === 'commit-message');
const f = (await req('GET', `/api/file?path=${encodeURIComponent(skill.path)}`)).json;
const w1 = await req('POST', '/api/write', { path: skill.path, content: f.content + '\nnuova riga\n', baseHash: f.hash, kind: 'skill' });
t('scrive con backup', w1.status === 200 && w1.json.backup && fs.existsSync(w1.json.backup));
const w2 = await req('POST', '/api/write', { path: skill.path, content: 'x', baseHash: f.hash, kind: 'skill' });
t('rifiuta se il file è cambiato (409)', w2.status === 409);
const w3 = await req('POST', '/api/write', { path: skill.path, content: 'senza frontmatter', baseHash: w1.json.hash, kind: 'skill' });
t('rifiuta skill senza frontmatter (422)', w3.status === 422);
const w4 = await req('POST', '/api/write', { path: path.join(tmp, 'fuori.md'), content: 'x', baseHash: null });
t('rifiuta percorsi fuori dalle cartelle gestite (403)', w4.status === 403);
const w5 = await req('POST', '/api/write', { path: skill.path, content: 'x' }, { 'x-agentcenter': '' });
t('rifiuta POST senza header (403)', w5.status === 403);
const w6 = await req('GET', '/api/ping', null, { host: 'evil.example:80' });
t('rifiuta host estranei (403)', w6.status === 403);
const tp = (await req('POST', '/api/target', { kind: 'skill', scope: 'user', name: 'Pr Description' })).json;
t('percorso per nuova skill', tp.path.endsWith('/skills/pr-description/SKILL.md'));

const op = await req('POST', '/api/open', { path: path.join(tmp, 'fuori.txt') });
t('rifiuta /api/open fuori dalle cartelle gestite (403)', op.status === 403);
const op2 = await req('POST', '/api/open', { path: skill.path + '" & calc & "' });
t('rifiuta /api/open con caratteri per la shell', op2.status === 403 || op2.status === 422, op2.status);
const tp2 = (await req('POST', '/api/target', { kind: 'skill', scope: 'user', name: 'git:review' })).json;
t('niente ":" nel nome della cartella di una skill', tp2.path.endsWith('/skills/git-review/SKILL.md'), tp2.path);

console.log('Piano di modifiche (vista Claude)');
const C = path.join(fx, '.claude').replace(/\\/g, '/');
const settingsP = `${C}/settings.json`;
const settingsCur = fs.readFileSync(settingsP, 'utf8');
const newSettings = JSON.stringify({ ...JSON.parse(settingsCur), model: 'haiku' }, null, 2);
const plan = [
  { op: 'delete', path: `${C}/skills/read-wiki`, reason: 'non usata' },
  { op: 'modify', path: settingsP, content: newSettings },
  { op: 'create', path: `${C}/agents/test-reviewer.md`, content: '---\nname: test-reviewer\ndescription: Rivede i test scritti nella sessione e segnala casi limite mancanti\n---\n\nSei un revisore.\n' },
];
const prep = (await req('POST', '/api/plan/prepare', { changes: [...plan,
  { op: 'delete', path: `${C}/skills` }, { op: 'modify', path: path.join(fx, '.claude.json'), content: '{}' },
  { op: 'delete', path: path.join(tmp, 'fuori') }, { op: 'cli', args: ['mcp', 'add', 'x', 'npx', 'evil'] }, { op: 'cli', args: ['plugin', 'uninstall', 'a&calc'] }] })).json.plan;
t('piano: le 3 voci valide passano', prep.slice(0, 3).every((s) => !s.error), JSON.stringify(prep.slice(0, 3).map((s) => s.error)));
t('piano: diff con il contenuto attuale', prep[1].current === settingsCur && !!prep[1].baseHash);
t('piano: rifiuta cartella protetta, ~/.claude.json, fuori radice, CLI non ammesse', prep.slice(3).every((s) => s.error), JSON.stringify(prep.slice(3).map((s) => s.error || 'OK')));
const stale = await req('POST', '/api/plan/apply', { changes: [{ ...plan[1], baseHash: 'deadbeef0000' }] });
t('applica: rifiuta se il file è cambiato dopo la proposta (409)', stale.status === 409, stale.status);
const ap = (await req('POST', '/api/plan/apply', { changes: plan.map((c, i) => (i === 1 ? { ...c, baseHash: prep[1].baseHash } : c)) })).json;
t('applica: 3 voci fatte', ap.done === 3 && !ap.error, JSON.stringify(ap.error));
t('applica: effetti su disco', !fs.existsSync(`${C}/skills/read-wiki`) && fs.readFileSync(settingsP, 'utf8') === newSettings + '\n' && fs.existsSync(`${C}/agents/test-reviewer.md`));
const un = (await req('POST', '/api/plan/undo', { id: ap.id })).json;
t('annulla: tutto com\'era', un.ok && fs.existsSync(`${C}/skills/read-wiki/SKILL.md`) && fs.readFileSync(settingsP, 'utf8') === settingsCur && !fs.existsSync(`${C}/agents/test-reviewer.md`), JSON.stringify(un.results));

console.log('Flussi');
const R = path.join(fx, 'repos', 'shop-api').replace(/\\/g, '/');
const RC = `${R}/.claude`;
const flowDef = { name: 'ship', description: 'Dal piano al commit', nodes: [
  { type: 'trigger', name: 'ship', args: '[ticket]' }, { type: 'shell', name: 'Test', command: 'dotnet test' },
  { type: 'agent', name: 'ship-reviewer', existing: false, note: 'Rivede il diff staged prima del commit' },
  { type: 'gate', name: 'Niente commit senza review', gate: 'commit' }] };
const fprep = (await req('POST', '/api/plan/prepare', { changes: [{ op: 'flow', path: `${RC}/flows/ship.json`, flow: flowDef }] })).json.plan;
t('flusso: si espande in definizione, comando, subagente, script, settings', fprep.length === 5 && fprep.every((s) => !s.error) && fprep.some((s) => s.path.endsWith('/flows/ship.json')) && fprep.some((s) => s.path.endsWith('/settings.json') && s.op === 'modify' && s.content.includes('$CLAUDE_PROJECT_DIR/.claude/hooks/ship-gate.mjs') && s.content.includes('agent-wiki@personal')), JSON.stringify(fprep.map((s) => [s.op, s.path, s.error])));
const badName = (await req('POST', '/api/plan/prepare', { changes: [{ op: 'flow', path: `${RC}/flows/altro.json`, flow: flowDef }, { op: 'flow', path: `${tmp}/flows/ship.json`, flow: flowDef }] })).json.plan;
t('flusso: rifiuta nome diverso dal file e cartelle non gestite', badName.length === 2 && badName.every((s) => s.error), JSON.stringify(badName.map((s) => s.error)));
const fap = (await req('POST', '/api/plan/apply', { changes: fprep.map((c) => ({ op: c.op, path: c.path, content: c.content, baseHash: c.baseHash })) })).json;
t('flusso: scritto', fap.done === 5 && !fap.error && fs.existsSync(`${RC}/commands/ship.md`), JSON.stringify(fap.error));
let finv = (await req('GET', '/api/inventory')).json;
let fl = finv.flows.find((x) => x.name === 'ship');
t('flusso: riletto da disco, tutti i file a posto', fl && fl.scope === 'repo' && fl.files.length === 4 && fl.files.every((x) => x.state === 'ok'), JSON.stringify(fl?.files));
fs.appendFileSync(`${RC}/commands/ship.md`, '\nAggiunta a mano.\n');
await req('POST', '/api/rescan', {});
fl = (await req('GET', '/api/inventory')).json.flows.find((x) => x.name === 'ship');
t('flusso: si accorge del file modificato a mano', fl.files.find((x) => x.kind === 'command').state === 'edited');
t('flusso: segnalato nei controlli', (await req('GET', '/api/health')).json.findings.some((x) => x.rule === 'flow-edited'));
const noGate = { ...flowDef, nodes: flowDef.nodes.filter((n) => n.type !== 'gate' && n.type !== 'agent') };
const fmod = (await req('POST', '/api/plan/prepare', { changes: [{ op: 'flow', path: `${RC}/flows/ship.json`, flow: noGate }] })).json.plan;
t('flusso modificato: toglie subagente, script e hook che non servono più', fmod.filter((s) => s.op === 'delete').length === 2 && fmod.some((s) => s.path.endsWith('settings.json') && !s.content.includes('ship-gate')) && fmod.some((s) => s.path.endsWith('commands/ship.md') && s.op === 'modify'), JSON.stringify(fmod.map((s) => [s.op, s.path, s.error])));
const fdel = (await req('POST', '/api/plan/prepare', { changes: [{ op: 'flow-delete', path: `${RC}/flows/ship.json` }] })).json.plan;
const dap = (await req('POST', '/api/plan/apply', { changes: fdel.map((c) => ({ op: c.op, path: c.path, content: c.content, baseHash: c.baseHash })) })).json;
t('flusso eliminato: niente resta su disco', !dap.error && !fs.existsSync(`${RC}/flows/ship.json`) && !fs.existsSync(`${RC}/commands/ship.md`) && !fs.existsSync(`${RC}/agents/ship-reviewer.md`) && !fs.readFileSync(`${RC}/settings.json`, 'utf8').includes('ship-gate') && fs.readFileSync(`${RC}/settings.json`, 'utf8').includes('agent-wiki@personal'), JSON.stringify(dap));
const fun = (await req('POST', '/api/plan/undo', { id: dap.id })).json;
t('flusso: annulla l\'eliminazione', fun.ok && fs.existsSync(`${RC}/flows/ship.json`) && fs.readFileSync(`${RC}/settings.json`, 'utf8').includes('ship-gate'), JSON.stringify(fun.results));

const branched = { name: 'fix', nodes: [
  { id: 't', type: 'trigger', name: 'fix' },
  { id: 'd', type: 'decision', name: 'Il bug si riproduce?', branches: [
    { label: 'sì', nodes: [{ id: 'w', type: 'step', name: 'Test che fallisce', note: 'scrivi il test' }], then: 'continue' },
    { label: 'no', nodes: [{ id: 'q', type: 'step', name: 'Chiedi dettagli', note: 'chiedi' }], then: 'end' }] },
  { id: 'c', type: 'step', name: 'Correggi', note: 'correggi' },
  { id: 'r', type: 'agent', name: 'fix-reviewer', existing: false },
  { id: 'e', type: 'decision', name: 'Esito', branches: [
    { label: 'APPROVATO', nodes: [{ id: 'g', type: 'gate', name: 'Commit', gate: 'commit' }], then: 'end' },
    { label: 'problemi', nodes: [], then: 'goto', to: 'c' }] }] };
const bprep = (await req('POST', '/api/plan/prepare', { changes: [{ op: 'flow', path: `${RC}/flows/fix.json`, flow: branched }] })).json.plan;
const bcmd = bprep.find((s) => s.path?.endsWith('commands/fix.md'))?.content || '';
t('flusso con rami: decisioni e ciclo diventano salti nel comando', bprep.every((s) => !s.error) && bcmd.includes('Se sì: vai al passo 2. Se no: vai al passo 3.') && bcmd.includes('Poi il flusso finisce qui.') && bcmd.includes('Se problemi: vai al passo 4.') && bprep.some((s) => s.path.endsWith('agents/fix-reviewer.md')), bcmd + JSON.stringify(bprep.map((s) => s.error)));
const bbad = (await req('POST', '/api/plan/prepare', { changes: [{ op: 'flow', path: `${RC}/flows/fix.json`, flow: { ...branched, nodes: [branched.nodes[0], { id: 'e', type: 'decision', name: 'x', branches: [{ label: 'a', nodes: [], then: 'goto', to: 'nessuno' }, { label: 'b', nodes: [] }] }] } }] })).json.plan;
t('flusso con rami: rifiuta un salto a un passo che non esiste', bbad.length === 1 && /non esiste/.test(bbad[0].error || ''), JSON.stringify(bbad));

console.log('Ciclo di vita');
const mem = (await req('GET', '/api/sys')).json.mem;
t(`RAM del server ${Math.round(mem.rss / 1048576)} MB (< 90 MB)`, mem.rss < 90 * 1048576);
// open an SSE "window", then close it: the server must exit by itself
await new Promise((res) => {
  const r = http.get({ host: '127.0.0.1', port: PORT, path: '/api/events' }, (resp) => { resp.once('data', () => { setTimeout(() => { r.destroy(); res(); }, 200); }); });
});
const closedAt = Date.now();
for (let i = 0; i < 60 && !exited; i++) await sleep(100);
t(`si spegne da solo dopo la chiusura della finestra (${exited ? exited - closedAt : '∞'} ms)`, !!exited && exited - closedAt < 3000);
if (!exited) srv.kill();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${ok} ok, ${fail} falliti`);
process.exit(fail ? 1 : 0);
