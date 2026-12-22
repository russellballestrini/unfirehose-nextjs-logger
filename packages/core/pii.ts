import { createHash } from 'crypto';

export interface PIIReplacement {
  token: string;      // e.g. __EMAIL_1__
  piiType: string;    // email, credit_card, ssn, phone, ip
  originalHash: string; // SHA-256 hex of original value (never raw PII)
}

interface PIIPattern {
  piiType: string;
  regex: RegExp;
  validate?: (match: string) => boolean;
}

// Private IPv4 ranges to exclude from IP detection
function isPrivateIP(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => p < 0 || p > 255)) return false;

  // 127.x.x.x (loopback)
  if (parts[0] === 127) return true;
  // 0.0.0.0
  if (parts.every((p) => p === 0)) return true;
  // 10.x.x.x
  if (parts[0] === 10) return true;
  // 192.168.x.x
  if (parts[0] === 192 && parts[1] === 168) return true;
  // 172.16.0.0 – 172.31.255.255
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  // 169.254.x.x (link-local)
  if (parts[0] === 169 && parts[1] === 254) return true;
  // 255.255.255.255 (broadcast)
  if (parts.every((p) => p === 255)) return true;

  return false;
}

// Patterns ordered by specificity (more specific first to avoid partial matches)
const PII_PATTERNS: PIIPattern[] = [
  // Credit card: 13-19 digit sequences with optional separators (spaces, dashes)
  {
    piiType: 'credit_card',
    regex: /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{1,7}\b/g,
  },
  // SSN: exactly NNN-NN-NNNN
  {
    piiType: 'ssn',
    regex: /\b\d{3}-\d{2}-\d{4}\b/g,
  },
  // Phone: US formats — (NNN) NNN-NNNN, NNN-NNN-NNNN, NNN.NNN.NNNN, +1NNNNNNNNNN, etc.
  {
    piiType: 'phone',
    regex: /\b(?:\+?1[-.\s]?)?\(?[2-9]\d{2}\)?[-.\s]?[2-9]\d{2}[-.\s]?\d{4}\b/g,
  },
  // Email
  {
    piiType: 'email',
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
  // IPv4 addresses (public only — private ranges excluded via validate)
  {
    piiType: 'ip',
    regex: /\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b/g,
    validate: (match: string) => !isPrivateIP(match),
  },
];

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Sanitize PII from text using __TYPE_N__ placeholder tokens.
 * Counter N is 1-based, per-type within each text block.
 * Returns sanitized text and replacement metadata (with hashed originals, never raw PII).
 */
export function sanitizePII(text: string): {
  sanitized: string;
  replacements: PIIReplacement[];
} {
  if (!text) return { sanitized: text, replacements: [] };

  const replacements: PIIReplacement[] = [];
  const counters: Record<string, number> = {};

  // Track already-replaced ranges to avoid double-matching
  const replaced: Array<{ start: number; end: number; token: string }> = [];

  for (const pattern of PII_PATTERNS) {
    const regex = new RegExp(pattern.regex.source, pattern.regex.flags);
    let match: RegExpExecArray | null;

    while ((match = regex.exec(text)) !== null) {
      const start = match.index;
      const end = start + match[0].length;

      // Skip if this range overlaps with an already-replaced range
      if (replaced.some((r) => start < r.end && end > r.start)) continue;

      // Skip if validate function exists and rejects the match
      if (pattern.validate && !pattern.validate(match[0])) continue;

      const count = (counters[pattern.piiType] ?? 0) + 1;
      counters[pattern.piiType] = count;
      const token = `__${pattern.piiType.toUpperCase()}_${count}__`;

      replacements.push({
        token,
        piiType: pattern.piiType,
        originalHash: sha256(match[0]),
      });

      replaced.push({ start, end, token });
    }
  }

  // Apply replacements from end to start so indices stay valid
  replaced.sort((a, b) => b.start - a.start);
  let sanitized = text;
  for (const r of replaced) {
    sanitized = sanitized.slice(0, r.start) + r.token + sanitized.slice(r.end);
  }

  return { sanitized, replacements };
}

// Two credential detectors live here on purpose, tuned for opposite costs.
// redactForExport (below the ledger's) is for a file that leaves this
// machine, where a missed key is a leak, so it errs toward redacting.
// findSecrets is for the action ledger's flags, where a false alarm teaches
// people to ignore the flag, so it errs toward precision. Their vendor key
// shapes overlap; keep the two lists in step when a vendor changes one.

// ── Secrets ──────────────────────────────────────────────────────────────────
//
// Credentials, as distinct from personal data. sanitizePII above runs on
// every text block at ingest and these do not join it: redacting a key out
// of a transcript is a decision about what we store, and it belongs to its
// own change. These answer a narrower question for the action ledger — did
// a tool call write a credential into a file, or carry one on a command
// line — and redact them out of what the ledger itself keeps.
//
// Precision over recall. Each pattern is a vendor's published token shape,
// or a credential-named assignment whose value looks random; a placeholder
// like `sk-ant-...` or `API_KEY=your-key-here` never matches.

export interface SecretMatch {
  /** private_key, aws_access_key, github_token, anthropic_key, … */
  kind: string;
  start: number;
  end: number;
}

interface SecretPattern {
  kind: string;
  regex: RegExp;
  /** Which capture group is the secret itself; 0 = the whole match. */
  group?: number;
  validate?: (value: string) => boolean;
}

const PLACEHOLDER = /(?:your|example|placeholder|changeme|dummy|redacted|xxxx|\*\*\*|\.\.\.|<|>|\$\{?|process\.env|os\.environ)/i;

/** A value that reads as random: letters and digits both, not one repeated run. */
function looksRandom(v: string): boolean {
  if (PLACEHOLDER.test(v)) return false;
  if (!/[A-Za-z]/.test(v) || !/\d/.test(v)) return false;
  return new Set(v).size >= 8;
}

// Ordered most specific first; a later pattern never claims a span an
// earlier one already matched (sk-ant- and sk-or-v1- before generic sk-).
const SECRET_PATTERNS: SecretPattern[] = [
  {
    kind: 'private_key',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----|$)/g,
  },
  { kind: 'jwt', regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { kind: 'aws_access_key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'github_token', regex: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g },
  { kind: 'gitlab_token', regex: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { kind: 'anthropic_key', regex: /\bsk-ant-(?:api03-)?[A-Za-z0-9_-]{20,}/g, validate: looksRandom },
  { kind: 'openrouter_key', regex: /\bsk-or-v1-[0-9a-f]{40,}\b/g },
  { kind: 'openai_key', regex: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/g, validate: looksRandom },
  { kind: 'unsandbox_key', regex: /\bunsb-sk-[A-Za-z0-9_-]{16,}/g, validate: looksRandom },
  { kind: 'slack_token', regex: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, validate: looksRandom },
  { kind: 'stripe_key', regex: /\b[sr]k_(?:live|test)_[0-9A-Za-z]{20,}\b/g },
  { kind: 'google_api_key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'huggingface_token', regex: /\bhf_[A-Za-z0-9]{20,}\b/g },
  { kind: 'groq_key', regex: /\bgsk_[A-Za-z0-9]{20,}\b/g },
  { kind: 'perplexity_key', regex: /\bpplx-[A-Za-z0-9]{30,}\b/g },
  { kind: 'npm_token', regex: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: 'pypi_token', regex: /\bpypi-[A-Za-z0-9_-]{40,}\b/g },
  { kind: 'sendgrid_key', regex: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g },
  {
    kind: 'db_url_password',
    regex: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^:\s/]+:([^@\s/]+)@/gi,
    group: 1,
    validate: (v) => !PLACEHOLDER.test(v),
  },
  { kind: 'bearer_token', regex: /\bBearer\s+([A-Za-z0-9._~+/-]{24,}=*)/g, group: 1, validate: looksRandom },
  {
    kind: 'basic_auth',
    regex: /\bAuthorization\s*:\s*Basic\s+([A-Za-z0-9+/]{12,}={0,2})/gi,
    group: 1,
    validate: (v) => !PLACEHOLDER.test(v),
  },
  {
    kind: 'assigned_secret',
    regex: /\b[A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET_?KEY|CLIENT_?SECRET|WEBHOOK_?SECRET|SECRET|API_?KEY|ACCESS_?TOKEN|AUTH_?TOKEN|PRIVATE_?KEY|DATABASE_?URL)[A-Za-z0-9_]*["']?\s*[:=]\s*["']?([^\s"']{8,})/gi,
    group: 1,
    validate: looksRandom,
  },
];

/**
 * One cheap pass that every pattern above needs to pass first: a vendor
 * prefix or a credential-shaped word, case-blind. Ingest runs findSecrets
 * over every tool result, most of which hold none of these, so most texts
 * cost one scan instead of twenty-two. Keep it a superset of SECRET_PATTERNS:
 * pii-secrets.test.ts holds every pattern's example to it.
 */
const MAY_HOLD_SECRET = /PRIVATE KEY|eyJ|AKIA|ASIA|gh[pousr]_|github_pat_|glpat-|sk-|unsb-sk-|xox[abposr]-|_(?:live|test)_|AIza|hf_|gsk_|pplx-|npm_|pypi-|SG\.|Bearer|Basic\s|(?:postgres|mysql|mariadb|mongodb|redis|amqp)[a-z+]*:\/\/|passw|secret|api_?key|access_?token|auth_?token|private_?key|database_?url/i;

export function mayHoldSecret(text: string): boolean {
  return Boolean(text) && MAY_HOLD_SECRET.test(text);
}

/** Every credential in `text`, by kind and span. Spans never overlap. */
export function findSecrets(text: string): SecretMatch[] {
  if (!text || !MAY_HOLD_SECRET.test(text)) return [];
  const found: SecretMatch[] = [];
  for (const p of SECRET_PATTERNS) {
    const regex = new RegExp(p.regex.source, p.regex.flags);
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      const value = p.group ? m[p.group] : m[0];
      if (!value) continue;
      const start = p.group ? m.index + m[0].lastIndexOf(value) : m.index;
      const end = start + value.length;
      if (found.some((f) => start < f.end && end > f.start)) continue;
      if (p.validate && !p.validate(value)) continue;
      found.push({ kind: p.kind, start, end });
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

/** `text` with each credential replaced by `__SECRET_<KIND>__`. */
export function redactSecrets(text: string): string {
  const hits = findSecrets(text);
  let out = text;
  for (const h of [...hits].reverse()) {
    out = out.slice(0, h.start) + `__SECRET_${h.kind.toUpperCase()}__` + out.slice(h.end);
  }
  return out;
}

// ── Export redaction: secrets, home paths, then PII ──────────────────────────
//
// sanitizePII is what ingest applies before a row is stored, and it covers
// people (emails, phones, cards, SSNs, public IPs). A file that leaves this
// machine, such as a training set, also has to lose credentials and the
// username in every home path, which ingest keeps on purpose (a session page
// that cannot show `/home/fox/git/x` cannot link to it). So an export runs
// redactForExport: secrets first, while their shape is intact, then home
// paths, then sanitizePII. Each is replaced by a `__TYPE_N__` token, never
// dropped, so a sentence keeps its shape and a reader can see something was
// there.

/**
 * Only the secret goes and its surroundings stay: every regex here has three
 * groups, (before)(secret)(after), and the first and last are written back.
 */
interface ExportSecretPattern {
  piiType: string;
  regex: RegExp;
}

/** A token this module wrote. A redaction never redacts one again. */
const CONTAINS_TOKEN_RE = /__[A-Z_]+_\d+__/;

/** Start of text, or a character a key cannot contain: where a key may begin. */
const KEY_START = '(^|[^A-Za-z0-9_-])';

const KEY_PREFIXES = [
  'sk-ant-(?:api03-)?[A-Za-z0-9_-]{20,}',            // Anthropic
  'sk-or-v1-[0-9a-f]{40,}',                          // OpenRouter (before generic sk-)
  'sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}', // OpenAI and look-alikes
  'gh[pousr]_[A-Za-z0-9]{30,}',                      // GitHub
  'github_pat_[A-Za-z0-9_]{30,}',                    // GitHub fine-grained
  'glpat-[A-Za-z0-9_-]{20,}',                        // GitLab
  'xox[abposr]-[A-Za-z0-9-]{10,}',                   // Slack
  '(?:AKIA|ASIA)[0-9A-Z]{16}',                       // AWS access key id
  'AIza[0-9A-Za-z_-]{35}',                           // Google
  'npm_[A-Za-z0-9]{36}',                             // npm
  'pypi-[A-Za-z0-9_-]{40,}',                         // PyPI
  'hf_[A-Za-z0-9]{20,}',                             // Hugging Face
  'gsk_[A-Za-z0-9]{20,}',                            // Groq
  'pplx-[A-Za-z0-9]{30,}',                           // Perplexity
  'unsb-(?:sk|pk)-[A-Za-z0-9-]{8,}',                 // unsandbox
  '(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}',     // Stripe
  'SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}',    // SendGrid
];

const EXPORT_CREDENTIAL_PATTERNS: ExportSecretPattern[] = [
  {
    // A truncated block (no END line) still goes, to the end of the text.
    piiType: 'private_key',
    regex: /()(-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$))()/g,
  },
  {
    piiType: 'jwt',
    regex: new RegExp(`${KEY_START}(eyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,})()`, 'g'),
  },
  {
    piiType: 'api_key',
    regex: new RegExp(`${KEY_START}(${KEY_PREFIXES.join('|')})()`, 'g'),
  },
  {
    piiType: 'bearer_token',
    regex: /(\b(?:Bearer|Basic|Token)\s+)([A-Za-z0-9._~+/=-]{16,})()/gi,
  },
  {
    // scheme://user:password@host: the password goes, user and host stay.
    piiType: 'url_credentials',
    regex: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)([^\s@/]+)(@)/gi,
  },
  {
    // api_key=…, "password": "…", GITHUB_TOKEN=…, client_secret: …, WEBHOOK_SECRET=…
    piiType: 'secret_assignment',
    regex: /((?:api[_-]?key|secret[_-]?key|client[_-]?secret|webhook[_-]?secret|private[_-]?key|database[_-]?url|secret|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|password|passwd)["']?\s*[:=]\s*["']?)([^\s"'`,;)}\]]{8,})()/gi,
  },
];

const EXPORT_HOME_PATH_PATTERNS: ExportSecretPattern[] = [
  {
    // /home/<user>/, /Users/<user>/, C:\Users\<user>\: the username goes,
    // the path keeps its shape.
    piiType: 'home_path',
    regex: /((?:^|[^A-Za-z0-9_.~-])(?:\/home\/|\/Users\/|[A-Za-z]:\\{1,2}Users\\{1,2}))([^/\\\s"'`:;,)}\]]+)()/g,
  },
  {
    // An encoded project dir, as Claude Code names them: -home-<user>-git-x
    piiType: 'home_path',
    regex: /((?:^|[\s/"'=`(])-(?:home|Users)-)([A-Za-z0-9_.]+)(-)/g,
  },
];

const EXPORT_SECRET_PATTERNS: ExportSecretPattern[] = [
  ...EXPORT_CREDENTIAL_PATTERNS,
  ...EXPORT_HOME_PATH_PATTERNS,
];

export interface RedactionPreview {
  kind: string;
  token: string;
  /** ~30 chars of already-redacted surrounding context around `token` (never raw secrets). */
  snippet: string;
}

export interface RedactExportOptions {
  /** Rewrite /home/<user>/..., /Users/<user>/..., C:\Users\<user>\..., and optional projectRoot to /workspace/<slug>/... */
  obfuscatePaths?: boolean;
  /** Optional absolute project root path to rewrite when obfuscatePaths is true. */
  projectRoot?: string;
  /** Optional project slug appended to /workspace/<slug> when obfuscatePaths is true. */
  projectSlug?: string;
  /** Case-insensitive literal sensitive strings replaced with __CUSTOM_N__ (terms shorter than 3 chars ignored). */
  customTerms?: string[];
  /** When true, populate `previews` with already-redacted context snippets. */
  capturePreviews?: boolean;
}

export interface RedactSecretsAndPIIOptions {
  customTerms?: string[];
  obfuscatePaths?: boolean;
  projectRoot?: string;
  projectSlug?: string;
}

export interface ExportRedaction {
  text: string;
  /** Redactions made in this text, by type (api_key, email, home_path, …). */
  counts: Record<string, number>;
  /** Populated only when `capturePreviews: true`. */
  previews?: RedactionPreview[];
}

interface RedactionState {
  counts: Record<string, number>;
  replacements: PIIReplacement[];
  seen: Map<string, string>;
  next: Record<string, number>;
  createdTokens: Set<string>;
  extraLiterals: Array<{ kind: string; token: string }>;
}

function createRedactionState(): RedactionState {
  return {
    counts: {},
    replacements: [],
    seen: new Map(),
    next: {},
    createdTokens: new Set(),
    extraLiterals: [],
  };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function allocateToken(state: RedactionState, piiType: string, keyValue: string, rawOriginal: string): string {
  state.counts[piiType] = (state.counts[piiType] ?? 0) + 1;
  const key = `${piiType}\u0000${keyValue}`;
  let token = state.seen.get(key);
  if (!token) {
    state.next[piiType] = (state.next[piiType] ?? 0) + 1;
    token = `__${piiType.toUpperCase()}_${state.next[piiType]}__`;
    state.seen.set(key, token);
    state.createdTokens.add(token);
  }
  state.replacements.push({ token, piiType, originalHash: sha256(rawOriginal) });
  return token;
}

function applyExportPatterns(text: string, patterns: ExportSecretPattern[], state: RedactionState): string {
  let out = text;
  for (const pattern of patterns) {
    const regex = new RegExp(pattern.regex.source, pattern.regex.flags);
    out = out.replace(regex, (whole: string, before: string, secret: string, after: string) => {
      if (CONTAINS_TOKEN_RE.test(secret)) return whole;
      const token = allocateToken(state, pattern.piiType, secret, secret);
      return `${before}${token}${after}`;
    });
  }
  return out;
}

function recordPathObfuscation(state: RedactionState, rawOriginal: string, workspaceBase: string): void {
  state.counts.home_path = (state.counts.home_path ?? 0) + 1;
  state.replacements.push({ token: workspaceBase, piiType: 'home_path', originalHash: sha256(rawOriginal) });
  if (!state.extraLiterals.some((e) => e.token === workspaceBase)) {
    state.extraLiterals.push({ kind: 'home_path', token: workspaceBase });
  }
}

function obfuscatePathsInText(
  text: string,
  opts: { projectRoot?: string; projectSlug?: string },
  state: RedactionState,
): string {
  const cleanSlug = opts.projectSlug?.replace(/^\/+|\/+$/g, '') ?? '';
  const workspaceBase = cleanSlug ? `/workspace/${cleanSlug}` : '/workspace';
  let out = text;

  if (opts.projectRoot) {
    const trimmedRoot = opts.projectRoot.replace(/[/\\]+$/, '');
    if (trimmedRoot.length >= 2) {
      const rootRe = new RegExp(escapeRegex(trimmedRoot), 'g');
      out = out.replace(rootRe, (match) => {
        recordPathObfuscation(state, match, workspaceBase);
        return workspaceBase;
      });
    }
  }

  // Unix /home/<user> and /Users/<user>
  out = out.replace(
    /(^|[^A-Za-z0-9_.~-])(?:\/home|\/Users)\/([^/\\\s"'`:;,)}\]]+)/g,
    (_whole, before: string, user: string) => {
      recordPathObfuscation(state, user, workspaceBase);
      return `${before}${workspaceBase}`;
    },
  );

  // Windows C:\Users\<user> (normalize trailing backslashes in the same path token)
  out = out.replace(
    /(^|[^A-Za-z0-9_.~-])[A-Za-z]:\\{1,2}Users\\{1,2}([^/\\\s"'`:;,)}\]]+)((?:\\[^\s"'`:;,)}\]]*)?)/g,
    (_whole, before: string, user: string, tail: string) => {
      recordPathObfuscation(state, user, workspaceBase);
      return `${before}${workspaceBase}${tail.replace(/\\+/g, '/')}`;
    },
  );

  // Encoded project dir: -home-<user>- or -Users-<user>-
  const encodedBase = cleanSlug ? `-workspace-${cleanSlug}-` : '-workspace-';
  out = out.replace(
    /(^|[\s/"'=`(])-(?:home|Users)-([A-Za-z0-9_.]+)-/g,
    (_whole, before: string, user: string) => {
      recordPathObfuscation(state, user, encodedBase);
      return `${before}${encodedBase}`;
    },
  );

  return out;
}

function normalizeCustomTerms(terms?: string[]): string[] {
  if (!terms || terms.length === 0) return [];
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of terms) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.length < 3) continue;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    unique.push(trimmed);
  }
  return unique.sort((a, b) => b.length - a.length);
}

function applyCustomTerms(text: string, customTerms: string[] | undefined, state: RedactionState): string {
  const terms = normalizeCustomTerms(customTerms);
  if (terms.length === 0) return text;

  const held: string[] = [];
  let out = text.replace(/__[A-Z_]+_\d+__/g, (t) => `\uE000${held.push(t) - 1}\uE001`);
  const pattern = new RegExp(terms.map(escapeRegex).join('|'), 'gi');
  out = out.replace(pattern, (match) => allocateToken(state, 'custom', match.toLowerCase(), match));
  return out.replace(/\uE000(\d+)\uE001/g, (m: string, i: string) => held[Number(i)] ?? m);
}

function extractContextSnippet(text: string, start: number, end: number, radius = 30): string {
  const from = Math.max(0, start - radius);
  const to = Math.min(text.length, end + radius);
  const prefix = from > 0 ? '…' : '';
  const suffix = to < text.length ? '…' : '';
  return `${prefix}${text.slice(from, to)}${suffix}`;
}

function buildPreviews(redactedText: string, state: RedactionState): RedactionPreview[] {
  const previews: RedactionPreview[] = [];
  const tokenRe = /__([A-Z_]+)_\d+__/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(redactedText)) !== null) {
    const token = m[0];
    if (!state.createdTokens.has(token)) continue;
    previews.push({
      kind: m[1].toLowerCase(),
      token,
      snippet: extractContextSnippet(redactedText, m.index, m.index + token.length),
    });
  }
  for (const extra of state.extraLiterals) {
    let idx = redactedText.indexOf(extra.token);
    while (idx !== -1) {
      previews.push({
        kind: extra.kind,
        token: extra.token,
        snippet: extractContextSnippet(redactedText, idx, idx + extra.token.length),
      });
      idx = redactedText.indexOf(extra.token, idx + extra.token.length);
    }
  }
  return previews;
}

function runRedactionPipeline(
  text: string,
  opts: {
    includeDefaultHomePaths: boolean;
    obfuscatePaths?: boolean;
    projectRoot?: string;
    projectSlug?: string;
    customTerms?: string[];
  },
): { text: string; state: RedactionState } {
  const state = createRedactionState();
  if (!text) return { text, state };

  const patterns = !opts.obfuscatePaths && opts.includeDefaultHomePaths
    ? EXPORT_SECRET_PATTERNS
    : EXPORT_CREDENTIAL_PATTERNS;
  let out = applyExportPatterns(text, patterns, state);
  if (opts.obfuscatePaths) {
    out = obfuscatePathsInText(out, opts, state);
  }

  // Our tokens are word characters, so `https://admin:__URL_CREDENTIALS_1__@db.example.com`
  // would read as an email to sanitizePII. Each token sits behind a
  // private-use placeholder while it runs, then comes back.
  const held: string[] = [];
  out = out.replace(/__[A-Z_]+_\d+__/g, (t) => `\uE000${held.push(t) - 1}\uE001`);
  const { sanitized, replacements } = sanitizePII(out);
  for (const r of replacements) {
    state.counts[r.piiType] = (state.counts[r.piiType] ?? 0) + 1;
    state.replacements.push(r);
    state.createdTokens.add(r.token);
  }
  out = sanitized.replace(/\uE000(\d+)\uE001/g, (m: string, i: string) => held[Number(i)] ?? m);
  out = applyCustomTerms(out, opts.customTerms, state);
  return { text: out, state };
}

/**
 * Redact a string for a file that leaves this machine: credentials, the
 * username in home paths (or full /workspace path obfuscation), PII, and
 * optional custom terms. Tokens are numbered per type within one call.
 */
export function redactForExport(text: string, opts?: RedactExportOptions): ExportRedaction {
  if (!text) {
    return opts?.capturePreviews ? { text, counts: {}, previews: [] } : { text, counts: {} };
  }
  const { text: out, state } = runRedactionPipeline(text, {
    includeDefaultHomePaths: true,
    obfuscatePaths: opts?.obfuscatePaths,
    projectRoot: opts?.projectRoot,
    projectSlug: opts?.projectSlug,
    customTerms: opts?.customTerms,
  });
  if (opts?.capturePreviews) {
    return { text: out, counts: state.counts, previews: buildPreviews(out, state) };
  }
  return { text: out, counts: state.counts };
}

/**
 * Redact credentials, PII, optional custom terms, and optional path obfuscation
 * while returning hashed PIIReplacement metadata for backfill persistence.
 */
export function redactSecretsAndPII(
  text: string,
  opts?: RedactSecretsAndPIIOptions,
): {
  sanitized: string;
  replacements: PIIReplacement[];
  counts: Record<string, number>;
} {
  if (!text) return { sanitized: text, replacements: [], counts: {} };
  const { text: sanitized, state } = runRedactionPipeline(text, {
    includeDefaultHomePaths: false,
    obfuscatePaths: opts?.obfuscatePaths,
    projectRoot: opts?.projectRoot,
    projectSlug: opts?.projectSlug,
    customTerms: opts?.customTerms,
  });
  return { sanitized, replacements: state.replacements, counts: state.counts };
}

// ── Suspicious High-Entropy String Audit ─────────────────────────────────────

export interface SuspiciousFinding {
  /** Masked preview like `ab12…xy90` — never the raw string. */
  masked: string;
  /** Shannon entropy in bits per character (rounded to 2 decimals). */
  entropy: number;
  /** Surrounding context with the suspicious token replaced by `masked`. */
  snippet: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PURE_HEX_RE = /^[0-9a-f]{20,}$/i;
const PLACEHOLDER_TOKEN_RE = /^__(?:[A-Z_]+_\d+|SECRET_[A-Z_]+)__$/;

function shannonEntropy(s: string): number {
  const freq = new Map<string, number>();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / s.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isFilePathLike(s: string): boolean {
  if (/^(?:\/|\.\/|\.\.\/|~\/|[A-Za-z]:\\)/.test(s)) return true;
  const slashCount = (s.match(/\//g) ?? []).length;
  return slashCount >= 2;
}

function isIgnoredAuditToken(s: string): boolean {
  if (PLACEHOLDER_TOKEN_RE.test(s) || CONTAINS_TOKEN_RE.test(s)) return true;
  if (s.includes('://')) return true;
  if (UUID_RE.test(s) || PURE_HEX_RE.test(s)) return true;
  return isFilePathLike(s);
}

function hasMixedClasses(s: string): boolean {
  return /[A-Za-z]/.test(s) && /[0-9_\-+=/!@#$%^&*.~]/.test(s);
}

function maskSuspicious(s: string): string {
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

/**
 * Scan already-redacted text for leftover high-entropy strings that may be
 * unrecognised secrets. Never returns raw candidate values.
 */
export function auditSuspiciousStrings(redactedText: string, maxFindings = 20): SuspiciousFinding[] {
  if (!redactedText || maxFindings <= 0) return [];
  const findings: SuspiciousFinding[] = [];
  const seen = new Set<string>();
  const tokenRe = /[^\s"'`,;(){}\[\]<>]{20,}/g;
  let m: RegExpExecArray | null;

  while ((m = tokenRe.exec(redactedText)) !== null && findings.length < maxFindings) {
    const candidate = m[0];
    if (seen.has(candidate) || isIgnoredAuditToken(candidate) || !hasMixedClasses(candidate)) continue;
    const entropy = shannonEntropy(candidate);
    if (entropy < 4.0) continue;

    seen.add(candidate);
    const masked = maskSuspicious(candidate);
    const from = Math.max(0, m.index - 30);
    const to = Math.min(redactedText.length, m.index + candidate.length + 30);
    const before = redactedText.slice(from, m.index);
    const after = redactedText.slice(m.index + candidate.length, to);
    const prefix = from > 0 ? '…' : '';
    const suffix = to < redactedText.length ? '…' : '';
    findings.push({
      masked,
      entropy: Math.round(entropy * 100) / 100,
      snippet: `${prefix}${before}${masked}${after}${suffix}`,
    });
  }
  return findings;
}
