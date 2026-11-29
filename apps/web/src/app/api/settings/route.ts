import { NextRequest, NextResponse } from 'next/server';
import { userInfo } from 'os';
import {
  getAllSettings,
  setSetting,
  deleteSetting,
} from '@unturf/unfirehose/db/ingest';

const SECRET_KEY_RE = /(?:secret|api_key|token|password|private_key)/i;
const MASKED_VALUE_RE = /^\*{4,}/;

function isSecretKey(key: string): boolean {
  return SECRET_KEY_RE.test(key);
}

function maskSecretValue(value: string): string {
  if (!value) return value;
  return value.length <= 8 ? '****' : `****${value.slice(-4)}`;
}

function isMaskedPlaceholderWrite(key: string, value: string): boolean {
  return isSecretKey(key) && MASKED_VALUE_RE.test(value);
}

export async function GET() {
  const settings = getAllSettings();
  const username = userInfo().username;

  // Auto-set display name and handle from system user on first access
  if (!settings.unfirehose_display_name) {
    setSetting('unfirehose_display_name', username);
    settings.unfirehose_display_name = username;
  }
  if (!settings.unfirehose_handle) {
    setSetting('unfirehose_handle', username);
    settings.unfirehose_handle = username;
  }

  const masked: Record<string, string> = {};
  for (const [k, v] of Object.entries(settings)) {
    masked[k] = isSecretKey(k) ? maskSecretValue(v) : v;
  }

  return NextResponse.json({ ...masked, _system_username: username });
}

export async function POST(req: NextRequest) {
  const body = await req.json();
  const { action, key, value } = body;

  if (action === 'set' && key && value !== undefined) {
    const strValue = String(value);
    if (isMaskedPlaceholderWrite(key, strValue)) {
      return NextResponse.json({ ok: true, key, skipped: true });
    }
    setSetting(key, strValue);
    return NextResponse.json({
      ok: true,
      key,
      value: isSecretKey(key) ? maskSecretValue(strValue) : value,
    });
  }

  if (action === 'delete' && key) {
    deleteSetting(key);
    return NextResponse.json({ ok: true, deleted: key });
  }

  // Bulk set
  if (action === 'bulk_set' && body.settings) {
    for (const [k, v] of Object.entries(body.settings)) {
      const strValue = String(v);
      if (isMaskedPlaceholderWrite(k, strValue)) continue;
      setSetting(k, strValue);
    }
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
}

export async function DELETE(req: NextRequest) {
  const { key } = await req.json();
  if (!key) return NextResponse.json({ error: 'key required' }, { status: 400 });
  deleteSetting(key);
  return NextResponse.json({ ok: true });
}
