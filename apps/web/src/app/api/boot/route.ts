import { NextRequest, NextResponse } from 'next/server';
import { execFile } from 'child_process';
import { HARNESSES, withModelArg, withPromptArg, HARNESS_INVOCATION } from '@unturf/unfirehose/harness-models';
import { mkdir, stat, writeFile, unlink } from 'fs/promises';
import path from 'path';
import { tmpdir, platform, homedir } from 'os';
import { getSetting } from '@unturf/unfirehose/db/ingest';
import { getDb } from '@unturf/unfirehose/db/schema';
import { discoverNodes } from '@unturf/unfirehose/mesh';
import { execAsync as exec } from '@unturf/unfirehose/git-exec';
import { hostIntegration, integrationOff } from '@/integrations/server';
import { isSafeRepoUrl, isValidHost, isValidModelName, psSingleQuote, shellQuote } from '@/lib/security';

const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const IS_WINDOWS = platform() === 'win32';
const SSH_OPTS = ['-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new'];
const PROMPT_DIR = path.join(tmpdir(), `unfirehose-prompts-${process.getuid?.() ?? 'user'}`);

const ALLOWED_HARNESSES = new Set<string>([
  ...HARNESSES.map((h) => h.cmd).filter(Boolean),
  ...HARNESSES.map((h) => h.value).filter((v) => v && v !== 'custom'),
  'uncloseai-cli',
]);

const AGENT_SYSTEM_PROMPT = `You are a deployed agent. Follow these rules:
- Work through your assigned task. Read the codebase before making changes.
- Mark todos done: curl -X PATCH localhost:3000/api/todos -H 'Content-Type: application/json' -d '{"id": TODO_ID, "status": "completed"}'
- Commit and push your work after completing each task or logical group.
- Check docs/tickets/ for related ticket files. Update ticket status when work is complete.
- Update relevant docs when your changes affect them.
- Never force push. If something is unclear or risky, skip it.
- When all work is complete, output the exact text UNEOF as your final message. This signals the orchestrator to retire this session.`;

// Resolve which host to boot on based on settings + strategy
export function resolveBootHost(requestedHost?: string): string {
  // Explicit request overrides everything
  if (requestedHost) return requestedHost;

  const strategy = getSetting('boot_strategy') ?? 'default';
  const defaultHost = getSetting('boot_default_host') ?? 'localhost';

  if (strategy === 'default') {
    return defaultHost;
  }

  if (strategy === 'least-loaded') {
    // For now, just use the default — least-loaded needs async mesh query
    // which will be wired up when the settings UI supports it
    return defaultHost;
  }

  return defaultHost;
}

function validateBootFields(body: Record<string, unknown>): string | null {
  const { sessionId, parentSessionUuid, harness, harnessKey, model, repoUrl } = body;
  if (sessionId && (typeof sessionId !== 'string' || !UUID_RE.test(sessionId))) {
    return 'Invalid session ID format';
  }
  if (parentSessionUuid && (typeof parentSessionUuid !== 'string' || !UUID_RE.test(parentSessionUuid))) {
    return 'Invalid parentSessionUuid format';
  }
  if (harness !== undefined && harness !== null && harness !== '') {
    if (typeof harness !== 'string' || !ALLOWED_HARNESSES.has(harness)) {
      return 'Unsupported harness';
    }
  }
  if (harnessKey !== undefined && harnessKey !== null && harnessKey !== '') {
    if (typeof harnessKey !== 'string' || !ALLOWED_HARNESSES.has(harnessKey)) {
      return 'Unsupported harnessKey';
    }
  }
  if (model !== undefined && model !== null && model !== '') {
    if (!isValidModelName(model)) return 'Invalid model name';
  }
  if (repoUrl !== undefined && repoUrl !== null && repoUrl !== '') {
    if (!isSafeRepoUrl(repoUrl)) return 'Invalid repoUrl';
  }
  return null;
}

