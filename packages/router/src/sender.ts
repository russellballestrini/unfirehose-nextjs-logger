import { request as httpsRequest } from 'https';
import { request as httpRequest } from 'http';
import { URL } from 'url';

export interface SendResult {
  accepted: number;
  errors: number;
  statusCode: number;
}

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 2000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function assertSafeEndpoint(endpoint: string): URL {
  const url = new URL(endpoint);
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) return url;
  throw new Error(`Refusing non-HTTPS endpoint for non-loopback host: ${url.origin}`);
}

export async function sendBatch(
  endpoint: string,
  apiKey: string,
  lines: string[]
): Promise<SendResult> {
  const url = assertSafeEndpoint(endpoint);
  const body = lines.join('\n');
  let lastError: unknown = null;
  let lastStatus = 0;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const result = await doPost(url, apiKey, body);
      if (result.statusCode >= 200 && result.statusCode < 300) {
        return result;
      }
      if (result.statusCode === 401) {
        // Bad key — don't retry
        return result;
      }
      lastStatus = result.statusCode;
      lastError = new Error(`HTTP ${result.statusCode}`);
    } catch (err) {
      lastError = err;
    }

    if (attempt < MAX_RETRIES - 1) {
      const delay = BASE_DELAY_MS * Math.pow(2, attempt);
      await new Promise(r => setTimeout(r, delay));
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`sendBatch failed after ${MAX_RETRIES} attempts (status ${lastStatus})`);
}

function doPost(
  url: URL,
  apiKey: string,
  body: string
): Promise<SendResult> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const doReq = isHttps ? httpsRequest : httpRequest;

    const req = doReq(
      {
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: url.pathname + url.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-ndjson',
          'Authorization': `Bearer ${apiKey}`,
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: 30000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let settled = false;
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          res.destroy();
          reject(err);
        };
        res.on('error', fail);
        res.on('data', (chunk: Buffer) => {
          if (settled) return;
          totalBytes += chunk.length;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            fail(new Error(`Response exceeded ${MAX_RESPONSE_BYTES} byte limit`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const data = Buffer.concat(chunks).toString('utf-8');
          try {
            const parsed = JSON.parse(data);
            resolve({
              accepted: parsed.accepted ?? 0,
              errors: parsed.errors ?? 0,
              statusCode: res.statusCode ?? 0,
            });
          } catch {
            resolve({ accepted: 0, errors: 0, statusCode: res.statusCode ?? 0 });
          }
        });
      }
    );

    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.write(body);
    req.end();
  });
}
