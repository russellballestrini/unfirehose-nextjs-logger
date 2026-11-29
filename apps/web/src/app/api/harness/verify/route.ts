import { NextRequest, NextResponse } from 'next/server';
import { stat } from 'fs/promises';
import path from 'path';
import { homedir } from 'os';
import { execAsync as exec } from '@unturf/unfirehose/git-exec';
import { discoverNodes } from '@unturf/unfirehose/mesh';
import { harnessById } from '@/lib/harnesses';
import { isValidHost, shellQuote } from '@/lib/security';

const SSH_OPTS = ['-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new'];
const NVM_PREFIX = 'export NVM_DIR="$HOME/.nvm" && [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"; ';

async function syncClaudeCredentials(host: string): Promise<boolean> {
  const credFile = path.join(homedir(), '.claude', '.credentials.json');
  const settingsFile = path.join(homedir(), '.claude', 'settings.json');
  const settingsLocalFile = path.join(homedir(), '.claude', 'settings.local.json');
  const claudeJson = path.join(homedir(), '.claude.json');

  try {
    await stat(credFile);
  } catch {
    return false;
  }

  await exec('ssh', [...SSH_OPTS, '--', host, 'umask 077 && mkdir -p ~/.claude'], { timeout: 10000 });
  await exec('scp', [...SSH_OPTS, '-p', '--', credFile, `${host}:~/.claude/.credentials.json`], { timeout: 15000 });

  try {
    await stat(claudeJson);
    await exec('scp', [...SSH_OPTS, '--', claudeJson, `${host}:~/.claude.json`], { timeout: 10000 });
  } catch { /* non-fatal */ }

  for (const f of [settingsFile, settingsLocalFile]) {
    try {
      await stat(f);
      await exec('scp', [...SSH_OPTS, '-p', '--', f, `${host}:~/.claude/${path.basename(f)}`], { timeout: 10000 });
    } catch { /* non-fatal */ }
  }

  // Lock down permissions
  await exec('ssh', [
    ...SSH_OPTS, '--', host,
    'chmod 700 ~/.claude && chmod 600 ~/.claude/.credentials.json ~/.claude/settings.json ~/.claude/settings.local.json ~/.claude.json 2>/dev/null || true',
  ], { timeout: 10000 });

  return true;
}

function runShellStep(host: string | null, script: string, timeout: number) {
  const fullScript = `${NVM_PREFIX}${script}`;
  if (host) {
    return exec('ssh', [...SSH_OPTS, '--', host, `bash -lc ${shellQuote(fullScript)}`], { timeout });
  }
  return exec('bash', ['-lc', fullScript], { timeout });
}

function validateRemoteHost(host: unknown): { ok: true; remoteHost: string | null } | { ok: false; error: string } {
  if (host === undefined || host === null || host === '' || host === 'localhost') {
    return { ok: true, remoteHost: null };
  }
  if (!isValidHost(host)) {
    return { ok: false, error: 'Invalid host' };
  }
  if (!discoverNodes().includes(host)) {
    return { ok: false, error: `Unknown host: ${host}` };
  }
  return { ok: true, remoteHost: host };
}

// POST /api/harness/verify — install + verify a catalogued harness on a node
export async function POST(request: NextRequest) {
  const body = await request.json();
  const { host, install, id } = body;

  const harness = typeof id === 'string' ? harnessById(id) : undefined;
  if (!harness) {
    return NextResponse.json({ error: 'Valid harness id required' }, { status: 400 });
  }

  const hostCheck = validateRemoteHost(host);
  if (!hostCheck.ok) {
    return NextResponse.json({ error: hostCheck.error }, { status: 400 });
  }
  const remoteHost = hostCheck.remoteHost;
  const steps: { step: string; ok: boolean; output?: string }[] = [];

  try {
    // Step 1: Install (only if caller requested install; always use server catalogue command)
    if (install) {
      try {
        const { stdout, stderr } = await runShellStep(remoteHost, harness.install, 180000);
        steps.push({ step: 'install', ok: true, output: (stdout + stderr).trim().slice(-500) });
      } catch (err: unknown) {
        const stderr = (err as { stderr?: string }).stderr;
        steps.push({ step: 'install', ok: false, output: (stderr || String(err)).slice(-500) });
        // Don't fail — install might error if already installed, try verify anyway
      }
    }

    // Step 2: Sync credentials (claude-code only)
    if (harness.id === 'claude-code' && remoteHost) {
      try {
        const synced = await syncClaudeCredentials(remoteHost);
        steps.push({ step: 'credentials', ok: synced, output: synced ? 'synced' : 'no local credentials found' });
      } catch (err: unknown) {
        steps.push({ step: 'credentials', ok: false, output: String(err).slice(-500) });
      }
    }

    // Step 3: Verify (always use server catalogue command)
    let version = '';
    try {
      const { stdout } = await runShellStep(remoteHost, harness.verify, 30000);
      version = stdout.trim();
      steps.push({ step: 'verify', ok: true, output: version });
    } catch (err: unknown) {
      const stderr = (err as { stderr?: string }).stderr;
      steps.push({ step: 'verify', ok: false, output: (stderr || String(err)).slice(-500) });
      return NextResponse.json({ success: false, steps, error: 'Verification failed — harness not found or not working' });
    }

    return NextResponse.json({ success: true, version, steps });
  } catch (err) {
    return NextResponse.json({ success: false, error: String(err), steps }, { status: 500 });
  }
}
