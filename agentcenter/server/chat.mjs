// The Claude view: a conversation with the user's own Claude Code CLI (`claude -p`), with
// read-only tools. Claude never writes: it answers in prose and, when something should change,
// ends with a JSON plan that AgentCenter validates (plan.mjs) and the user approves.
import { spawn } from 'node:child_process';
import { claudeDir, norm, tilde, HOME, IS_WIN } from './util.mjs';
import { which } from './ai.mjs';
import { usageOf } from './health.mjs';

const jobs = new Map(); // jobId -> child process (for "Ferma")
const PLAN_RE = /```agentcenter-plan\s*\n([\s\S]*?)\n```/;

const RULES = `Sei l'assistente di AgentCenter, l'app che gestisce la configurazione di Claude Code di questo utente (skill, subagenti, comandi, hook, MCP, regole CLAUDE.md, memoria, plugin).
Rispondi in italiano, breve e concreto.

Puoi solo LEGGERE (Read, Glob, Grep). Non puoi scrivere né eseguire comandi. Quando serve cambiare qualcosa, alla fine della risposta metti UN blocco così:

\`\`\`agentcenter-plan
{"changes": [
  {"op": "create", "path": "C:/percorso/assoluto/file.md", "content": "contenuto completo", "reason": "perché"},
  {"op": "modify", "path": "C:/percorso/assoluto/settings.json", "content": "contenuto COMPLETO aggiornato", "reason": "perché"},
  {"op": "delete", "path": "C:/percorso/assoluto/cartella-o-file", "reason": "perché"},
  {"op": "cli", "args": ["mcp", "remove", "nome", "-s", "user"], "reason": "perché"},
  {"op": "cli", "args": ["plugin", "uninstall", "nome@marketplace", "--scope", "local"], "cwd": "C:/repo/dove/è/installato", "reason": "perché"}
]}
\`\`\`

Regole del piano:
- Percorsi assoluti con "/". Prima di "modify" LEGGI il file e restituisci il contenuto completo, cambiando solo il necessario.
- ~/.claude.json non si modifica: gli MCP si tolgono con "cli" mcp remove (scope user, local o project).
- I file in ~/.claude/plugins/cache non si toccano: i plugin si gestiscono con "cli" plugin install|uninstall|enable|disable|update. Per un plugin installato con scope local o project, metti "cwd" = il repo indicato nell'inventario.
- Una skill è una cartella skills/<nome>/ con SKILL.md: per toglierla elimina la cartella.
- Quando togli un elemento, cerca con Grep se è usato altrove (hook in settings.json, permessi, CLAUDE.md, script) e togli anche quei riferimenti, così non resta niente di rotto. Non cercare dentro ~/.claude/projects (sono transcript enormi).
- Negli hook di settings.json "timeout" è in secondi.
- Skill e subagenti nuovi: frontmatter con name in kebab-case e una description che dica cosa fa e quando usarlo.
- FLUSSI. Un flusso di AgentCenter è un processo a passi salvato in <base>/flows/<nome>.json (base = ~/.claude oppure <repo>/.claude). AgentCenter lo compila in file nativi: commands/<nome>.md (il comando slash), agents/<nome>.md per i subagenti con existing=false, hooks/<nome>-gate.mjs e un hook PreToolUse su Bash in settings.json se c'è un blocco commit. Passi possibili (campo "type"):
  trigger {name, args, note} (uno solo, il primo) · plan {note} · step {name, note} (istruzione libera) · decision {name (la domanda), note, branches: [{label, nodes: [passi del ramo], then: "continue" | "end" | "goto", to: id di un passo}]} (bivio: ogni ramo ha i suoi passi; continue = riprende dal passo dopo la decisione, goto = salta a un passo, anche indietro per un ciclo) · skill {name, note} · agent {name, existing, description, model, tools, prompt, note} · shell {name, command, note} · gate {name, gate: "commit" | "confirm", note}.
  Per creare o modificare un flusso NON scrivere i file generati: usa {"op": "flow", "path": "<base>/flows/<nome>.json", "flow": {"name": "<nome>", "description": "...", "nodes": [...]}, "reason": "..."}. Il nome del file è uguale al name. Ogni passo ha un id univoco (serve a goto). L'app rigenera tutto, toglie i file che non servono più e mostra i diff. Per modificarlo parti dai nodes attuali (sono nell'inventario) e cambia solo il necessario.
  Per eliminarlo: {"op": "flow-delete", "path": "<base>/flows/<nome>.json"}: toglie comando, subagenti creati, script e hook. Per spostarlo (da utente a repo, o tra repo) usa flow-delete sul vecchio e flow sul nuovo. Per rinominarlo idem.
- Se non serve cambiare niente, non mettere il blocco. Nel testo spiega in poche righe cosa cambierà; i diff li mostra l'app.`;

