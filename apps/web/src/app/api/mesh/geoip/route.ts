import { NextResponse } from 'next/server';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { discoverNodes } from '@unturf/unfirehose/mesh';
import { isValidHost } from '@/lib/security';

const execFileAsync = promisify(execFile);
const IP_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-fA-F:]{2,45})$/;

export interface GeoIPResult {
  hostname: string;
  ip: string;
  city: string;
  region: string;
  regionCode: string;
  country: string;
  countryCode: string;
  isp: string;
  org: string;
  as: string;
  lat: number;
  lon: number;
  timezone: string;
  error?: string;
}

// Cache GeoIP results for 1 hour (keyed by hostname)
const cache = new Map<string, { result: GeoIPResult; ts: number }>();
const CACHE_TTL = 3600_000;

async function getEgressIP(host: string): Promise<string | null> {
  try {
    let raw: string;
    if (host === 'localhost') {
      const res = await fetch('https://ifconfig.me/ip', { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return null;
      raw = (await res.text()).trim();
    } else {
      if (!isValidHost(host)) return null;
      const { stdout } = await execFileAsync(
        'ssh',
        [
          '-o', 'ConnectTimeout=5',
          '-o', 'StrictHostKeyChecking=accept-new',
          '-o', 'BatchMode=yes',
          '--',
          host,
          'curl -fsS --max-time 5 https://ifconfig.me/ip',
        ],
        { encoding: 'utf-8', timeout: 15000 },
      );
      raw = stdout.trim();
    }
    return IP_RE.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

async function lookupGeoIP(ip: string): Promise<Omit<GeoIPResult, 'hostname' | 'ip'> | null> {
  try {
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.success) return null;
    return {
      city: data.city ?? '',
      region: data.region ?? '',
      regionCode: data.region_code ?? '',
      country: data.country ?? '',
      countryCode: data.country_code ?? '',
      isp: data.connection?.isp ?? '',
      org: data.connection?.org ?? '',
      as: data.connection?.asn ? `AS${data.connection.asn}` : '',
      lat: data.latitude ?? 0,
      lon: data.longitude ?? 0,
      timezone: data.timezone?.id ?? '',
    };
  } catch {
    return null;
  }
}

export async function GET() {
  const nodeHosts = discoverNodes();
  const results: GeoIPResult[] = [];

  for (let i = 0; i < nodeHosts.length; i++) {
    const host = nodeHosts[i];
    const cached = cache.get(host);
    if (cached && Date.now() - cached.ts < CACHE_TTL) {
      results.push(cached.result);
      continue;
    }

    const ip = await getEgressIP(host);
    if (!ip) {
      results.push({
        hostname: host,
        ip: '',
        city: '', region: '', regionCode: '', country: '', countryCode: '',
        isp: '', org: '', as: '', lat: 0, lon: 0, timezone: '',
        error: 'Could not determine egress IP',
      });
      continue;
    }

    const geo = await lookupGeoIP(ip);
    if (!geo) {
      results.push({
        hostname: host,
        ip,
        city: '', region: '', regionCode: '', country: '', countryCode: '',
        isp: '', org: '', as: '', lat: 0, lon: 0, timezone: '',
        error: 'GeoIP lookup failed',
      });
      continue;
    }

    const result: GeoIPResult = { hostname: host, ip, ...geo };
    cache.set(host, { result, ts: Date.now() });
    results.push(result);

    if (i < nodeHosts.length - 1) {
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  return NextResponse.json({ nodes: results });
}
