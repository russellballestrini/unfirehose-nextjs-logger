import { NextRequest, NextResponse } from 'next/server';
import { execFile } from 'child_process';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import { hostIntegration, integrationOff } from '@/integrations/server';
import { isSafeId, isValidHost } from '@/lib/security';

const execFileAsync = promisify(execFile);

const MAX_BYTES = 50 * 1024 * 1024; // 50 MB
const SSH_OPTS = ['-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10'];

function sanitizeName(rawName: string): string | null {
  if (!rawName || rawName === '.' || rawName === '..' || rawName.includes('..') || rawName.includes('/') || rawName.includes('\\')) {
    return null;
  }
  const safe = rawName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 128);
  if (!safe || safe === '.' || safe === '..') return null;
  return safe;
}

export async function POST(request: NextRequest) {
  try {
    const formData = await request.formData();
    const file = formData.get('file') as File | null;
    const session = formData.get('session') as string | null;
    const host = (formData.get('host') as string | null) || undefined;

    if (!file) return NextResponse.json({ error: 'file required' }, { status: 400 });
    if (file.size > MAX_BYTES) {
      return NextResponse.json({ error: 'file too large (max 50 MB)' }, { status: 413 });
    }
    if (!session || !isSafeId(session) || session.startsWith('-')) {
      return NextResponse.json({ error: 'valid session required' }, { status: 400 });
    }

    const safeName = sanitizeName(file.name);
    if (!safeName) {
      return NextResponse.json({ error: 'invalid filename' }, { status: 400 });
    }

    const hosted = hostIntegration(host);
    if (hosted && !hosted.enabled) return integrationOff(hosted.id);
    if (host && host !== 'localhost' && !hosted && !isValidHost(host)) {
      return NextResponse.json({ error: 'invalid host' }, { status: 400 });
    }

    const bytes = await file.arrayBuffer();
    const buf = Buffer.from(bytes);
    if (buf.byteLength > MAX_BYTES) {
      return NextResponse.json({ error: 'file too large (max 50 MB)' }, { status: 413 });
    }

    // ── A container an integration owns: it writes the file in ───────────
    if (hosted?.server.upload) {
      return hosted.server.upload(session, safeName, buf);
    }

    // ── tmux (local / SSH) ─────────────────────────────────────────────────
    const isRemote = Boolean(host && host !== 'localhost');
    const stageDir = await mkdtemp(join(tmpdir(), 'unfirehose-upload-'));
    const stagedPath = join(stageDir, safeName);
    await writeFile(stagedPath, buf, { mode: 0o600 });

    if (!isRemote) {
      return NextResponse.json({ ok: true, path: stagedPath, name: safeName });
    }

    try {
      const remoteDir = '/tmp/input';
      const remotePath = `${remoteDir}/${safeName}`;
      await execFileAsync('ssh', [...SSH_OPTS, '--', host!, `umask 077 && mkdir -p ${remoteDir}`]);
      await execFileAsync('scp', [...SSH_OPTS, '--', stagedPath, `${host}:${remotePath}`]);
      return NextResponse.json({ ok: true, path: remotePath, name: safeName });
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  } catch (err: unknown) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