export async function POST(request: NextRequest) {
  const body = await request.json();
  const {
    projectPath: rawProjectPath, sessionId, yolo, prompt, parentSessionUuid,
    host: requestedHost, todoIds, projectName, harness, harnessKey, model,
    preferMultiplexer, bootstrap, sudoPassword, repoUrl,
  } = body;

  // Resolve projectPath — support ~ expansion and bootstrap mode
  const homePath = homedir();
  let projectPath = rawProjectPath;
  if (typeof projectPath === 'string' && projectPath.startsWith('~/')) {
    projectPath = path.join(homePath, projectPath.slice(2));
  }

  if (!projectPath || typeof projectPath !== 'string' || projectPath.includes('\0')) {
    return NextResponse.json({ error: 'Missing projectPath' }, { status: 400 });
  }

  const fieldError = validateBootFields(body);
  if (fieldError) {
    return NextResponse.json({ error: fieldError }, { status: 400 });
  }

  const host = resolveBootHost(requestedHost);
  // A host an integration owns (a cloud container, not a machine we ssh to)
  // boots through that integration, or answers 404 while it is off.
  const hosted = hostIntegration(host);
  if (hosted) {
    if (!hosted.enabled || !hosted.server.boot) return integrationOff(hosted.id);
    return hosted.server.boot(body, projectPath, repoUrl, {
      agentSystemPrompt: AGENT_SYSTEM_PROMPT,
      localGitRemote: getLocalGitRemote,
    });
  }
  const isRemote = host !== 'localhost';

  if (isRemote) {
    if (!isValidHost(host)) {
      return NextResponse.json({ error: `Invalid host: ${host}` }, { status: 400 });
    }
    const knownNodes = discoverNodes();
    if (!knownNodes.includes(host)) {
      return NextResponse.json({
        error: `Unknown host: ${host}`,
        detail: `Known nodes: ${knownNodes.join(', ')}. Add this host to ~/.ssh/config.`,
      }, { status: 400 });
    }
  } else {
    try {
      const s = await stat(projectPath);
      if (!s.isDirectory()) throw new Error('Not a directory');
    } catch {
      if (bootstrap) {
        try {
          await mkdir(projectPath, { recursive: true });
        } catch (mkdirErr) {
          return NextResponse.json({ error: `Failed to create directory: ${projectPath}`, detail: String(mkdirErr) }, { status: 500 });
        }
      } else {
        return NextResponse.json({ error: `Invalid project path: ${projectPath}` }, { status: 400 });
      }
    }
  }

  // tmux session = one per project, windows = one per harness instance
  const repoName = path.basename(projectPath).replace(/[^a-zA-Z0-9_-]/g, '-').replace(/^-+/, '') || 'claude';
  const sessionName = repoName;
  const now = new Date();
  const ts = [
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0'),
  ].join('');
  const windowName = prompt
    ? prompt.slice(0, 40).replace(/[^a-zA-Z0-9 _-]/g, '').trim().replace(/\s+/g, '-').replace(/^-+/, '') || ts
    : ts;

  const opts: BootOpts = {
    projectPath, sessionId, yolo, prompt, sessionName, windowName,
    parentSessionUuid, harness: harness || 'claude', harnessKey, model,
  };

  try {
    let response: NextResponse;

    if (isRemote) {
      response = await bootRemote(host, opts, sudoPassword);
    } else if (IS_WINDOWS) {
      response = await bootWindows(opts);
    } else {
      const mux = preferMultiplexer === 'screen' ? 'screen' : 'tmux' as const;
      response = mux === 'tmux' ? await bootTmux(opts) : await bootScreen(opts);
    }

    registerDeployment(projectPath, projectName, sessionName, windowName, todoIds);
    return response;
  } catch (err: unknown) {
    const detail = (err as { stderr?: string }).stderr || String(err);
    return NextResponse.json({
      error: 'Failed to create session',
      detail,
      host,
    }, { status: 500 });
  }
}

