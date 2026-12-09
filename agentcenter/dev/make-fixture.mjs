// Builds a fake ~/.claude + repo so AgentCenter can be developed and tested without touching real config.
// Usage: node dev/make-fixture.mjs <outDir>
import fs from 'node:fs';
import path from 'node:path';

const out = path.resolve(process.argv[2] || 'dev/fixture');
fs.rmSync(out, { recursive: true, force: true });
const w = (p, c) => { const f = path.join(out, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof c === 'string' ? c : JSON.stringify(c, null, 2)); };
const C = '.claude';
const md = (fm, body) => `---\n${Object.entries(fm).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n\n${body}\n`;
const repo = path.join(out, 'repos', 'shop-api').replace(/\\/g, '/');
const repo2 = path.join(out, 'repos', 'design-system').replace(/\\/g, '/');

// user skills / agents / commands
w(`${C}/skills/read-wiki/SKILL.md`, md({ name: 'read-wiki', description: 'Legge la wiki locale del progetto quando l\'utente chiede di decisioni passate, glossario o architettura' }, '# Read wiki\n\n1. Apri wiki/index.md\n2. Cerca la voce'));
w(`${C}/skills/commit-message/SKILL.md`, md({ name: 'commit-message', description: 'Scrive messaggi di commit convenzionali in italiano partendo dal diff staged. Usala prima di ogni git commit.' }, '# Commit\n\nUsa feat/fix/chore.'));
w(`${C}/skills/sql-tuning/SKILL.md`, md({ name: 'sql-tuning', description: 'Ottimizza query' }, '# SQL\n' + 'riga di esempio\n'.repeat(620)));
w(`${C}/skills/broken-skill/SKILL.md`, '# Niente frontmatter qui\n');
w(`${C}/agents/diff-reviewer.md`, md({ name: 'diff-reviewer', description: 'Revisiona solo il diff e i criteri di accettazione, segnala over-engineering. Usalo prima del commit.', tools: 'Read, Grep', model: 'sonnet' }, 'Sei un revisore a basso contesto.'));
w(`${C}/agents/test-writer.md`, md({ name: 'test-writer', description: 'Scrive test unitari per il codice modificato usando il framework già presente nel repo', model: 'haiku' }, 'Scrivi test.'));
w(`${C}/commands/ticket.md`, md({ description: 'Prende un ticket Azure DevOps e prepara il branch', 'argument-hint': '[id]' }, 'Leggi il ticket $ARGUMENTS'));
w(`${C}/commands/git/sync.md`, md({ description: 'Rebase sul main e push' }, 'git fetch && git rebase origin/main'));
w(`${C}/CLAUDE.md`, '# Regole globali\n\nRispondi in italiano.\nUsa indentazione a 2 spazi e punto e virgola sempre.\n' + '- regola\n'.repeat(230));
w(`${C}/settings.json`, {
  model: 'sonnet',
  enabledPlugins: { 'agent-wiki@personal': true, 'cross-governance@company': true, 'ghost-plugin@company': true, 'pdf-tools@claude-plugins-official': false },
  hooks: {
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `node ${out.replace(/\\/g, '/')}/.claude/hooks/guard.js` }] }],
    Stop: [{ hooks: [{ type: 'command', command: `node ${out.replace(/\\/g, '/')}/.claude/hooks/missing-notify.js` }] }],
  },
});
w(`${C}/hooks/guard.js`, 'process.exit(0)');
w('.claude.json', {
  mcpServers: {
    github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: '${GITHUB_PAT}' } },
    azure: { type: 'http', url: 'https://mcp.example.com/azure' },
  },
  projects: { [repo]: { mcpServers: {} }, [repo2]: {}, '/non/esiste/piu': {} },
});