function inventoryBrief(inv, health, usage, envId) {
  const env = inv.envs.find((e) => e.id === envId) || inv.envs[0];
  const lines = [];
  lines.push(`Cartella utente: ${norm(claudeDir())} · home: ${norm(HOME)} · ambiente corrente: ${env.label}${env.path ? ` (${env.path})` : ''}`);
  lines.push('', 'Elementi (tipo | nome | fonte | scope | percorso | uso):');
  for (const it of inv.items.slice(0, 400)) {
    const u = usageOf(usage, it);
    const use = ['skill', 'agent', 'command', 'mcp'].includes(it.kind) ? (u ? `${u.n} usi, ultimo ${new Date(u.last).toISOString().slice(0, 10)}` : 'mai usato') : '';
    lines.push(`- ${it.kind} | ${it.plugin ? `${it.plugin.split('@')[0]}:` : ''}${it.name} | ${it.source.label} | ${it.scope}${it.repo ? ` ${it.repo}` : ''} | ${it.path}${it.kind === 'hook' ? ` | comando: ${String(it.extra?.command || '').slice(0, 140)}` : ''}${use ? ` | ${use}` : ''}`);
  }
  lines.push('', 'Plugin installati:');
  for (const p of inv.plugins) lines.push(`- ${p.key} | scope ${p.scope}${p.projectPath ? ` in ${p.projectPath}` : ''} | ${p.present ? `${p.items} elementi` : 'cartella mancante'}`);
  lines.push('', 'Repo noti: ' + inv.envs.filter((e) => e.path).map((e) => e.path).join(', '));
  if (inv.flows?.length) {
    lines.push('', 'Flussi (nome | dove | file | stato dei file generati | nodes):');
    for (const fl of inv.flows) {
      const st = fl.errors?.length ? `non valido: ${fl.errors.join('; ')}` : fl.files.map((x) => `${x.kind} ${x.state === 'ok' ? 'ok' : x.state === 'edited' ? 'modificato a mano' : 'mancante'}`).join(', ');
      lines.push(`- ${fl.name} | ${fl.where} | ${fl.path} | ${st} | ${fl.flow ? JSON.stringify(fl.flow.nodes) : ''}`);
    }
  } else lines.push('', 'Flussi: nessuno salvato su disco.');
  if (health?.findings?.length) {
    lines.push('', 'Problemi trovati dai controlli:');
    for (const f of health.findings.filter((x) => x.sev !== 'info').slice(0, 40)) lines.push(`- [${f.sev}] ${f.message}`);
    const notes = health.findings.filter((x) => x.sev === 'info').length;
    if (notes) lines.push(`- più ${notes} note (mai usati, description corte)`);
  }
  return lines.join('\n');
}

/** Pull the plan block out of the answer; returns { text, changes|null, planError }. */
export function extractPlan(answer) {
  const m = PLAN_RE.exec(answer || '');
  if (!m) return { text: (answer || '').trim(), changes: null };
  const text = answer.replace(m[0], '').trim();
  try {
    const j = JSON.parse(m[1]);
    return { text, changes: Array.isArray(j) ? j : j.changes || [] };
  } catch (e) { return { text, changes: null, planError: `Il piano proposto non è JSON valido (${e.message})` }; }
}

const toolLabel = (b) => {
  const i = b.input || {};
  const p = i.file_path || i.path || i.pattern || '';
  const t = (s) => tilde(String(s));
  if (b.name === 'Read') return `Leggo ${t(p)}`;
  if (b.name === 'Grep') return `Cerco "${String(i.pattern || '').slice(0, 40)}"${i.path ? ` in ${t(i.path)}` : ''}`;
  if (b.name === 'Glob') return `Elenco ${String(i.pattern || '')}${i.path ? ` in ${t(i.path)}` : ''}`;
  return b.name;
};

/**
 * One turn. `sid` resumes the previous Claude session (it remembers what it already read);
 * without it the first message carries the rules and the inventory. onStep(text) streams progress.
 */
