// Opens the UI as a standalone app window (Edge/Chrome --app) with a dedicated profile.
// The dedicated profile matters: it makes the window its own process tree, so when you
// close it everything really exits (no background Edge kept alive by "startup boost").
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { dataDir, envOpt, IS_WIN } from './util.mjs';

function candidates() {
  if (IS_WIN) {
    const pf = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
    return pf.flatMap((b) => [
      path.join(b, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(b, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ]);
  }
  if (process.platform === 'darwin') return ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  return ['/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
}

export function openWindow(url, onExit) {
  const exe = envOpt('BROWSER') || candidates().find((p) => fs.existsSync(p));
  if (!exe) {
    // Fallback: default browser tab. Lifecycle still works through the SSE heartbeat.
    const c = IS_WIN ? spawn('cmd', ['/c', 'start', '""', url], { windowsHide: true, detached: true, stdio: 'ignore' })
                     : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' });
    c.on('error', () => {}); c.unref();
    return null;
  }
  const profile = path.join(dataDir(), 'window-profile');
  const args = [
    `--app=${url}`, `--user-data-dir=${profile}`, '--window-size=1380,880',
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync',
    '--disable-background-mode', '--disable-component-update', '--disable-default-apps',
    '--disable-features=msEdgeStartupBoost,Translate,msImplicitSignin,msEdgeSidebarV2,msHubApps,BackForwardCache',
    '--renderer-process-limit=1', '--disk-cache-size=8000000',
  ];
  const child = spawn(exe, args, { stdio: 'ignore', windowsHide: false });
  child.on('error', () => onExit?.());
  child.on('exit', () => onExit?.());
  return child;
}
