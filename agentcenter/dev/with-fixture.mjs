// Opens AgentCenter on the demo fixture (dev/fixture) instead of your real ~/.claude. Separate port and data dir.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fx = path.join(root, 'dev', 'fixture');
const env = { ...process.env, AGENTCENTER_CLAUDE_DIR: path.join(fx, '.claude'), AGENTCENTER_CLAUDE_JSON: path.join(fx, '.claude.json'), AGENTCENTER_DATA_DIR: path.join(fx, '.agentcenter-data') };
spawn(process.execPath, [path.join(root, 'server', 'main.mjs'), '--port', '47822', ...process.argv.slice(2)], { env, stdio: 'inherit' })
  .on('exit', (c) => process.exit(c ?? 0));