function registerDeployment(
  projectPath: string,
  projectName: string | undefined,
  sessionName: string,
  windowName: string,
  todoIds: unknown[] | undefined,
) {
  const resolvedProjectName = projectName || path.basename(projectPath).replace(/[^a-zA-Z0-9_-]/g, '-');
  if (!resolvedProjectName && !todoIds?.length) return;
  try {
    const db = getDb();
    let proj = db.prepare('SELECT id FROM projects WHERE name = ?').get(resolvedProjectName) as { id: number } | undefined;
    if (!proj) {
      const encodedName = projectPath.replace(/^\//, '').replace(/[/.]/g, '-');
      proj = db.prepare('SELECT id FROM projects WHERE name = ?').get('-' + encodedName) as { id: number } | undefined;
    }
    if (!proj) {
      proj = db.prepare('SELECT id FROM projects WHERE path = ?').get(projectPath) as { id: number } | undefined;
    }
    if (proj) {
      db.prepare(`
        INSERT INTO agent_deployments (tmux_session, tmux_window, project_id, todo_ids, status, started_at)
        VALUES (?, ?, ?, ?, 'running', datetime('now'))
      `).run(sessionName, windowName, proj.id, JSON.stringify(todoIds ?? []));
    }
  } catch { /* non-fatal */ }
}

// --- Helpers ---

interface BootOpts {
  projectPath: string;
  sessionId?: string;
  yolo?: boolean;
  prompt?: string;
  sessionName: string;   // tmux session (per-project)
  windowName: string;    // tmux window (per-claude instance)
  parentSessionUuid?: string;
  harness: string;       // allowlisted harness command
  harnessKey?: string;   // stable key ('uncloseai', 'claude', ...) for model flag lookup
  model?: string;        // model id to pin, when the harness accepts one
}

interface PromptFileSpec {
  filePath: string;
  content: string;
}

export function buildClaudeCmd(opts: BootOpts): string {
  if (opts.harness === 'agy') {
    const parts = ['agy'];
    if (opts.sessionId) parts.push('--resume', opts.sessionId);
    if (opts.model) parts.push('--model', opts.model);
    if (opts.yolo) parts.push('--dangerously-skip-permissions');
    return parts.join(' ');
  }
  if (opts.harness !== 'claude') {
    const key = opts.harnessKey ?? opts.harness;
    const withModel = withModelArg([opts.harness], key, opts.model);
    const promptFile = opts.prompt && HARNESS_INVOCATION[key]?.promptFileFlag
      ? path.join(PROMPT_DIR, `${key}-prompt-${opts.sessionName}.txt`)
      : null;
    return withPromptArg(withModel, key, promptFile).join(' ');
  }

  const parts = ['claude'];
  if (opts.sessionId) parts.push('--resume', opts.sessionId);
  if (opts.model) parts.push('--model', opts.model);
  if (opts.yolo) parts.push('--dangerously-skip-permissions');

  return parts.join(' ');
}

export function buildClaudeArgs(
  opts: BootOpts,
): { parts: string[]; cleanupFiles: string[]; filesToWrite: PromptFileSpec[] } {
  const cleanupFiles: string[] = [];
  const filesToWrite: PromptFileSpec[] = [];

  if (opts.harness === 'agy') {
    const parts = ['agy'];
    if (opts.sessionId) parts.push('--resume', opts.sessionId);
    if (opts.model) parts.push('--model', opts.model);
    if (opts.yolo) parts.push('--dangerously-skip-permissions');
    if (opts.prompt && typeof opts.prompt === 'string') {
      const promptFile = path.join(PROMPT_DIR, `agy-prompt-${opts.sessionName}.txt`);
      parts.push('--prompt-interactive', `"$(cat ${shellQuote(promptFile)})"`);
      cleanupFiles.push(promptFile);
      filesToWrite.push({ filePath: promptFile, content: opts.prompt });
    }
    return { parts, cleanupFiles, filesToWrite };
  }

  if (opts.harness !== 'claude') {
    const key = opts.harnessKey ?? opts.harness;
    let parts = withModelArg([opts.harness], key, opts.model);
    let promptFile: string | null = null;
    if (opts.prompt && typeof opts.prompt === 'string' && HARNESS_INVOCATION[key]?.promptFileFlag) {
      promptFile = path.join(PROMPT_DIR, `${key}-prompt-${opts.sessionName}.txt`);
      cleanupFiles.push(promptFile);
      filesToWrite.push({ filePath: promptFile, content: opts.prompt });
    }
    parts = withPromptArg(parts, key, promptFile ? shellQuote(promptFile) : null);
    return { parts, cleanupFiles, filesToWrite };
  }

  const parts = ['claude'];
  if (opts.sessionId) parts.push('--resume', opts.sessionId);
  if (opts.model) parts.push('--model', opts.model);
  if (opts.yolo) parts.push('--dangerously-skip-permissions');
  if (opts.yolo) {
    const sysFile = path.join(PROMPT_DIR, `claude-sys-${opts.sessionName}.txt`);
    parts.push(`--append-system-prompt "$(cat ${shellQuote(sysFile)})"`);
    cleanupFiles.push(sysFile);
    filesToWrite.push({ filePath: sysFile, content: AGENT_SYSTEM_PROMPT });
  }
  if (opts.prompt && typeof opts.prompt === 'string') {
    const promptFile = path.join(PROMPT_DIR, `claude-prompt-${opts.sessionName}.txt`);
    parts.push(`"$(cat ${shellQuote(promptFile)})"`);
    cleanupFiles.push(promptFile);
    filesToWrite.push({ filePath: promptFile, content: opts.prompt });
  }

  return { parts, cleanupFiles, filesToWrite };
}

async function writePromptFiles(filesToWrite: PromptFileSpec[], cleanupFiles: string[]) {
  if (filesToWrite.length === 0) return;
  await mkdir(PROMPT_DIR, { recursive: true, mode: 0o700 });
  for (const { filePath, content } of filesToWrite) {
    await writeFile(filePath, content, { encoding: 'utf-8', mode: 0o600 });
  }
  if (cleanupFiles.length) {
    const timer = setTimeout(() => cleanupFiles.forEach((f) => unlink(f).catch(() => {})), 15000);
    timer.unref?.();
  }
}

async function bootTmux(opts: BootOpts) {
  const { parts, cleanupFiles, filesToWrite } = buildClaudeArgs(opts);
  await writePromptFiles(filesToWrite, cleanupFiles);

  const target = `${opts.sessionName}:${opts.windowName}`;

  let sessionExists = false;
  try {
    await exec('tmux', ['has-session', '-t', opts.sessionName], { timeout: 3000 });
    sessionExists = true;
  } catch { /* session doesn't exist yet */ }

  if (sessionExists) {
    await exec('tmux', [
      'new-window', '-t', opts.sessionName,
      '-n', opts.windowName,
      '-c', opts.projectPath,
      'bash', '-l',
    ], { timeout: 5000 });
  } else {
    await exec('tmux', [
      'new-session', '-d',
      '-s', opts.sessionName,
      '-n', opts.windowName,
      '-c', opts.projectPath,
      'bash', '-l',
    ], { timeout: 5000 });
  }

  // Wait for bash to initialize
  await new Promise((resolve) => setTimeout(resolve, 1500));

  const envVars = [
    'unset CLAUDECODE',
    `export UNFIREHOSE_TMUX_SESSION=${shellQuote(opts.sessionName)}`,
    `export UNFIREHOSE_TMUX_WINDOW=${shellQuote(opts.windowName)}`,
  ];
  if (opts.parentSessionUuid) {
    envVars.push(`export UNFIREHOSE_PARENT_SESSION=${shellQuote(opts.parentSessionUuid)}`);
  }
  await exec('tmux', [
    'send-keys', '-t', target,
    `${envVars.join(' && ')} && ${parts.join(' ')}`,
    'Enter',
  ], { timeout: 5000 });

  return NextResponse.json({
    success: true,
    tmuxSession: opts.sessionName,
    tmuxWindow: opts.windowName,
    multiplexer: 'tmux',
    host: 'localhost',
    command: `tmux attach -t ${opts.sessionName}`,
  });
}

async function bootScreen(opts: BootOpts) {
  const { parts, cleanupFiles, filesToWrite } = buildClaudeArgs(opts);
  await writePromptFiles(filesToWrite, cleanupFiles);

  const envPrefix = opts.parentSessionUuid
    ? `export UNFIREHOSE_PARENT_SESSION=${shellQuote(opts.parentSessionUuid)} && `
    : '';
  const shellCmd = `cd ${shellQuote(opts.projectPath)} && unset CLAUDECODE && ${envPrefix}${parts.join(' ')}`;

  await exec('screen', [
    '-dmS', opts.sessionName,
    'bash', '-lc', shellCmd,
  ], { timeout: 5000 });

  return NextResponse.json({
    success: true,
    tmuxSession: opts.sessionName,
    multiplexer: 'screen',
    host: 'localhost',
    command: `screen -r ${opts.sessionName}`,
  });
}

// Get the primary git fetch remote URL for a local project path
async function getLocalGitRemote(projectPath: string): Promise<string | null> {
  try {
    const { stdout } = await exec('git', ['-C', projectPath, 'remote', '-v'], { timeout: 5000 });
    const lines = stdout.trim().split('\n').filter(Boolean);
    const originFetch = lines.find((l) => l.startsWith('origin\t') && l.includes('(fetch)'));
    const anyFetch = lines.find((l) => l.includes('(fetch)'));
    const line = originFetch || anyFetch;
    if (!line) return null;
    const match = line.match(/\t(\S+)\s+\(fetch\)/);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

// Get the default branch (main or master) for a local repo
async function getLocalDefaultBranch(projectPath: string): Promise<string> {
  try {
    const { stdout } = await exec('git', ['-C', projectPath, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 5000 });
    return stdout.trim() || 'main';
  } catch {
    return 'main';
  }
}

// Ensure the project repo exists on the remote host, clone if needed
async function ensureRemoteRepo(sshBase: string[], projectPath: string) {
  const sshCmd = sshBase[0];
  const sshArgs = sshBase.slice(1);

  try {
    await exec(sshCmd, [...sshArgs, `test -d ${shellQuote(projectPath)}`], { timeout: 10000 });
    return;
  } catch {
    // doesn't exist — need to clone
  }

  const remoteUrl = await getLocalGitRemote(projectPath);
  if (!remoteUrl || !isSafeRepoUrl(remoteUrl)) {
    await exec(sshCmd, [...sshArgs, `mkdir -p ${shellQuote(projectPath)}`], { timeout: 10000 });
    return;
  }

  const defaultBranch = await getLocalDefaultBranch(projectPath);
  const parentDir = path.dirname(projectPath);
  const baseDir = path.basename(projectPath);

  const cloneCmd = [
    `mkdir -p ${shellQuote(parentDir)}`,
    `cd ${shellQuote(parentDir)}`,
    `git clone -- ${shellQuote(remoteUrl)} ${shellQuote(baseDir)}`,
    `cd ${shellQuote(baseDir)}`,
    `git checkout ${shellQuote(defaultBranch)} 2>/dev/null || true`,
  ].join(' && ');

  await exec(sshCmd, [...sshArgs, cloneCmd], { timeout: 120000 });
}

// Run a command on remote with optional sudo password piped via stdin
function execRemoteSudo(sshBase: string[], cmd: string, sudoPassword: string, timeout = 120000): Promise<{ stdout: string; stderr: string }> {
  const sshCmd = sshBase[0];
  const sshArgs = sshBase.slice(1);
  const sudoCmd = cmd.replace(/\bsudo\b/g, 'sudo -S');
  return new Promise((resolve, reject) => {
    const child = execFile(sshCmd, [...sshArgs, sudoCmd], { timeout }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stderr }));
      else resolve({ stdout, stderr });
    });
    child.stdin?.write(sudoPassword + '\n');
    child.stdin?.end();
  });
}

