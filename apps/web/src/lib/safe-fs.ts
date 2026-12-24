import { lstat, open, realpath } from 'fs/promises';
import path from 'path';

export const MAX_UNTRACKED_PREVIEW_BYTES = 2000;

/**
 * Safely read up to maxBytes of an untracked regular file inside repoPath.
 * Rejects symlinks, non-regular files, and any path escaping repoPath.
 */
export async function readUntrackedPreview(
  repoPath: string,
  relPath: string,
  maxBytes = MAX_UNTRACKED_PREVIEW_BYTES,
): Promise<string | null> {
  if (!relPath || relPath.includes('\0')) return null;
  const resolvedRepo = path.resolve(repoPath);
  const candidate = path.resolve(resolvedRepo, relPath);
  if (candidate !== resolvedRepo && !candidate.startsWith(resolvedRepo + path.sep)) {
    return null;
  }
  try {
    const st = await lstat(candidate);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const [realRepo, realFile] = await Promise.all([realpath(resolvedRepo), realpath(candidate)]);
    if (realFile !== realRepo && !realFile.startsWith(realRepo + path.sep)) {
      return null;
    }
    const fh = await open(realFile, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, maxBytes));
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return buf.subarray(0, bytesRead).toString('utf-8');
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/**
 * Resolve a local session path, rejecting symlinks, non-regular files, and
 * canonical paths that no longer satisfy the allowed path predicate.
 */
export async function resolveSafeLocalSessionPath(
  filePath: string,
  isAllowedPath: (p: string) => boolean,
): Promise<string | null> {
  if (!isAllowedPath(filePath)) return null;
  const ls = await lstat(filePath).catch(() => null);
  if (!ls || ls.isSymbolicLink() || !ls.isFile()) return null;
  const real = await realpath(filePath).catch(() => null);
  if (!real || !isAllowedPath(real)) return null;
  return real;
}
