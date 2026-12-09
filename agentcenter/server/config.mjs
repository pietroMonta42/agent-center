// AgentCenter's own preferences (registered repos, trust overrides). Small JSON file.
import path from 'node:path';
import fsp from 'node:fs/promises';
import { dataDir, readJson } from './util.mjs';

const DEFAULTS = { repos: [], trust: {}, neverUsedDays: 30, thresholds: { claudeMdLines: 200, skillLines: 500, startupTokens: 20000 } };
const file = () => path.join(dataDir(), 'config.json');

export async function loadConfig() {
  const r = await readJson(file());
  return { ...DEFAULTS, ...(r.data || {}), thresholds: { ...DEFAULTS.thresholds, ...(r.data?.thresholds || {}) } };
}
export async function saveConfig(patch) {
  const cur = await loadConfig();
  const next = { ...cur, ...patch };
  await fsp.writeFile(file(), JSON.stringify(next, null, 2));
  return next;
}