// Bootstrap missing tools on remote host via SSH
async function ensureRemoteTools(sshBase: string[], host: string, sudoPassword?: string): Promise<{ bootstrapped: string[] }> {
  const sshCmd = sshBase[0];
  const sshArgs = sshBase.slice(1);
  const bootstrapped: string[] = [];

  const sudoExec = (cmd: string, timeout = 120000) =>
    sudoPassword
      ? execRemoteSudo(sshBase, cmd, sudoPassword, timeout)
      : exec(sshCmd, [...sshArgs, cmd], { timeout });

  try {
    await exec(sshCmd, [...sshArgs, 'which tmux'], { timeout: 10000 });
  } catch {
    const installCmd = [
      'sudo apt-get update -qq && sudo apt-get install -y -qq tmux',
      '|| sudo yum install -y tmux 2>/dev/null',
      '|| sudo dnf install -y tmux 2>/dev/null',
    ].join(' ');
    await sudoExec(installCmd);
    bootstrapped.push('tmux');
  }

  const nvmPrefix = 'export NVM_DIR="$HOME/.nvm" && [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"; ';

  try {
    await exec(sshCmd, [...sshArgs, `${nvmPrefix}which node`], { timeout: 10000 });
  } catch {
    const installCmd = [
      'export NVM_DIR="$HOME/.nvm"',
      '&& ([ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" || true)',
      '&& (command -v nvm >/dev/null || curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash)',
      '&& export NVM_DIR="$HOME/.nvm"',
      '&& . "$NVM_DIR/nvm.sh"',
      '&& nvm install --lts',
      '&& nvm alias default lts/*',
    ].join(' ');
    await exec(sshCmd, [...sshArgs, installCmd], { timeout: 180000 });
    bootstrapped.push('node');
  }

  try {
    await exec(sshCmd, [...sshArgs, `${nvmPrefix}which claude`], { timeout: 15000 });
  } catch {
    await sudoExec('sudo snap install claude-code --classic', 180000);
    bootstrapped.push('claude');
  }

  try {
    await exec(sshCmd, [...sshArgs, `${nvmPrefix}which claude`], { timeout: 15000 });
  } catch {
    throw new Error(`Failed to bootstrap claude on ${host}. Check that npm install succeeded and claude is in PATH.`);
  }

  if (sudoPassword) {
    try {
      await sudoExec('sudo chmod +r /sys/class/powercap/intel-rapl/intel-rapl:*/energy_uj 2>/dev/null; true', 10000);
      bootstrapped.push('rapl');
    } catch { /* non-fatal */ }
  }

  return { bootstrapped };
}

