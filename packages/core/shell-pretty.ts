// A bash one-liner laid out as a script a person can read.
//
// A harness writes `cd x && make test 2>&1 | tail -3; echo done` on one
// line because the tool takes one string. Reading forty of those in a
// feed is the thing nobody does. This splits a command at its top-level
// control operators — `;` `&&` `||` `|` `&` — one statement per line,
// a `;` kept at the end of the line it ended, continuation operators
// leading the next line the way a shell script is written by hand, and
// indents the bodies of if/for/while/case. It
// touches nothing inside quotes, `$( )`, `( )`, `{ }`, backticks or a
// heredoc body, so a command it reformats still means the same thing.
// Pure, idempotent (pretty(pretty(x)) === pretty(x)) and fail-open: an
// unbalanced quote leaves the text as it came.

const OPENERS: Record<string, string> = { '(': ')', '{': '}', '[': ']' };

/** Words that close a body and are written at the parent indent. */
const BODY_CLOSE = new Set(['fi', 'done', 'esac']);

export interface ShellPiece { text: string; joiner: '' | ';' | '&&' | '||' | '|' | '&' | '|&' }
type Piece = ShellPiece;

interface HeredocSpec { tag: string; stripTabs: boolean }

interface SplitState {
  pieces: Piece[];
  buf: string;
  i: number;
  depth: string[];
  heredoc: HeredocSpec | null;
  pendingHeredoc: HeredocSpec | null;
}

type TokenResult = 'handled' | 'unterminated' | 'none';

function pushPiece(s: SplitState, joiner: Piece['joiner']) {
  s.pieces.push({ text: s.buf, joiner });
  s.buf = '';
}

function consumeHeredocLine(src: string, s: SplitState) {
  const nl = src.indexOf('\n', s.i);
  const line = nl === -1 ? src.slice(s.i) : src.slice(s.i, nl);
  const probe = s.heredoc!.stripTabs ? line.replace(/^\t+/, '') : line;
  s.buf += nl === -1 ? line : line + '\n';
  s.i = nl === -1 ? src.length : nl + 1;
  if (probe === s.heredoc!.tag) s.heredoc = null;
}

function consumeDoubleQuote(src: string, s: SplitState): TokenResult {
  let j = s.i + 1;
  while (j < src.length) {
    if (src[j] === '\\') { j += 2; continue; }
    if (src[j] === '"') {
      s.buf += src.slice(s.i, j + 1);
      s.i = j + 1;
      return 'handled';
    }
    j++;
  }
  return 'unterminated';
}

function consumeQuotedOrEscape(src: string, s: SplitState): TokenResult {
  const c = src[s.i];
  if (c === "'" || c === '`') {
    const end = src.indexOf(c, s.i + 1);
    if (end === -1) return 'unterminated';
    s.buf += src.slice(s.i, end + 1);
    s.i = end + 1;
    return 'handled';
  }
  if (c === '"') return consumeDoubleQuote(src, s);
  if (c === '\\') {
    s.buf += src.slice(s.i, s.i + 2);
    s.i += 2;
    return 'handled';
  }
  return 'none';
}

