import { NextRequest, NextResponse } from 'next/server';
import { mkdir, readFile, writeFile, readdir, rename } from 'fs/promises';
import { createHash, randomBytes } from 'crypto';
import { homedir } from 'os';
import path from 'path';
import { isValidHost } from '@/lib/security';

const SSH_DIR = path.join(homedir(), '.ssh');
const SSH_CONFIG = path.join(SSH_DIR, 'config');

const UNSAFE_FIELD_RE = /[\r\n\0\s]/;
const IPV6_RE = /^[0-9a-fA-F:]+$/;
const PORT_RE = /^\d{1,5}$/;
const USER_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;
const IDENTITY_FILE_RE = /^[A-Za-z0-9~._/][A-Za-z0-9~._/-]{0,255}$/;
const MANAGED_DIRECTIVE_RE = /^\s*(?:HostName|Port|User|IdentityFile|ForwardAgent)\s+/i;

interface SshHost {
  name: string;
  hostname?: string;
  port?: string;
  user?: string;
  identityFile?: string;
  forwardAgent?: string;
  raw: string; // full block text for round-tripping
}

function parseSshConfig(text: string): SshHost[] {
  const hosts: SshHost[] = [];
  const blocks = text.split(/^(?=Host\s)/m);

  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;

    const hostMatch = trimmed.match(/^Host\s+(.+)/m);
    if (!hostMatch) continue;

    const name = hostMatch[1].trim().split(/\s+/)[0];
    if (name.includes('*')) continue; // skip wildcard blocks

    const get = (key: string) => {
      const m = trimmed.match(new RegExp(`^\\s*${key}\\s+(.+)`, 'mi'));
      return m?.[1]?.trim();
    };

    hosts.push({
      name,
      hostname: get('HostName') || get('Hostname'),
      port: get('Port'),
      user: get('User'),
      identityFile: get('IdentityFile'),
      forwardAgent: get('ForwardAgent'),
      raw: trimmed,
    });
  }

  return hosts;
}

function extractExtraDirectives(rawBlock: string): string[] {
  const lines = rawBlock.split('\n').slice(1); // skip `Host ...` line
  return lines.filter((line) => line.trim() !== '' && !MANAGED_DIRECTIVE_RE.test(line));
}

function serializeHost(
  host: { name: string; hostname?: string; port?: string; user?: string; identityFile?: string; forwardAgent?: string },
  extraLines: string[] = [],
): string {
  const lines = [`Host ${host.name}`];
  if (host.hostname) lines.push(`    HostName ${host.hostname}`);
  if (host.port) lines.push(`    Port ${host.port}`);
  if (host.user) lines.push(`    User ${host.user}`);
  if (host.identityFile) lines.push(`    IdentityFile ${host.identityFile}`);
  if (host.forwardAgent) lines.push(`    ForwardAgent ${host.forwardAgent}`);
  for (const extra of extraLines) lines.push(extra);
  return lines.join('\n');
}