// Sync Claude credentials to remote host via scp
async function syncClaudeCredentials(host: string): Promise<boolean> {
  const credFile = path.join(homedir(), '.claude', '.credentials.json');
  const settingsFile = path.join(homedir(), '.claude', 'settings.json');
  const settingsLocalFile = path.join(homedir(), '.claude', 'settings.local.json');
  const claudeJson = path.join(homedir(), '.claude.json');

  try {
    await stat(credFile);
  } catch {
    return false;
  }

  await exec('ssh', [...SSH_OPTS, '--', host, 'umask 077 && mkdir -p ~/.claude'], { timeout: 10000 });
  await exec('scp', [...SSH_OPTS, '-p', '--', credFile, `${host}:~/.claude/.credentials.json`], { timeout: 15000 });

  try {
    await stat(claudeJson);
    await exec('scp', [...SSH_OPTS, '-p', '--', claudeJson, `${host}:~/.claude.json`], { timeout: 10000 });
  } catch { /* non-fatal */ }

  for (const f of [settingsFile, settingsLocalFile]) {
    try {
      await stat(f);
      await exec('scp', [...SSH_OPTS, '-p', '--', f, `${host}:~/.claude/${path.basename(f)}`], { timeout: 10000 });
    } catch { /* non-fatal */ }
  }

  await exec('ssh', [
    ...SSH_OPTS, '--', host,
    'chmod 700 ~/.claude && chmod 600 ~/.claude/.credentials.json ~/.claude/settings.json ~/.claude/settings.local.json ~/.claude.json 2>/dev/null || true',
  ], { timeout: 10000 });

  return true;
}

