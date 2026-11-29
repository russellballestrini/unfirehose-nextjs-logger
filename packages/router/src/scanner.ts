import { readdirSync, lstatSync, openSync, readSync, closeSync } from 'fs';
import { join } from 'path';

const MAX_WALK_DEPTH = 16;
export const MAX_READ_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * Recursively find all .jsonl files under the given paths.
 * Skips symbolic links and caps directory traversal depth.
 */
export function findJsonlFiles(watchPaths: string[], maxDepth = MAX_WALK_DEPTH): string[] {
  const files: string[] = [];

  function walk(dir: string, depth: number) {
    if (depth > maxDepth) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry);
      try {
        const s = lstatSync(full);
        if (s.isSymbolicLink()) continue;
        if (s.isDirectory()) {
          walk(full, depth + 1);
        } else if (s.isFile() && entry.endsWith('.jsonl') && s.size > 0) {
          files.push(full);
        }
      } catch {
        // skip inaccessible
      }
    }
  }

  for (const p of watchPaths) {
    walk(p, 0);
  }

  return files;
}

export interface ReadLinesResult {
  lines: string[];
  lineEnds: number[];
  newCursor: number;
  truncated: boolean;
}

/**
 * Read new complete lines from a file starting at the given byte offset.
 * Caps each read chunk, honors readSync's returned byte count, and holds
 * back any incomplete trailing line without a newline.
 */
export function readNewLines(
  filePath: string,
  cursor: number,
  maxChunkBytes = MAX_READ_CHUNK_BYTES,
): ReadLinesResult {
  let size: number;
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { lines: [], lineEnds: [], newCursor: cursor, truncated: false };
    }
    size = st.size;
  } catch {
    return { lines: [], lineEnds: [], newCursor: cursor, truncated: false };
  }

  let truncated = false;
  let effectiveCursor = cursor;
  if (size < cursor) {
    truncated = true;
    effectiveCursor = 0;
  }

  if (size <= effectiveCursor) {
    return { lines: [], lineEnds: [], newCursor: effectiveCursor, truncated };
  }

  const toRead = Math.min(size - effectiveCursor, maxChunkBytes);
  const buf = Buffer.alloc(toRead);
  const fd = openSync(filePath, 'r');
  let bytesRead = 0;
  try {
    bytesRead = readSync(fd, buf, 0, toRead, effectiveCursor);
  } finally {
    closeSync(fd);
  }

  if (bytesRead <= 0) {
    return { lines: [], lineEnds: [], newCursor: effectiveCursor, truncated };
  }

  const slice = buf.subarray(0, bytesRead);
  const lines: string[] = [];
  const lineEnds: number[] = [];
  let pos = 0;
  let lastCompleteEnd = effectiveCursor;
  while (pos < slice.length) {
    const nl = slice.indexOf(10, pos);
    if (nl < 0) break;
    const text = slice.subarray(pos, nl).toString('utf-8');
    const lineEnd = effectiveCursor + nl + 1;
    lastCompleteEnd = lineEnd;
    if (text.trim().length > 0) {
      lines.push(text);
      lineEnds.push(lineEnd);
    }
    pos = nl + 1;
  }

  return { lines, lineEnds, newCursor: lastCompleteEnd, truncated };
}