export async function chatTurn({ inv, health, usage, envId, message, sid, history, attached, jobId, model }, onStep) {
  if (!(await which('claude'))) return { ok: false, reason: 'cli-missing', message: 'Non trovo il comando claude nel PATH.' };
  if (model && !/^[\w.:@\[\]-]{1,80}$/.test(model)) return { ok: false, message: 'Nome del modello non valido.' };
  const env = inv.envs.find((e) => e.id === envId) || inv.envs[0];
  const att = (attached || []).map((id) => inv.items.find((i) => i.id === id)).filter(Boolean);
  const attText = att.length ? `\n\nElementi allegati dall'utente:\n${att.map((i) => `- ${i.kind} ${i.name}: ${i.path}`).join('\n')}` : '';
  let prompt;
  if (sid) prompt = `${message}${attText}\n\n(Inventario aggiornato, se è cambiato qualcosa:)\n${inventoryBrief(inv, health, usage, envId)}`;
  else {
    const past = (history || []).slice(-10).map((m) => `${m.role === 'user' ? 'Utente' : 'Tu'}: ${String(m.text).slice(0, 2000)}`).join('\n\n');
    prompt = `${RULES}\n\n# Inventario attuale\n${inventoryBrief(inv, health, usage, envId)}${past ? `\n\n# Conversazione finora\n${past}` : ''}\n\n# Richiesta\n${message}${attText}`;
  }
  // `claude` is a .cmd shim on Windows, so arguments go through cmd.exe: paths are quoted when
  // they contain spaces, and refused if they contain characters cmd.exe would interpret.
  const dirArg = (p) => { if (/["%&|<>^!\r\n]/.test(p)) throw new Error(`Percorso non utilizzabile: ${p}`); return IS_WIN && /\s/.test(p) ? `"${p}"` : p; };
  let dirs;
  try { dirs = [norm(claudeDir()), ...(env.path ? [env.path] : [])].map(dirArg); } catch (e) { return { ok: false, message: e.message }; }
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep', '--strict-mcp-config', '--max-turns', '30'];
  for (const d of dirs) args.push('--add-dir', d);
  if (sid) {
    if (!/^[\w-]{8,80}$/.test(sid)) return { ok: false, message: 'Sessione non valida.' };
    args.push('--resume', sid);
  }
  if (model) args.push('--model', model);
  return new Promise((resolve) => {
    const child = spawn('claude', args, { shell: IS_WIN, windowsHide: true, cwd: env.path || HOME, env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'agentcenter' } });
    if (jobId) jobs.set(jobId, child);
    let buf = ''; let err = ''; let result = null; let newSid = null; let lastText = '';
    const onLine = (line) => {
      let o; try { o = JSON.parse(line); } catch { return; }
      if (o.session_id) newSid = o.session_id;
      if (o.type === 'assistant') for (const b of o.message?.content || []) {
        if (b.type === 'tool_use') onStep?.(toolLabel(b));
        else if (b.type === 'text' && b.text?.trim()) lastText = b.text;
      }
      if (o.type === 'result') result = o;
    };
    child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); } });
    child.stderr.on('data', (d) => { err += d; });
    child.stdin.on('error', () => {});
    let done = false;
    const finish = (r) => { if (done) return; done = true; jobs.delete(jobId); resolve(r); };
    child.on('error', (e) => finish({ ok: false, message: e.message }));
    child.on('close', (code) => {
      if (buf) onLine(buf);
      if (child.killed || child.stopped) return finish({ ok: false, reason: 'stopped', message: 'Fermato.' });
      const answer = result?.result ?? lastText;
      if (!answer || result?.is_error) {
        const msg = (result?.result || err || `uscita ${code}`).toString().trim().slice(0, 600);
        // a resumed session can be gone (cleaned up): the UI retries without it
        return finish({ ok: false, reason: sid && /session|conversation/i.test(msg) ? 'resume-failed' : 'cli-error', message: msg });
      }
      finish({ ok: true, sid: newSid || result?.session_id || sid || null, answer, cost: result?.total_cost_usd ?? null, turns: result?.num_turns ?? null });
    });
    child.stdin.end(prompt);
  });
}

export function stopJob(jobId) {
  const c = jobs.get(jobId); if (!c) return false;
  c.stopped = true;
  if (IS_WIN && c.pid) spawn('taskkill', ['/pid', String(c.pid), '/T', '/F'], { windowsHide: true }).on('error', () => {});
  else c.kill();
  return true;
}