async function bootRemote(host: string, opts: BootOpts, sudoPassword?: string) {
  const sshBase = ['ssh', ...SSH_OPTS, '--', host];

  const { bootstrapped } = await ensureRemoteTools(sshBase, host, sudoPassword);
  await syncClaudeCredentials(host);
  await ensureRemoteRepo(sshBase, opts.projectPath);

  const claudeCmd = buildClaudeCmd(opts);
  const envVars = [
    'export NVM_DIR="$HOME/.nvm"',
    '[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"',
    'unset CLAUDECODE',
    `export UNFIREHOSE_TMUX_SESSION=${shellQuote(opts.sessionName)}`,
    `export UNFIREHOSE_TMUX_WINDOW=${shellQuote(opts.windowName)}`,
  ];
  if (opts.parentSessionUuid) {
    envVars.push(`export UNFIREHOSE_PARENT_SESSION=${shellQuote(opts.parentSessionUuid)}`);
  }

  const sysPromptArg = opts.yolo ? ` --append-system-prompt ${shellQuote(AGENT_SYSTEM_PROMPT)}` : '';
  const promptArg = opts.prompt && typeof opts.prompt === 'string' ? ` ${shellQuote(opts.prompt)}` : '';

  const fullCmd = `${envVars.join(' && ')} && ${claudeCmd}${sysPromptArg}${promptArg}`;
  const target = `${opts.sessionName}:${opts.windowName}`;

  const qSession = shellQuote(opts.sessionName);
  const qWindow = shellQuote(opts.windowName);
  const qPath = shellQuote(opts.projectPath);
  const hasSession = `tmux has-session -t ${qSession} 2>/dev/null`;
  const newWindow = `tmux new-window -t ${qSession} -n ${qWindow} -c ${qPath} bash -l`;
  const newSession = `tmux new-session -d -s ${qSession} -n ${qWindow} -c ${qPath} bash -l`;
  const createCmd = `${hasSession} && ${newWindow} || ${newSession}`;
  await exec(sshBase[0], [...sshBase.slice(1), createCmd], { timeout: 15000 });

  await new Promise((resolve) => setTimeout(resolve, 2000));

  const tmuxSend = `tmux send-keys -t ${shellQuote(target)} ${shellQuote(fullCmd)} Enter`;
  await exec(sshBase[0], [...sshBase.slice(1), tmuxSend], { timeout: 15000 });

  return NextResponse.json({
    success: true,
    tmuxSession: opts.sessionName,
    tmuxWindow: opts.windowName,
    multiplexer: 'tmux',
    host,
    command: `ssh ${host} tmux attach -t ${opts.sessionName}`,
    bootstrapped: bootstrapped.length ? bootstrapped : undefined,
  });
}