// marketplaces + plugin cache
const mk = (name, src, loc, plugins) => ({ name, src, loc, plugins });
const mkts = [
  mk('company', { source: 'git', url: 'https://dev.azure.com/acme/_git/claude-marketplace' }, `${C}/plugins/marketplaces/company`, ['cross-governance', 'stack-dotnet']),
  mk('personal', { source: 'directory', path: `${out}/my-marketplace` }, 'my-marketplace', ['agent-wiki']),
  mk('claude-plugins-official', { source: 'github', repo: 'anthropics/claude-plugins-official' }, `${C}/plugins/marketplaces/official`, ['pdf-tools']),
];
const known = {};
for (const m of mkts) {
  known[m.name] = { source: m.src, installLocation: path.join(out, m.loc).replace(/\\/g, '/'), lastUpdated: '2026-11-20T10:00:00Z' };
  w(`${m.loc}/.claude-plugin/marketplace.json`, { name: m.name, owner: { name: m.name === 'company' ? 'Piattaforma ACME' : 'Pietro' }, plugins: m.plugins.map((p) => ({ name: p, source: `./${p}`, description: `Plugin ${p}`, version: '1.2.0' })) });
}
w(`${C}/plugins/known_marketplaces.json`, known);

const pdir = (k) => `${C}/plugins/cache/${k.split('@')[1]}/${k.split('@')[0]}/1.2.0`;
// agent-wiki: duplicate read-wiki
w(`${pdir('agent-wiki@personal')}/.claude-plugin/plugin.json`, { name: 'agent-wiki', version: '1.2.0', description: 'Wiki e memoria per agenti' });
w(`${pdir('agent-wiki@personal')}/skills/read-wiki/SKILL.md`, md({ name: 'read-wiki', description: 'Legge la wiki del progetto (versione plugin)' }, '# Read wiki v2'));
w(`${pdir('agent-wiki@personal')}/skills/write-wiki/SKILL.md`, md({ name: 'write-wiki', description: 'Aggiorna la wiki locale con decisioni e scoperte fatte durante la sessione di lavoro' }, '# Write wiki'));
// cross-governance: hooks pointing to gitignored dist
w(`${pdir('cross-governance@company')}/.claude-plugin/plugin.json`, { name: 'cross-governance', version: '2.0.1', description: 'Regole di sicurezza aziendali' });
w(`${pdir('cross-governance@company')}/hooks/hooks.json`, { hooks: { PreToolUse: [{ matcher: 'Bash|Write', hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/dist/check.js"' }] }] } });
w(`${pdir('cross-governance@company')}/commands/security-review.md`, md({ description: 'Revisione di sicurezza del branch corrente', 'allowed-tools': 'Bash, Read' }, 'Rivedi'));
w(`${pdir('cross-governance@company')}/agents/secret-scanner.md`, md({ name: 'secret-scanner', description: 'Cerca segreti e credenziali nel diff prima del push', tools: 'Bash' }, 'Cerca'));
w(`${pdir('cross-governance@company')}/.mcp.json`, { mcpServers: { 'policy-db': { command: 'uvx', args: ['policy-mcp'] } } });
// fix the plugin root placeholder resolution so health can detect missing dist
w(`${C}/plugins/installed_plugins.json`, {
  version: 2,
  plugins: {
    'agent-wiki@personal': [{ scope: 'user', installPath: path.join(out, pdir('agent-wiki@personal')).replace(/\\/g, '/'), version: '1.2.0', installedAt: '2026-10-01T00:00:00Z' }],
    'cross-governance@company': [{ scope: 'user', installPath: path.join(out, pdir('cross-governance@company')).replace(/\\/g, '/'), version: '2.0.1', gitCommitSha: 'a1b2c3d' }],
    'pdf-tools@claude-plugins-official': [{ scope: 'user', installPath: path.join(out, pdir('pdf-tools@claude-plugins-official')).replace(/\\/g, '/'), version: '1.0.0' }],
  },
});
w(`${pdir('pdf-tools@claude-plugins-official')}/.claude-plugin/plugin.json`, { name: 'pdf-tools', version: '1.0.0', description: 'Leggi e crea PDF' });
w(`${pdir('pdf-tools@claude-plugins-official')}/skills/pdf/SKILL.md`, md({ name: 'pdf', description: 'Usa questa skill per leggere, unire, dividere o creare file PDF' }, '# PDF'));
w('my-marketplace/agent-wiki/.claude-plugin/plugin.json', { name: 'agent-wiki', version: '1.3.0-dev' });

// repo
w('repos/shop-api/.git/HEAD', 'ref: refs/heads/main');
w('repos/shop-api/CLAUDE.md', '# shop-api\n\n.NET 9, Postgres. Esegui dotnet test prima del commit.\n');
w('repos/shop-api/.claude/settings.json', { enabledPlugins: { 'agent-wiki@personal': false } });
w('repos/shop-api/.claude/skills/ef-migrations/SKILL.md', md({ name: 'ef-migrations', description: 'Crea e verifica migrazioni Entity Framework Core quando cambia il modello dati' }, '# EF'));
w('repos/shop-api/.claude/agents/diff-reviewer.md', md({ name: 'diff-reviewer', description: 'Reviewer specifico per shop-api con criteri .NET', tools: 'Read, Grep, Glob' }, 'Reviewer .NET'));
w('repos/shop-api/.mcp.json', { mcpServers: { postgres: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres@0.6.2'], env: { PG_URL: '${PG_URL:-postgres://localhost}' } } } });
w('repos/design-system/AGENTS.md', '# design-system\n\nComponenti React, Storybook.\n');

// memory
const slug = repo.replace(/[:/\\. _]/g, '-');
w(`${C}/projects/${slug}/memory/MEMORY.md`, '- [Stack](stack.md) — .NET 9 + Postgres\n');
w(`${C}/projects/${slug}/memory/stack.md`, md({ name: 'stack', description: 'Stack del progetto', type: 'project' }, '.NET 9'));

// transcripts
const now = Date.now();
const lines = [];
let mid = 0;
const asst = (ts, model, tools, cwd, sid) => {
  const id = `msg_${++mid}`;
  return { type: 'assistant', sessionId: sid, cwd, timestamp: new Date(ts).toISOString(), message: { id, model, usage: { input_tokens: 1200, output_tokens: 400, cache_read_input_tokens: 9000, cache_creation_input_tokens: 800 }, content: tools.map(([name, input]) => ({ type: 'tool_use', name, input })) } };
};
for (let s = 0; s < 14; s++) {
  const sid = `sess-${s}`; const cwd = s % 3 === 0 ? repo2 : repo; const t0 = now - s * 2.3 * 864e5;
  const L = [];
  L.push({ type: 'user', sessionId: sid, cwd, timestamp: new Date(t0).toISOString(), message: { role: 'user', content: s % 2 ? '<command-name>/ticket</command-name><command-args>123</command-args>' : 'ciao' } });
  for (let k = 0; k < 6; k++) {
    const tools = [['Read', { file_path: 'x' }], ['Bash', { command: 'ls' }]];
    if (k === 1) tools.push(['Skill', { skill: s % 2 ? 'commit-message' : 'agent-wiki:read-wiki' }]);
    if (k === 2 && s % 3 === 1) tools.push(['Task', { subagent_type: 'diff-reviewer', prompt: 'review' }]);
    if (k === 3) tools.push(['mcp__github__get_issue', { n: 1 }]);
    if (k === 4 && s < 4) tools.push(['mcp__plugin_cross-governance_policy-db__check', {}]);
    const a = asst(t0 + k * 60000, k % 3 ? 'claude-sonnet-4-5' : 'claude-opus-4-1', tools, cwd, sid);
    L.push(a); if (tools.length > 1) L.push({ ...a, message: { ...a.message, content: [] } }); // duplicated message id line
  }
  w(`${C}/projects/${cwd.replace(/[:/\\. _]/g, '-')}/${sid}.jsonl`, L.map((x) => JSON.stringify(x)).join('\n') + '\n');
}
console.log(`fixture in ${out}`);
console.log(`AGENTCENTER_CLAUDE_DIR=${path.join(out, C)} AGENTCENTER_CLAUDE_JSON=${path.join(out, '.claude.json')}`);