function consumeComment(src: string, s: SplitState): boolean {
  if (src[s.i] !== '#') return false;
  if (s.i > 0 && !/[\s;|&(]/.test(src[s.i - 1])) return false;
  const nl = src.indexOf('\n', s.i);
  s.buf += nl === -1 ? src.slice(s.i) : src.slice(s.i, nl);
  s.i = nl === -1 ? src.length : nl;
  return true;
}

function consumeHeredocOp(src: string, s: SplitState): TokenResult {
  if (src[s.i] !== '<' || src[s.i + 1] !== '<' || src[s.i + 2] === '<') return 'none';
  let j = s.i + 2;
  const stripTabs = src[j] === '-';
  if (stripTabs) j++;
  while (src[j] === ' ') j++;
  let tag = '';
  if (src[j] === "'" || src[j] === '"') {
    const end = src.indexOf(src[j], j + 1);
    if (end === -1) return 'unterminated';
    tag = src.slice(j + 1, end);
    j = end + 1;
  } else {
    while (j < src.length && /[A-Za-z0-9_]/.test(src[j])) tag += src[j++];
  }
  if (tag) s.pendingHeredoc = { tag, stripTabs };
  s.buf += src.slice(s.i, j);
  s.i = j;
  return 'handled';
}

function consumeNesting(src: string, s: SplitState): boolean {
  const c = src[s.i];
  if (c === '$' && (src[s.i + 1] === '(' || src[s.i + 1] === '{')) {
    const next = src[s.i + 1];
    s.depth.push(OPENERS[next]);
    s.buf += `$${next}`;
    s.i += 2;
    return true;
  }
  if (OPENERS[c] && (c !== '{' || s.depth.length > 0 || /(^|\s)$/.test(s.buf))) {
    s.depth.push(OPENERS[c]);
    s.buf += c;
    s.i++;
    return true;
  }
  if (s.depth.length && c === s.depth[s.depth.length - 1]) {
    s.depth.pop();
    s.buf += c;
    s.i++;
    return true;
  }
  return false;
}

function consumeNewline(s: SplitState): void {
  if (s.pendingHeredoc) {
    // The body belongs to the command that opened it: same piece.
    s.heredoc = s.pendingHeredoc;
    s.pendingHeredoc = null;
    s.buf += '\n';
  } else if (s.depth.length) {
    s.buf += '\n';
  } else {
    pushPiece(s, '');
  }
  s.i++;
}

const TWO_CHAR_OPS: ReadonlyArray<readonly [string, Piece['joiner']]> = [
  ['&&', '&&'],
  ['||', '||'],
  ['|&', '|&'],
];

function consumeOperator(src: string, s: SplitState): boolean {
  const two = src.slice(s.i, s.i + 2);
  for (const [tok, joiner] of TWO_CHAR_OPS) {
    if (two === tok) { pushPiece(s, joiner); s.i += 2; return true; }
  }
  if (two === ';;') { s.buf += ';;'; pushPiece(s, ';'); s.i += 2; return true; } // case arm end
  const c = src[s.i];
  if (c === '|' || c === ';') { pushPiece(s, c); s.i++; return true; }
  if (c === '&' && !/[<>]$/.test(s.buf)) { pushPiece(s, '&'); s.i++; return true; } // background, not `2>&1`
  return false;
}

/**
 * Split at top-level operators. Returns null when the text is not safely
 * tokenizable (an unterminated quote or heredoc) so the caller can leave it.
 * Exported for the action ledger, which reads each statement on its own.
 */
export function splitTopLevel(src: string): Piece[] | null {
  const s: SplitState = { pieces: [], buf: '', i: 0, depth: [], heredoc: null, pendingHeredoc: null };

  while (s.i < src.length) {
    if (s.heredoc) { consumeHeredocLine(src, s); continue; }

    const q = consumeQuotedOrEscape(src, s);
    if (q === 'unterminated') return null;
    if (q === 'handled') continue;

    if (consumeComment(src, s)) continue;

    const hd = consumeHeredocOp(src, s);
    if (hd === 'unterminated') return null;
    if (hd === 'handled') continue;

    if (consumeNesting(src, s)) continue;
    if (src[s.i] === '\n') { consumeNewline(s); continue; }
    if (!s.depth.length && consumeOperator(src, s)) continue;

    s.buf += src[s.i++];
  }
  if (s.heredoc || s.depth.length) return null;
  s.pieces.push({ text: s.buf, joiner: '' });
  return s.pieces;
}

function firstWord(s: string): string {
  return (s.trim().match(/^[^\s]+/) || [''])[0];
}

/**
 * Lay a shell command out one statement per line.
 *
 * A one-liner with nothing to split comes back unchanged. Already
 * multi-line text keeps its lines and only gains splits inside them.
 */
export function prettifyShell(command: string): string {
  if (typeof command !== 'string') return '';
  const src = command.replace(/\r\n/g, '\n');
  if (!src.trim()) return command;
  const pieces = splitTopLevel(src);
  if (!pieces) return command;

  const out: string[] = [];
  let indent = 0;
  let prevJoiner: Piece['joiner'] = '';

  const emit = (text: string, joiner: Piece['joiner']) => {
    const pad = '  '.repeat(indent);
    if (joiner === '&&' || joiner === '||' || joiner === '|' || joiner === '|&') {
      // The operator leads the continuation line, one level in.
      out.push(`${pad}  ${joiner} ${text}`);
    } else {
      out.push(pad + text);
    }
  };

  for (const piece of pieces) {
    let text = piece.text.trim();
    if (!text) { if (piece.joiner) prevJoiner = piece.joiner; continue; }
    let word = firstWord(text);

    // `if …; then cmd` / `for …; do cmd`: the keyword stays on the
    // statement line, the command after it starts the indented body.
    if ((word === 'then' || word === 'do') && out.length && prevJoiner === ';') {
      out[out.length - 1] += out[out.length - 1].endsWith(';') ? ` ${word}` : `; ${word}`;
      indent += 1;
      text = text.slice(word.length).trim();
      if (!text) { prevJoiner = piece.joiner; continue; }
      word = firstWord(text);
    } else if (word === 'else' || word === 'elif') {
      indent = Math.max(0, indent - 1);
      if (word === 'else') {
        emit('else', '');
        indent += 1;
        text = text.slice(4).trim();
        if (!text) { prevJoiner = piece.joiner; continue; }
        word = firstWord(text);
      }
    } else if (BODY_CLOSE.has(word)) {
      indent = Math.max(0, indent - 1);
    }

    // `case x in a) …;;`: the arms start on their own lines under `in`.
    if (word === 'case') {
      const m = text.match(/^(case\s+\S+\s+in)\s+(\S[\s\S]*)$/);
      if (m) {
        emit(m[1], prevJoiner);
        indent += 1;
        emit(m[2], '');
        if (piece.joiner === ';' && !m[2].endsWith(';;')) out[out.length - 1] += ';';
        prevJoiner = piece.joiner === '&' ? '' : piece.joiner;
        continue;
      }
    }

    emit(text, prevJoiner);
    // A `;` stays where the author put it (fox, 2026-09-16): the split
    // line still reads as the statement it was, and pasting the block
    // back onto one line needs no repair. `;;` already ends a case arm.
    if (piece.joiner === ';' && !text.endsWith(';;')) out[out.length - 1] += ';';
    if (piece.joiner === '&') out[out.length - 1] += ' &';

    const lastWord = (text.match(/[^\s]+$/) || [''])[0];
    if (word === 'elif') {
      // `elif …; then` opens its body through the `then` merge above.
    } else if (word === 'case' || lastWord === 'then' || lastWord === 'do'
               || word === 'then' || word === 'do') {
      indent += 1;
    } else if (word === 'else' && lastWord !== 'fi') {
      indent += 1;
    }
    prevJoiner = piece.joiner === '&' ? '' : piece.joiner;
  }
  return out.join('\n');
}

/** True when prettifying would change the layout — what a toggle badge wants. */
export function shellHasStructure(command: string): boolean {
  return prettifyShell(command) !== command;
}
