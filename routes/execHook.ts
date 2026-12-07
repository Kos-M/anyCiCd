import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

/** How to start a hook: the program, its fixed arguments and how Node should pass them. */
export interface LaunchPlan {
  command: string;
  args: string[];
  /** Also pass the payload as the first argument ($1). POSIX only, kept for one release. */
  payloadAsArg: boolean;
  /** Hand the arguments to Windows exactly as written. Needed for cmd.exe, which does its own quote handling. */
  windowsVerbatimArguments: boolean;
}

const WINDOWS_DIRECT = new Set(['.exe', '.com']);
const WINDOWS_BATCH = new Set(['.bat', '.cmd']);

// cmd.exe still reads these as syntax inside quotes: a quote ends the quoting, % expands a variable, ^ escapes
// and the rest chain or redirect commands. A line break ends the command. None can appear in a hook path.
const CMD_UNSAFE = /["%^&|<>!\r\n]/;

// Start the Windows interpreters by full path. With a bare name Node looks in the server's working directory
// before PATH. A cmd.exe or powershell.exe placed there would run for every hook.
function systemRoot(env: NodeJS.ProcessEnv): string {
  return env.SystemRoot || env.windir || 'C:\\Windows';
}

function cmdExePath(env: NodeJS.ProcessEnv): string {
  return env.ComSpec || path.win32.join(systemRoot(env), 'System32', 'cmd.exe');
}

function powershellExePath(env: NodeJS.ProcessEnv): string {
  return path.win32.join(systemRoot(env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

// A hook gets a small environment of its own. The server environment holds SECRET (the webhook signing key)
// and whatever else the operator keeps there. A hook runs text that came from a webhook. Only the
// variables below pass. Names are compared in upper case. So http_proxy and HTTP_PROXY both match.
const HOOK_ENV_ALLOWED = new Set([
  // POSIX basics
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LANGUAGE',
  'TZ',
  'TMPDIR',
  'TERM',
  // Proxies (a hook can still reach the network from behind one)
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  // Windows basics. PSModulePath is left out on purpose: Windows PowerShell 5.1 sets its own. One
  // inherited from PowerShell 7 stops it from loading its built-in modules.
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
  'USERNAME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'ALLUSERSPROFILE',
  'PUBLIC',
  'COMPUTERNAME',
  'OS',
  'PROCESSOR_ARCHITECTURE',
]);

/** Never passed to a hook, not even when ANYCICD_HOOK_ENV lists it. */
export const HOOK_ENV_NEVER = new Set(['SECRET']);

/** Split the ANYCICD_HOOK_ENV list (commas or spaces) into upper case variable names. */
export function parseHookEnvList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(/[\s,]+/)
    .filter((name) => name !== '')
    .map((name) => name.toUpperCase());
}

/**
 * The environment a hook starts with: the allowed basics, LC_* locale variables and the names the operator
 * listed in ANYCICD_HOOK_ENV. SECRET never passes.
 */
export function buildHookEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const listed = new Set(parseHookEnvList(source.ANYCICD_HOOK_ENV));
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const key = name.toUpperCase();
    if (HOOK_ENV_NEVER.has(key)) continue;
    if (HOOK_ENV_ALLOWED.has(key) || key.startsWith('LC_') || listed.has(key)) env[name] = value;
  }
  return env;
}

export const DEFAULT_HOOK_TIMEOUT_SECONDS = 300;
/** What runHook returns for a hook that ran out of time. The same code as timeout(1). */
export const HOOK_TIMEOUT_EXIT_CODE = 124;
// Node timers and spawnSync stop at 2^31 - 1 milliseconds.
const MAX_HOOK_TIMEOUT_SECONDS = 2_147_483;

/** True when ANYCICD_HOOK_TIMEOUT is unset, blank or a whole number of seconds. */
export function isValidHookTimeout(raw: string | undefined): boolean {
  return raw === undefined || raw.trim() === '' || /^\d+$/.test(raw.trim());
}

/**
 * How long a hook may run, in milliseconds. 0 means no limit. A value that is not a whole number falls back
 * to the default. The server refuses to start with one. This only guards a changed environment.
 */
export function hookTimeoutMs(raw: string | undefined = process.env.ANYCICD_HOOK_TIMEOUT): number {
  if (raw === undefined || raw.trim() === '' || !isValidHookTimeout(raw)) return DEFAULT_HOOK_TIMEOUT_SECONDS * 1000;
  return Math.min(Number(raw.trim()), MAX_HOOK_TIMEOUT_SECONDS) * 1000;
}

// Linux caps one argument at 128 KiB. Staying under it means $1 can never make the launch fail.
export const MAX_ARG_PAYLOAD_BYTES = 100_000;

/**
 * Pick how to start a hook from its file type. Never goes through a shell.
 *
 * POSIX runs the file itself, so it needs the executable bit and a shebang. Windows only starts the types
 * below. Anything else is refused instead of being handed to a shell to guess.
 */
export function planLaunch(
  execPath: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): LaunchPlan {
  if (platform !== 'win32') {
    return { command: execPath, args: [], payloadAsArg: true, windowsVerbatimArguments: false };
  }

  const ext = path.win32.extname(execPath).toLowerCase();

  if (WINDOWS_DIRECT.has(ext)) {
    return { command: execPath, args: [], payloadAsArg: false, windowsVerbatimArguments: false };
  }

  if (WINDOWS_BATCH.has(ext)) {
    if (CMD_UNSAFE.test(execPath)) {
      throw new Error(`the path contains a character that cmd.exe cannot take safely: ${execPath}`);
    }
    // /s strips the outer pair of quotes. The path keeps its own pair, so it still works with spaces.
    const quoted = `""${path.win32.normalize(execPath)}""`;
    return { command: cmdExePath(env), args: ['/d', '/s', '/c', quoted], payloadAsArg: false, windowsVerbatimArguments: true };
  }

  if (ext === '.ps1') {
    return {
      command: powershellExePath(env),
      args: ['-NoProfile', '-NonInteractive', '-File', execPath],
      payloadAsArg: false,
      windowsVerbatimArguments: false,
    };
  }

  throw new Error(`unsupported hook type ${ext ? `"${ext}"` : '(no extension)'} on Windows, use .exe, .com, .bat, .cmd or .ps1`);
}

let warnedAboutArgPayload = false;

function warnAboutArgPayload(): void {
  if (warnedAboutArgPayload) return;
  warnedAboutArgPayload = true;
  console.warn(
    'hooks: passing the payload as the first argument ($1) is deprecated and will be removed. ' +
      'Read it from the file named in ANYCICD_PAYLOAD_FILE instead.',
  );
}

/**
 * Run a configured webhook hook and return its exit code.
 *
 * The payload is JSON and never part of a command line the hook is started from, so its content cannot
 * be read as shell syntax. It is written to a temporary file whose path is in ANYCICD_PAYLOAD_FILE (mode 0600
 * in a private folder, deleted when the hook ends). The hook gets no stdin: the payload holds text that anyone
 * can write (commit messages, issue bodies). On stdin it would also reach every program the hook starts
 * without redirecting its own input. The configured event name, such as repo_push, is in ANYCICD_EVENT.
 * POSIX hooks also get the payload as $1 for now when it is small enough to fit.
 *
 * The hook starts with a small environment (see buildHookEnv). It is killed when it runs longer than
 * ANYCICD_HOOK_TIMEOUT seconds (default 300, 0 for no limit) and runHook returns 124. Only the hook's own
 * process is killed. A program it started in the background can outlive it.
 *
 * The hook's own output stays on the server console (stdio 'inherit'): piped stdio would throw it away and
 * kill a hook that writes more than about 1 MB with ENOBUFS.
 *
 * Nothing here throws. If the payload file cannot be written, the hook is not run. The error is logged and
 * the function returns 1. The route then sends its usual JSON failure response instead of an error page with a
 * stack trace. If the file cannot be removed afterwards, a warning is logged and the hook's exit code is kept.
 *
 * exactPayload is the payload text as the sender signed it (a Gitea form webhook). When given, the hook gets
 * that text unchanged, in the file and in $1, instead of a re-serialized copy of payload.
 */
export function runHook(execPath: string, payload: unknown, event?: string, exactPayload?: string): number {
  const json = exactPayload ?? JSON.stringify(payload ?? null);

  let plan: LaunchPlan;
  try {
    plan = planLaunch(execPath);
  } catch (err) {
    console.error(`hook ${execPath} cannot run: ${(err as Error).message}`);
    return 127;
  }

  const args = [...plan.args];
  if (plan.payloadAsArg) {
    if (Buffer.byteLength(json) <= MAX_ARG_PAYLOAD_BYTES) {
      warnAboutArgPayload();
      args.push(json);
    } else {
      console.warn(`hook ${execPath}: the payload is too large for $1. Read it from ANYCICD_PAYLOAD_FILE.`);
    }
  }

  let dir: string | undefined;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anycicd-hook-'));
    const payloadFile = path.join(dir, 'payload.json');
    fs.writeFileSync(payloadFile, json, { mode: 0o600 });

    const env: NodeJS.ProcessEnv = { ...buildHookEnv(), ANYCICD_PAYLOAD_FILE: payloadFile };
    if (event) {
      env.ANYCICD_EVENT = event;
    } else {
      delete env.ANYCICD_EVENT;
    }

    const timeout = hookTimeoutMs();
    const result = spawnSync(plan.command, args, {
      stdio: ['ignore', 'inherit', 'inherit'],
      env,
      windowsVerbatimArguments: plan.windowsVerbatimArguments,
      timeout,
      killSignal: 'SIGKILL',
    });

    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
      console.error(`hook ${execPath} was killed after ${timeout / 1000} seconds (ANYCICD_HOOK_TIMEOUT)`);
      return HOOK_TIMEOUT_EXIT_CODE;
    }
    if (result.error) {
      console.error(`hook ${execPath} failed to start: ${result.error.message}`);
      return 127;
    }
    return result.status ?? 1;
  } catch (err) {
    console.error(`hook ${execPath} not run, could not prepare the payload file: ${(err as Error).message}`);
    return 1;
  } finally {
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch (err) {
        // On Windows this fails while a process the hook left behind still holds the file open.
        console.warn(`hook ${execPath}: could not remove ${dir}: ${(err as Error).message}`);
      }
    }
  }
}
