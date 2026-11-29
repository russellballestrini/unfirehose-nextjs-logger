import { readFileSync, writeFileSync, renameSync, existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

export interface RouterConfig {
  api_key: string;
  endpoint: string;
  watch_paths: string[];
  batch_size: number;
  flush_interval_ms: number;
}

const CONFIG_PATH = process.env.UNFIREHOSE_CONFIG ?? join(homedir(), '.unfirehose.json');
const CURSOR_PATH = process.env.UNFIREHOSE_CURSORS ?? join(homedir(), '.unfirehose-cursors.json');

const DEFAULTS: Omit<RouterConfig, 'api_key'> = {
  endpoint: 'https://api.unfirehose.org/api/ingest',
  watch_paths: [join(homedir(), '.claude')],
  batch_size: 100,
  flush_interval_ms: 5000,
};

export function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

export function loadConfig(configPath = CONFIG_PATH): RouterConfig {
  if (!existsSync(configPath)) {
    throw new Error(
      `Config not found at ${configPath}\n\n` +
      `Create it with:\n` +
      `  echo '{"api_key":"unfh_YOUR_KEY_HERE"}' > ${configPath}\n`
    );
  }

  const raw = JSON.parse(readFileSync(configPath, 'utf-8'));

  if (!raw.api_key || !raw.api_key.startsWith('unfh_')) {
    throw new Error(`Invalid api_key in ${configPath} — must start with unfh_`);
  }

  const merged: RouterConfig = { ...DEFAULTS, ...raw };
  merged.watch_paths = merged.watch_paths.map(expandHome);
  return merged;
}

export function loadCursors(cursorPath = CURSOR_PATH): Record<string, number> {
  if (!existsSync(cursorPath)) return {};
  try {
    return JSON.parse(readFileSync(cursorPath, 'utf-8'));
  } catch {
    return {};
  }
}

export function saveCursors(cursors: Record<string, number>, cursorPath = CURSOR_PATH): void {
  const tmp = `${cursorPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(cursors, null, 2), { mode: 0o600 });
  renameSync(tmp, cursorPath);
}