function hashConfig(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

async function readConfig(): Promise<string> {
  try {
    return await readFile(SSH_CONFIG, 'utf-8');
  } catch {
    return '';
  }
}

// Atomic write: temp file + rename so a concurrent reader never sees a torn
// config and a crash mid-write never truncates it.
async function writeConfigAtomic(text: string): Promise<void> {
  await mkdir(SSH_DIR, { recursive: true, mode: 0o700 });
  const tmp = path.join(SSH_DIR, `.config.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  await writeFile(tmp, text, { mode: 0o600 });
  await rename(tmp, SSH_CONFIG);
}

function isCleanOptional(v: unknown): v is string | undefined {
  if (v === undefined || v === '') return true;
  return typeof v === 'string' && !UNSAFE_FIELD_RE.test(v);
}

function validateHostFields(body: Record<string, unknown>): string | null {
  const { name, originalName, hostname, port, user, identityFile, forwardAgent } = body;
  if (!isValidHost(name)) return 'Invalid host name';
  if (originalName !== undefined && !isValidHost(originalName)) return 'Invalid original host name';

  for (const [label, value] of Object.entries({ hostname, port, user, identityFile, forwardAgent })) {
    if (!isCleanOptional(value)) return `Invalid ${label}`;
  }
  if (typeof hostname === 'string' && hostname) {
    const validV6 = hostname.includes(':') && IPV6_RE.test(hostname);
    if (!validV6 && !isValidHost(hostname)) return 'Invalid hostname';
  }
  if (typeof port === 'string' && port) {
    const n = Number(port);
    if (!PORT_RE.test(port) || n < 1 || n > 65535) return 'Invalid port';
  }
  if (typeof user === 'string' && user && !USER_RE.test(user)) {
    return 'Invalid user';
  }
  if (typeof identityFile === 'string' && identityFile && (!IDENTITY_FILE_RE.test(identityFile) || identityFile.includes('..'))) {
    return 'Invalid identityFile';
  }
  if (typeof forwardAgent === 'string' && forwardAgent && forwardAgent !== 'yes' && forwardAgent !== 'no') {
    return 'Invalid forwardAgent';
  }
  return null;
}

function conflict(configText: string) {
  return NextResponse.json(
    { error: 'SSH config changed on disk since it was loaded', hosts: parseSshConfig(configText), hash: hashConfig(configText) },
    { status: 409 },
  );
}

// GET — list hosts + available keys + content hash for optimistic concurrency
export async function GET() {
  const configText = await readConfig();
  const hosts = parseSshConfig(configText);

  let keys: string[] = [];
  try {
    const files = await readdir(SSH_DIR);
    keys = files.filter((f) => f.endsWith('.pub')).map((f) => f.replace('.pub', ''));
  } catch {
    // no .ssh dir
  }

  return NextResponse.json({ hosts, keys, hash: hashConfig(configText) });
}

// POST — add, update, or rename a host entry.
export async function POST(request: NextRequest) {
  const body = await request.json();
  const err = validateHostFields(body);
  if (err) {
    return NextResponse.json({ error: err }, { status: 400 });
  }

  const { name, hostname, port, user, identityFile, forwardAgent, originalName, hash } = body;
  const configText = await readConfig();
  if (hash && hash !== hashConfig(configText)) {
    return conflict(configText);
  }

  const hosts = parseSshConfig(configText);
  const targetName = originalName ?? name;
  const existing = hosts.find((h) => h.name === targetName);

  if (originalName && originalName !== name && hosts.some((h) => h.name === name)) {
    return NextResponse.json({ error: `Host "${name}" already exists` }, { status: 400 });
  }

  const extras = existing ? extractExtraDirectives(existing.raw) : [];
  const newBlock = serializeHost({ name, hostname, port, user, identityFile, forwardAgent }, extras);

  let newConfig: string;
  if (existing) {
    const idx = configText.indexOf(existing.raw);
    if (idx === -1) return conflict(configText);
    newConfig = configText.slice(0, idx) + newBlock + configText.slice(idx + existing.raw.length);
  } else {
    const prefix = configText.trimEnd();
    newConfig = prefix ? prefix + '\n\n' + newBlock + '\n' : newBlock + '\n';
  }

  await writeConfigAtomic(newConfig);

  return NextResponse.json({
    ok: true,
    host: { name, hostname, port, user, identityFile, forwardAgent },
    hash: hashConfig(newConfig),
  });
}

// DELETE — remove a host entry (same hash precondition as POST)
export async function DELETE(request: NextRequest) {
  const body = await request.json();
  const { name, hash } = body;

  if (!name || typeof name !== 'string' || !isValidHost(name)) {
    return NextResponse.json({ error: 'Missing host name' }, { status: 400 });
  }

  const configText = await readConfig();
  if (!configText) {
    return NextResponse.json({ error: 'No SSH config found' }, { status: 404 });
  }
  if (hash && hash !== hashConfig(configText)) {
    return conflict(configText);
  }

  const hosts = parseSshConfig(configText);
  const existing = hosts.find((h) => h.name === name);
  if (!existing) {
    return NextResponse.json({ error: 'Host not found' }, { status: 404 });
  }

  const idx = configText.indexOf(existing.raw);
  if (idx === -1) return conflict(configText);
  const removed = configText.slice(0, idx) + configText.slice(idx + existing.raw.length);
  const newConfig = removed.replace(/\n{3,}/g, '\n\n').trim() + '\n';
  await writeConfigAtomic(newConfig);

  return NextResponse.json({ ok: true, hash: hashConfig(newConfig) });
}
