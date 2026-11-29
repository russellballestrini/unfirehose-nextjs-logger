import { NextRequest, NextResponse } from 'next/server';
import { isAllowedHostHeader } from '@/lib/security';

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MULTIPART_UPLOAD_PREFIXES = ['/api/tmux/upload', '/api/todos/attachments'];

function configuredHosts(): string[] {
  const hosts: string[] = [];
  if (process.env.UNFIREHOSE_HOST) hosts.push(process.env.UNFIREHOSE_HOST);
  if (process.env.UNFIREHOSE_BOUND_HOST) hosts.push(process.env.UNFIREHOSE_BOUND_HOST);
  return hosts;
}

function originMatchesHost(origin: string, hostHeader: string): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return parsed.host.toLowerCase() === hostHeader.trim().toLowerCase();
  } catch {
    return false;
  }
}

function isMultipartExemptPath(pathname: string): boolean {
  return MULTIPART_UPLOAD_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

function hasDisallowedBrowserContentType(req: NextRequest): boolean {
  const contentType = req.headers.get('content-type');
  if (contentType) {
    const mediaType = contentType.split(';')[0].trim().toLowerCase();
    return mediaType !== 'application/json';
  }
  const contentLength = req.headers.get('content-length');
  const hasBody =
    (contentLength !== null && contentLength.trim() !== '' && contentLength.trim() !== '0')
    || req.headers.has('transfer-encoding');
  return hasBody;
}

export function middleware(req: NextRequest): NextResponse {
  const hostHeader = req.headers.get('host');
  if (!hostHeader || !isAllowedHostHeader(hostHeader, configuredHosts())) {
    return NextResponse.json({ error: 'Invalid or disallowed Host header' }, { status: 403 });
  }

  const secFetchSite = req.headers.get('sec-fetch-site')?.trim().toLowerCase() ?? null;
  if (secFetchSite === 'cross-site') {
    return NextResponse.json({ error: 'Cross-site request refused' }, { status: 403 });
  }

  const origin = req.headers.get('origin');
  if (origin && !originMatchesHost(origin, hostHeader)) {
    return NextResponse.json({ error: 'Origin mismatch' }, { status: 403 });
  }

  const isStateChanging = STATE_CHANGING_METHODS.has(req.method.toUpperCase());
  const isBrowserRequest = Boolean(origin || secFetchSite);
  if (
    isStateChanging
    && isBrowserRequest
    && !isMultipartExemptPath(req.nextUrl.pathname)
    && hasDisallowedBrowserContentType(req)
  ) {
    return NextResponse.json({ error: 'Content-Type must be application/json' }, { status: 415 });
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/api/:path*'],
};