async function bootWindows(opts: BootOpts) {
  const claudeArgs: string[] = [opts.harness === 'claude' ? 'claude' : opts.harness];
  if (opts.sessionId) claudeArgs.push('--resume', psSingleQuote(opts.sessionId));
  if (opts.model) claudeArgs.push('--model', psSingleQuote(opts.model));
  if (opts.yolo && (opts.harness === 'claude' || opts.harness === 'agy')) {
    claudeArgs.push('--dangerously-skip-permissions');
  }

  const cleanupFiles: string[] = [];
  const filesToWrite: PromptFileSpec[] = [];
  if (opts.yolo && opts.harness === 'claude') {
    const sysFile = path.join(PROMPT_DIR, `claude-sys-${opts.sessionName}.txt`);
    filesToWrite.push({ filePath: sysFile, content: AGENT_SYSTEM_PROMPT });
    cleanupFiles.push(sysFile);
    claudeArgs.push('--append-system-prompt', `$(Get-Content -Raw ${psSingleQuote(sysFile)})`);
  }

  let promptArg = '';
  if (opts.prompt && typeof opts.prompt === 'string') {
    const promptFile = path.join(PROMPT_DIR, `claude-prompt-${opts.sessionName}.txt`);
    filesToWrite.push({ filePath: promptFile, content: opts.prompt });
    cleanupFiles.push(promptFile);
    promptArg = ` $(Get-Content -Raw ${psSingleQuote(promptFile)})`;
  }

  await writePromptFiles(filesToWrite, cleanupFiles);

  const psCommand = `Set-Location -LiteralPath ${psSingleQuote(opts.projectPath)}; ${claudeArgs.join(' ')}${promptArg}`;

  await exec('cmd', [
    '/c', 'start',
    `"${opts.sessionName}"`,
    'powershell', '-NoExit', '-Command', psCommand,
  ], { timeout: 5000 });

  return NextResponse.json({
    success: true,
    tmuxSession: opts.sessionName,
    multiplexer: 'windows-terminal',
    host: 'localhost',
    command: `Window: ${opts.sessionName}`,
  });
}
