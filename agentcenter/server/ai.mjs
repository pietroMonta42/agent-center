// "Crea con AI": uses the user's own Claude Code CLI in print mode (no extra SDK, no API key
// handling here: whatever model/provider Claude Code is configured with, e.g. Bedrock, is used).
// The process lives only for the duration of the request, so it costs no RAM when idle.
import { spawn, execFile } from 'node:child_process';
import { IS_WIN } from './util.mjs';

const whichCache = new Map();
export function which(cmd) {
  if (whichCache.has(cmd)) return Promise.resolve(whichCache.get(cmd));
  return new Promise((res) => {
    execFile(IS_WIN ? 'where' : 'which', [cmd], { windowsHide: true }, (err, out) => {
      const p = err ? null : String(out).split(/\r?\n/)[0].trim() || null;
      whichCache.set(cmd, p); res(p);
    });
  });
}

const KIND_GUIDE = {
  skill: `Una skill di Claude Code: file SKILL.md con frontmatter YAML (name in kebab-case, description che dice COSA fa e QUANDO usarla, con parole chiave che l'utente userebbe). Corpo: istruzioni operative concise, passi numerati se è una procedura, esempi brevi. Stai sotto le 150 righe.`,
  agent: `Un subagente di Claude Code: file .md con frontmatter YAML (name in kebab-case, description che dice quando delegargli il lavoro, tools: elenco minimo separato da virgole, model: sonnet|opus|haiku|inherit). Corpo: system prompt del subagente, con ruolo, procedura, formato dell'output. Contesto minimo.`,
  command: `Un comando slash di Claude Code: file .md con frontmatter YAML (description, argument-hint se servono argomenti, allowed-tools se serve). Corpo: il prompt che verrà eseguito, può usare $ARGUMENTS.`,
};

function buildPrompt({ kind, request, similar, current, instruction }) {
  const sim = (similar || []).slice(0, 5).map((s) => `- ${s.name}: ${s.description}`).join('\n') || '(nessuno)';
  if (kind === 'flow') {
    return `Sei un esperto di Claude Code. Questo è un flusso di lavoro in JSON: un elenco ordinato di nodi.
Tipi ammessi: trigger (uno solo, il primo: name, args, note), plan (note), step (name, note: istruzione libera), decision (name, note, branches: [{label, nodes, then continue|end|goto, to}]), skill (name di una skill, note), agent (name, description, model sonnet|opus|haiku, tools, prompt, existing true|false, note), shell (name, command, note), gate (name, gate "commit"|"confirm", note).
Applica l'istruzione e rispondi SOLO con il JSON completo aggiornato, con le stesse chiavi (name, description, nodes). Niente testo prima o dopo. Non usare strumenti.

Istruzione: ${instruction}

Flusso attuale:
${current}`;
  }
  if (current) {
    return `Sei un esperto di configurazione di Claude Code. Modifica il file seguente secondo l'istruzione. Rispondi SOLO con il contenuto completo del file aggiornato, senza commenti e senza blocchi di codice. Non usare strumenti.

Tipo: ${kind}
${KIND_GUIDE[kind] || ''}

Istruzione: ${instruction}

File attuale:
${current}`;
  }
  return `Sei un esperto di configurazione di Claude Code. Scrivi un nuovo elemento. Rispondi SOLO con il contenuto completo del file, a partire da "---", senza commenti e senza blocchi di codice. Non usare strumenti.

Tipo: ${kind}
${KIND_GUIDE[kind] || ''}

Elementi simili già esistenti (evita di duplicarli; se uno copre già la richiesta, specializza il nuovo):
${sim}

Richiesta dell'utente: ${request}`;
}

export async function aiDraft(params, { timeoutMs = 180000 } = {}) {
  const bin = await which('claude');
  if (!bin) return { ok: false, reason: 'cli-missing', message: 'Non trovo il comando claude nel PATH. Ti preparo un modello da completare a mano.' };
  // On Windows `claude` is a .cmd shim and needs the shell: every argument must be inert for cmd.exe.
  if (params.model && !/^[\w.:@\[\]-]{1,80}$/.test(params.model)) return { ok: false, reason: 'bad-model', message: 'Nome del modello non valido.' };
  const prompt = buildPrompt(params);
  return new Promise((resolve) => {
    const args = ['-p', '--output-format', 'text', '--max-turns', '1'];
    if (params.model) args.push('--model', params.model);
    const child = spawn('claude', args, { shell: IS_WIN, windowsHide: true, env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'agentcenter' } });
    let out = ''; let err = ''; let done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => { child.kill(); finish({ ok: false, reason: 'timeout', message: 'Claude non ha risposto entro 3 minuti.' }); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => finish({ ok: false, reason: 'spawn', message: e.message }));
    child.stdin.on('error', () => {}); // EPIPE if the CLI exits before reading the prompt
    child.on('close', (code) => {
      let text = out.trim().replace(/^```[a-z]*\n?|\n?```$/g, '').trim();
      if (params.kind !== 'flow') { const i = text.indexOf('---'); if (i > 0) text = text.slice(i); }
      if (code !== 0 || !text) finish({ ok: false, reason: 'cli-error', message: (err || out || `uscita ${code}`).trim().slice(0, 400) });
      else finish({ ok: true, content: text + '\n' });
    });
    child.stdin.end(prompt);
  });
}

/** A YAML-safe scalar: a JSON string is a valid YAML double-quoted string. */
export const yamlStr = (s) => (/^[\w .,()/'-]*$/.test(s) && !/^[\s'-]/.test(s) ? s : JSON.stringify(s));

export function template(kind, name, request) {
  const n = String(name || 'nuovo-elemento').replace(/[^\w:-]/g, '-');
  const d = yamlStr((request || 'Descrivi cosa fa e quando usarlo.').replace(/\s+/g, ' ').trim());
  if (kind === 'skill') return `---\nname: ${n}\ndescription: ${d}\n---\n\n# ${n}\n\n## Quando usarla\n\n## Procedura\n\n1. \n`;
  if (kind === 'agent') return `---\nname: ${n}\ndescription: ${d}\ntools: Read, Grep, Glob\nmodel: sonnet\n---\n\nSei un subagente che ...\n\n## Procedura\n\n## Formato della risposta\n`;
  return `---\ndescription: ${d}\nargument-hint: [argomenti]\n---\n\n$ARGUMENTS\n`;
}
