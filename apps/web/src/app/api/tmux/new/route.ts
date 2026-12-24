import { NextRequest, NextResponse } from 'next/server';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

function validateSession(name: string): void {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw new Error('Invalid session name');
}
function validateHost(host: string): void {
  // No leading '-': ssh would read it as an option.
  if (!/^[a-zA-Z0-9._][a-zA-Z0-9._-]*$/.test(host)) throw new Error('Invalid hostname');
}
/** One word for the remote shell, whatever it holds. */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export async function POST(request: NextRequest) {
  try {
    const { name, host, command, cwd } = await request.json();

    if (!name) return NextResponse.json({ error: 'name required' }, { status: 400 });
    validateSession(name);

    const isRemote = host && host !== 'localhost';
    if (isRemote) validateHost(host);

    // Validate cwd — only allow absolute paths with safe chars (no newlines:
    // a path is one line). The remote form is shell-quoted below as well.
    const safeCwd = (cwd && typeof cwd === 'string' && /^\/[^\0\r\n;|&`$<>]*$/.test(cwd))
      ? cwd.trim() : null;

    // Default shell — prefer zsh, fall back to bash
    const cmd = (command && typeof command === 'string' && command.trim())
      ? command.trim()
      : 'zsh || bash';

    const cwdArgs = safeCwd ? ['-c', safeCwd] : [];
    const tmuxArgs = ['new-session', '-d', '-s', name, ...cwdArgs, '-x', '220', '-y', '50', cmd];

    if (isRemote) {
      const cwdPart = safeCwd ? `-c ${shellQuote(safeCwd)}` : '';
      await execFileAsync('ssh', [
        '-o', 'StrictHostKeyChecking=no', '-o', 'ConnectTimeout=10',
        host,
        `tmux new-session -d -s ${name} ${cwdPart} -x 220 -y 50 ${shellQuote(cmd)}`,
      ], { timeout: 15000 });
    } else {
      await execFileAsync('tmux', tmuxArgs, { timeout: 5000 });
    }

    return NextResponse.json({ ok: true, name, host: host || 'localhost' });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    const msg = String((err as { stderr?: string } | null)?.stderr ?? err ?? '');
    if (code === 'ENOENT' || /tmux:.*not found|command not found/i.test(msg)) {
      return NextResponse.json({ error: 'Please install tmux to use this feature.' }, { status: 400 });
    }
    // tmux exits 1 if session name already exists
    if (msg.includes('duplicate session')) {
      return NextResponse.json({ error: 'session name already exists' }, { status: 409 });
    }
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
