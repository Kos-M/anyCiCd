import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { MAX_ARG_PAYLOAD_BYTES, buildHookEnv, hookTimeoutMs, planLaunch, runHook } from '../routes/execHook';

const windowsOnly = { skip: process.platform === 'win32' ? false : 'Windows-only: starts a Windows hook type' };
const posixOnly = { skip: process.platform === 'win32' ? 'POSIX-only: runs a shebang script' : false };

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anycicd-launch-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function write(dir: string, name: string, body: string, mode?: number): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  if (mode) fs.chmodSync(file, mode);
  return file;
}

// Run runHook in a child process, so a hook that writes to the console can be read back.
function runInChild(hook: string, payload: unknown, event?: string): { status: number | null; stdout: string; stderr: string } {
  const script =
    `const { runHook } = require(${JSON.stringify(require.resolve('../routes/execHook'))});` +
    `process.exitCode = runHook(${JSON.stringify(hook)}, ${JSON.stringify(payload)}, ${JSON.stringify(event)});`;
  const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

function read(dir: string, name: string): string {
  return fs.readFileSync(path.join(dir, name), 'utf8').replace(/\r?\n$/, '');
}

// PowerShell hooks only run when the machine policy allows local scripts. The check starts a real empty script
// the way runHook does, so it covers the policy and everything else that could stop one from starting. On CI a
// failure here must fail the two .ps1 tests. A skip would hide that no job ever started a PowerShell hook.
function powershellProblem(): string | null {
  if (process.platform !== 'win32') return 'not Windows';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anycicd-ps-'));
  try {
    const script = write(dir, 'probe.ps1', 'exit 0\r\n');
    const plan = planLaunch(script);
    const r = spawnSync(plan.command, plan.args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (r.status === 0) return null;
    return `status ${r.status}, stderr "${(r.stderr || '').trim()}", error ${r.error?.message ?? 'none'}`;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const psProblem = powershellProblem();
const powershellOnly = {
  skip:
    process.platform !== 'win32'
      ? 'Windows-only: starts a Windows hook type'
      : psProblem === null || process.env.CI
        ? false
        : `needs Windows PowerShell that runs local scripts (${psProblem})`,
};
function requirePowershell(): void {
  if (psProblem !== null) assert.fail(`PowerShell cannot run local scripts here: ${psProblem}`);
}

// A hook that records its stdin, the payload file, the event and the payload file path next to itself.
const winRecorder = [
  '@echo off',
  'findstr "^" > "%~dp0stdin.txt"',
  'copy /y "%ANYCICD_PAYLOAD_FILE%" "%~dp0file.txt" >nul',
  'echo.%ANYCICD_EVENT%> "%~dp0event.txt"',
  'echo %ANYCICD_PAYLOAD_FILE%> "%~dp0path.txt"',
  '',
].join('\r\n');

const posixRecorder = [
  '#!/bin/sh',
  'D="$(dirname "$0")"',
  'cat > "$D/stdin.txt"',
  'cp "$ANYCICD_PAYLOAD_FILE" "$D/file.txt"',
  'printf "%s" "$ANYCICD_EVENT" > "$D/event.txt"',
  'printf "%s" "$ANYCICD_PAYLOAD_FILE" > "$D/path.txt"',
  '{ ls -ld "$ANYCICD_PAYLOAD_FILE"; ls -ld "$(dirname "$ANYCICD_PAYLOAD_FILE")"; } > "$D/modes.txt"',
  '',
].join('\n');

function makeRecorder(dir: string): string {
  return process.platform === 'win32' ? write(dir, 'hook.cmd', winRecorder) : write(dir, 'hook.sh', posixRecorder, 0o755);
}

// ---- planLaunch: pure, so every platform is checked on every machine ----

test('planLaunch on POSIX runs the file itself', () => {
  const plan = planLaunch('/opt/hooks/push.sh', 'linux');
  assert.strictEqual(plan.command, '/opt/hooks/push.sh');
  assert.deepStrictEqual(plan.args, []);
  assert.strictEqual(plan.payloadAsArg, true);
  assert.strictEqual(planLaunch('/opt/hooks/push', 'darwin').command, '/opt/hooks/push');
});

test('planLaunch on Windows starts .exe and .com directly, whatever the case', () => {
  for (const name of ['C:\\hooks\\a.exe', 'C:\\hooks\\a.EXE', 'C:\\hooks\\a.com', 'C:\\hooks\\a.Com']) {
    const plan = planLaunch(name, 'win32');
    assert.strictEqual(plan.command, name);
    assert.deepStrictEqual(plan.args, []);
    assert.strictEqual(plan.payloadAsArg, false);
  }
});

test('planLaunch on Windows starts .bat and .cmd through cmd.exe without a shell string', () => {
  for (const name of ['C:\\hooks\\a.bat', 'C:\\hooks\\a.CMD']) {
    const plan = planLaunch(name, 'win32', {});
    assert.strictEqual(plan.command, 'C:\\Windows\\System32\\cmd.exe');
    assert.deepStrictEqual(plan.args.slice(0, 3), ['/d', '/s', '/c']);
    assert.strictEqual(plan.args.length, 4);
    assert.strictEqual(plan.args[3], `""${name}""`);
    assert.strictEqual(plan.windowsVerbatimArguments, true);
    assert.strictEqual(plan.payloadAsArg, false);
  }
});

test('planLaunch starts cmd.exe and powershell.exe by full path, never by bare name', () => {
  const env = { SystemRoot: 'D:\\Win' };
  assert.strictEqual(planLaunch('C:\\h\\a.cmd', 'win32', env).command, 'D:\\Win\\System32\\cmd.exe');
  assert.strictEqual(planLaunch('C:\\h\\a.ps1', 'win32', env).command, 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.strictEqual(
    planLaunch('C:\\h\\a.bat', 'win32', { ...env, ComSpec: 'D:\\Win\\System32\\cmd.exe' }).command,
    'D:\\Win\\System32\\cmd.exe',
  );
  assert.strictEqual(planLaunch('C:\\h\\a.cmd', 'win32', {}).command, 'C:\\Windows\\System32\\cmd.exe');
  assert.strictEqual(
    planLaunch('C:\\h\\a.ps1', 'win32', { windir: 'E:\\W' }).command,
    'E:\\W\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  );
});

test('planLaunch keeps a batch path with spaces inside one pair of quotes', () => {
  const plan = planLaunch('C:\\my hooks\\push hook.cmd', 'win32');
  assert.strictEqual(plan.args[3], '""C:\\my hooks\\push hook.cmd""');
});

test('planLaunch refuses batch paths that cmd.exe would read as syntax', () => {
  for (const bad of ['a"b', 'a%PATH%b', 'a^b', 'a&b', 'a|b', 'a<b', 'a>b', 'a!b', 'a\nb', 'a\rb']) {
    assert.throws(() => planLaunch(`C:\\hooks\\${bad}.cmd`, 'win32'), /cmd\.exe cannot take/, JSON.stringify(bad));
  }
});

test('planLaunch on Windows starts .ps1 through powershell.exe with -File', () => {
  const plan = planLaunch('C:\\hooks\\a.ps1', 'win32', {});
  assert.strictEqual(plan.command, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepStrictEqual(plan.args, ['-NoProfile', '-NonInteractive', '-File', 'C:\\hooks\\a.ps1']);
  assert.strictEqual(plan.payloadAsArg, false);
});

test('planLaunch on Windows refuses every other file type', () => {
  for (const name of [
    'C:\\hooks\\a.sh',
    'C:\\hooks\\a.js',
    'C:\\hooks\\a.vbs',
    'C:\\hooks\\a.lnk',
    'C:\\hooks\\a',
    'C:\\hooks\\a.exe.txt',
  ]) {
    assert.throws(() => planLaunch(name, 'win32'), /unsupported hook type/, name);
  }
});

// ---- real runs on Windows ----

test('a .cmd hook gets the payload in the file and the event name but no stdin', windowsOnly, () => {
  withTempDir((dir) => {
    const hook = makeRecorder(dir);
    const payload = { ref: 'refs/heads/main', n: 1 };
    assert.strictEqual(runHook(hook, payload, 'repo_push'), 0);
    assert.strictEqual(read(dir, 'stdin.txt'), '');
    assert.strictEqual(read(dir, 'file.txt'), JSON.stringify(payload));
    assert.strictEqual(read(dir, 'event.txt'), 'repo_push');
  });
});

test('a .bat hook works the same way', windowsOnly, () => {
  withTempDir((dir) => {
    const hook = write(dir, 'hook.bat', winRecorder);
    assert.strictEqual(runHook(hook, { a: 1 }, 'issues_open'), 0);
    assert.strictEqual(read(dir, 'file.txt'), '{"a":1}');
    assert.strictEqual(read(dir, 'event.txt'), 'issues_open');
  });
});

test('a batch hook in a folder with spaces still runs', windowsOnly, () => {
  withTempDir((dir) => {
    const spaced = path.join(dir, 'my hooks');
    fs.mkdirSync(spaced);
    const hook = write(spaced, 'push hook.cmd', winRecorder);
    assert.strictEqual(runHook(hook, { a: 1 }, 'repo_push'), 0);
    assert.strictEqual(read(spaced, 'file.txt'), '{"a":1}');
  });
});

test('cmd.exe metacharacters in the payload never run', windowsOnly, () => {
  withTempDir((dir) => {
    const marker = path.join(dir, 'INJECTED_PROOF');
    const hook = makeRecorder(dir);
    const payload = { title: `"& echo x> "${marker}" & %COMSPEC% ^ | < > !PATH!` };
    assert.strictEqual(runHook(hook, payload, 'issues_open'), 0);
    assert.strictEqual(fs.existsSync(marker), false, 'the injected command must not run');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'file.txt'), 'utf8'), JSON.stringify(payload));
  });
});

test('a batch hook exit code comes back, and the temporary files are still removed', windowsOnly, () => {
  withTempDir((dir) => {
    const hook = write(dir, 'hook.cmd', '@echo off\r\necho %ANYCICD_PAYLOAD_FILE%> "%~dp0path.txt"\r\nexit /b 3\r\n');
    assert.strictEqual(runHook(hook, { a: 1 }, 'repo_push'), 3);
    const payloadFile = read(dir, 'path.txt').trim();
    assert.ok(payloadFile.length > 0);
    assert.strictEqual(fs.existsSync(payloadFile), false, 'payload file must be deleted');
    assert.strictEqual(fs.existsSync(path.dirname(payloadFile)), false, 'its folder must be deleted');
  });
});

test('a 300 KB payload reaches a batch hook through the file', windowsOnly, () => {
  withTempDir((dir) => {
    const hook = write(dir, 'hook.cmd', '@echo off\r\ncopy /y "%ANYCICD_PAYLOAD_FILE%" "%~dp0file.txt" >nul\r\n');
    const payload = { body: 'x'.repeat(300_000) };
    assert.strictEqual(runHook(hook, payload, 'issues_open'), 0);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'file.txt'), 'utf8'), JSON.stringify(payload));
  });
});

test('a .ps1 hook gets the file and the event, even for a 300 KB payload', powershellOnly, () => {
  requirePowershell();
  withTempDir((dir) => {
    const hook = write(
      dir,
      'hook.ps1',
      [
        '[IO.File]::WriteAllText("$PSScriptRoot\\stdin.txt", [Console]::In.ReadToEnd())',
        '[IO.File]::WriteAllText("$PSScriptRoot\\file.txt", [IO.File]::ReadAllText($env:ANYCICD_PAYLOAD_FILE))',
        '[IO.File]::WriteAllText("$PSScriptRoot\\event.txt", $env:ANYCICD_EVENT)',
        '',
      ].join('\r\n'),
    );
    const payload = { title: `it's "quoted" & $(nope) \`tick\``, body: 'x'.repeat(300_000) };
    assert.strictEqual(runHook(hook, payload, 'issues_comment_create'), 0);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'stdin.txt'), 'utf8'), '');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'file.txt'), 'utf8'), JSON.stringify(payload));
    assert.strictEqual(fs.readFileSync(path.join(dir, 'event.txt'), 'utf8'), 'issues_comment_create');
  });
});

test('the README PowerShell example reads and parses the payload', powershellOnly, () => {
  requirePowershell();
  withTempDir((dir) => {
    const hook = write(
      dir,
      'hook.ps1',
      [
        '$payload = Get-Content -Raw -Encoding UTF8 $env:ANYCICD_PAYLOAD_FILE | ConvertFrom-Json',
        '[IO.File]::WriteAllText("$PSScriptRoot\\title.txt", $payload.title)',
        '[IO.File]::WriteAllText("$PSScriptRoot\\count.txt", [string]$payload.count)',
        '',
      ].join('\r\n'),
    );
    const payload = { title: 'h\u00e9llo "quoted" & $(nope)', count: 5 };
    assert.strictEqual(runHook(hook, payload, 'issues_open'), 0);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'title.txt'), 'utf8'), payload.title);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'count.txt'), 'utf8'), '5');
  });
});

test('a .ps1 hook exit code comes back', powershellOnly, () => {
  requirePowershell();
  withTempDir((dir) => {
    const hook = write(dir, 'hook.ps1', 'exit 4\r\n');
    assert.strictEqual(runHook(hook, { a: 1 }, 'repo_push'), 4);
  });
});

test('a .exe hook is started directly', windowsOnly, () => {
  const hostname = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'hostname.exe');
  const result = runInChild(hostname, { a: 1 }, 'repo_push');
  assert.strictEqual(result.status, 0);
  assert.ok(result.stdout.toLowerCase().includes(os.hostname().toLowerCase()), result.stdout);
});

test('a .com hook is started directly', windowsOnly, () => {
  const more = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'more.com');
  const result = runInChild(more, { a: 1 }, 'repo_push');
  assert.strictEqual(result.status, 0, result.stderr);
});

test('runHook on Windows refuses a .sh hook with 127 and says why', windowsOnly, () => {
  const result = runInChild('C:\\hooks\\push.sh', { a: 1 });
  assert.strictEqual(result.status, 127);
  assert.ok(result.stderr.includes('unsupported hook type'), result.stderr);
});

// ---- real runs on POSIX (CI runs these on Linux and macOS) ----

test('a POSIX hook gets the file and the event name but no stdin', posixOnly, () => {
  withTempDir((dir) => {
    const hook = makeRecorder(dir);
    const payload = { ref: 'refs/heads/main', note: "it's `x` $(y)" };
    assert.strictEqual(runHook(hook, payload, 'repo_push'), 0);
    assert.strictEqual(read(dir, 'stdin.txt'), '');
    assert.strictEqual(read(dir, 'file.txt'), JSON.stringify(payload));
    assert.strictEqual(read(dir, 'event.txt'), 'repo_push');
  });
});

test('the payload file is private and is removed after the hook', posixOnly, () => {
  withTempDir((dir) => {
    const hook = makeRecorder(dir);
    assert.strictEqual(runHook(hook, { a: 1 }, 'repo_push'), 0);
    const [fileLine, dirLine] = read(dir, 'modes.txt').split('\n');
    assert.ok(fileLine.startsWith('-rw-------'), fileLine);
    assert.ok(dirLine.startsWith('drwx------'), dirLine);
    const payloadFile = read(dir, 'path.txt');
    assert.strictEqual(fs.existsSync(payloadFile), false);
    assert.strictEqual(fs.existsSync(path.dirname(payloadFile)), false);
  });
});

test('the temporary files are removed when the hook fails', posixOnly, () => {
  withTempDir((dir) => {
    const hook = write(dir, 'hook.sh', '#!/bin/sh\nprintf "%s" "$ANYCICD_PAYLOAD_FILE" > "$(dirname "$0")/path.txt"\nexit 5\n', 0o755);
    assert.strictEqual(runHook(hook, { a: 1 }, 'repo_push'), 5);
    assert.strictEqual(fs.existsSync(path.dirname(read(dir, 'path.txt'))), false);
  });
});

test('a large payload skips $1 but still reaches the file', posixOnly, () => {
  withTempDir((dir) => {
    const hook = write(
      dir,
      'hook.sh',
      '#!/bin/sh\nD="$(dirname "$0")"\nprintf "%s" "$1" > "$D/arg.txt"\ncp "$ANYCICD_PAYLOAD_FILE" "$D/file.txt"\n',
      0o755,
    );
    const payload = { body: 'x'.repeat(MAX_ARG_PAYLOAD_BYTES + 1000) };
    assert.strictEqual(runHook(hook, payload, 'issues_open'), 0);
    assert.strictEqual(read(dir, 'arg.txt'), '');
    assert.strictEqual(read(dir, 'file.txt'), JSON.stringify(payload));
  });
});

test('a small payload still arrives as $1 on POSIX, with a one time warning', posixOnly, () => {
  withTempDir((dir) => {
    const hook = write(dir, 'hook.sh', '#!/bin/sh\nprintf "%s" "$1" > "$(dirname "$0")/arg.txt"\n', 0o755);
    const script =
      `const { runHook } = require(${JSON.stringify(require.resolve('../routes/execHook'))});` +
      `runHook(${JSON.stringify(hook)}, { a: 1 }, 'x'); runHook(${JSON.stringify(hook)}, { a: 2 }, 'x');`;
    const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    assert.strictEqual(read(dir, 'arg.txt'), '{"a":2}');
    assert.strictEqual(child.stderr.split('deprecated').length - 1, 1, 'the warning must print once');
  });
});

test('ANYCICD_EVENT is not inherited from the server environment', () => {
  withTempDir((dir) => {
    const hook = makeRecorder(dir);
    const before = process.env.ANYCICD_EVENT;
    process.env.ANYCICD_EVENT = 'stale';
    try {
      assert.strictEqual(runHook(hook, { a: 1 }), 0);
    } finally {
      if (before === undefined) delete process.env.ANYCICD_EVENT;
      else process.env.ANYCICD_EVENT = before;
    }
    assert.strictEqual(read(dir, 'event.txt'), '');
  });
});

// ---- problems with the temporary files ----

function exitHook(dir: string, code: number): string {
  return process.platform === 'win32'
    ? write(dir, 'exit.cmd', `@echo off\r\nexit /b ${code}\r\n`)
    : write(dir, 'exit.sh', `#!/bin/sh\nexit ${code}\n`, 0o755);
}

test('runHook returns 1 and does not throw when the temp folder cannot be made', (t) => {
  withTempDir((dir) => {
    const hook = makeRecorder(dir);
    t.mock.method(fs, 'mkdtempSync', () => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    });
    const errors = t.mock.method(console, 'error', () => {});
    const code = runHook(hook, { a: 1 }, 'repo_push');
    const message = String(errors.mock.calls[0]?.arguments[0]);
    t.mock.restoreAll();
    assert.strictEqual(code, 1);
    assert.ok(message.includes('could not prepare the payload file'), message);
    assert.strictEqual(fs.existsSync(path.join(dir, 'event.txt')), false, 'the hook must not run');
  });
});

test('runHook returns 1 and removes the folder when the payload file cannot be written', (t) => {
  withTempDir((dir) => {
    const hook = makeRecorder(dir);
    const made = t.mock.method(fs, 'mkdtempSync');
    t.mock.method(fs, 'writeFileSync', () => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    });
    t.mock.method(console, 'error', () => {});
    const code = runHook(hook, { a: 1 }, 'repo_push');
    const tempDir = String(made.mock.calls[0]?.result);
    t.mock.restoreAll();
    assert.strictEqual(code, 1);
    assert.ok(tempDir.includes('anycicd-hook-'), tempDir);
    assert.strictEqual(fs.existsSync(tempDir), false, 'the temp folder must be removed');
    assert.strictEqual(fs.existsSync(path.join(dir, 'event.txt')), false, 'the hook must not run');
  });
});

test('runHook keeps the hook exit code and warns when the temp folder cannot be removed', (t) => {
  withTempDir((dir) => {
    const hook = exitHook(dir, 3);
    const made = t.mock.method(fs, 'mkdtempSync');
    t.mock.method(fs, 'rmSync', () => {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    });
    const warnings = t.mock.method(console, 'warn', () => {});
    const code = runHook(hook, { a: 1 }, 'repo_push');
    const tempDir = String(made.mock.calls[0]?.result);
    const warned = warnings.mock.calls.some((c) => String(c.arguments[0]).includes('could not remove'));
    t.mock.restoreAll();
    fs.rmSync(tempDir, { recursive: true, force: true });
    assert.strictEqual(code, 3);
    assert.ok(warned, 'a warning must be logged');
  });
});

// ---- the hook environment and the timeout ----

// Set environment variables for one test and put them back afterwards.
function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const before: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(vars)) {
    before[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    fn();
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function makeEnvRecorder(dir: string): string {
  return process.platform === 'win32'
    ? write(dir, 'env.cmd', '@echo off\r\nset > "%~dp0env.txt"\r\n')
    : write(dir, 'env.sh', '#!/bin/sh\nenv > "$(dirname "$0")/env.txt"\n', 0o755);
}

// A hook that runs far longer than any test timeout. On POSIX it replaces itself with sleep. Killing
// the hook leaves nothing behind that still holds the test's output open.
function makeSlowHook(dir: string): string {
  return process.platform === 'win32'
    ? write(dir, 'slow.cmd', '@echo off\r\nping -n 8 127.0.0.1 > nul\r\n')
    : write(dir, 'slow.sh', '#!/bin/sh\nexec sleep 30\n', 0o755);
}

test('buildHookEnv keeps the basics and the listed names and drops the rest', () => {
  const env = buildHookEnv({
    PATH: '/bin',
    HOME: '/home/ci',
    LC_ALL: 'C',
    http_proxy: 'http://proxy',
    SECRET: 'signing-key',
    DATABASE_URL: 'postgres://user:pw@db',
    NODE_OPTIONS: '--inspect',
    KEEP_ME: 'yes',
    ANYCICD_HOOK_ENV: 'keep_me, SECRET',
  });
  assert.deepStrictEqual(env, { PATH: '/bin', HOME: '/home/ci', LC_ALL: 'C', http_proxy: 'http://proxy', KEEP_ME: 'yes' });
});

test('buildHookEnv matches names whatever their case and leaves out PSModulePath', () => {
  const env = buildHookEnv({
    Path: 'C:\\x',
    SystemRoot: 'C:\\Windows',
    PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules',
    secret: 'k',
  });
  assert.deepStrictEqual(env, { Path: 'C:\\x', SystemRoot: 'C:\\Windows' });
});

test('a hook does not see SECRET or other server variables', (t) => {
  withTempDir((dir) => {
    const hook = makeEnvRecorder(dir);
    withEnv(
      { SECRET: 'top-secret-value', SERVER_ONLY_VAR: 'server-only-value', KEEP_ME: 'listed-value', ANYCICD_HOOK_ENV: 'KEEP_ME' },
      () => {
        t.mock.method(console, 'warn', () => {});
        assert.strictEqual(runHook(hook, { a: 1 }, 'repo_push'), 0);
        t.mock.restoreAll();
      },
    );
    const text = fs.readFileSync(path.join(dir, 'env.txt'), 'utf8');
    assert.ok(!text.includes('top-secret-value'), 'SECRET must not reach the hook');
    assert.ok(!text.includes('server-only-value'), 'unlisted variables must not reach the hook');
    assert.ok(/^KEEP_ME=listed-value\r?$/m.test(text), 'a listed variable must reach the hook');
    assert.ok(/^ANYCICD_PAYLOAD_FILE=/m.test(text), 'the payload file variable must reach the hook');
    assert.ok(/^path=/im.test(text), 'PATH must reach the hook');
  });
});

test('hookTimeoutMs reads ANYCICD_HOOK_TIMEOUT in seconds', () => {
  assert.strictEqual(hookTimeoutMs(undefined), 300_000);
  assert.strictEqual(hookTimeoutMs(''), 300_000);
  assert.strictEqual(hookTimeoutMs('45'), 45_000);
  assert.strictEqual(hookTimeoutMs(' 7 '), 7_000);
  assert.strictEqual(hookTimeoutMs('0'), 0);
  assert.strictEqual(hookTimeoutMs('abc'), 300_000);
  assert.strictEqual(hookTimeoutMs('-5'), 300_000);
  assert.strictEqual(hookTimeoutMs('1.5'), 300_000);
  assert.strictEqual(hookTimeoutMs('99999999999'), 2_147_483_000);
});

test('a hook that runs too long is killed and runHook returns 124', (t) => {
  withTempDir((dir) => {
    const hook = makeSlowHook(dir);
    const errors = t.mock.method(console, 'error', () => {});
    let code = -1;
    const started = Date.now();
    withEnv({ ANYCICD_HOOK_TIMEOUT: '1' }, () => {
      code = runHook(hook, { a: 1 }, 'repo_push');
    });
    const elapsed = Date.now() - started;
    const message = String(errors.mock.calls[0]?.arguments[0]);
    t.mock.restoreAll();
    assert.strictEqual(code, 124);
    assert.ok(elapsed < 5000, `the hook must be stopped near the limit, took ${elapsed} ms`);
    assert.ok(message.includes('killed after 1 seconds'), message);
  });
});

test('a hook that finishes inside the limit keeps its own exit code', () => {
  withTempDir((dir) => {
    const hook = exitHook(dir, 3);
    withEnv({ ANYCICD_HOOK_TIMEOUT: '30' }, () => {
      assert.strictEqual(runHook(hook, { a: 1 }, 'repo_push'), 3);
    });
  });
});

test('ANYCICD_HOOK_TIMEOUT=0 turns the limit off', () => {
  withTempDir((dir) => {
    const hook = exitHook(dir, 0);
    withEnv({ ANYCICD_HOOK_TIMEOUT: '0' }, () => {
      assert.strictEqual(runHook(hook, { a: 1 }, 'repo_push'), 0);
    });
  });
});

// ---- route wiring ----

test('every route passes the key of its own hook as the event name, and the signed payload', () => {
  const root = path.resolve(__dirname, '..', '..');
  for (const file of ['issue.ts', 'repository.ts']) {
    const source = fs.readFileSync(path.join(root, 'routes', file), 'utf8');
    const keys = new Map<string, string>();
    for (const m of source.matchAll(/const (\w+Exec): string \| null = process\.env\.(\w+)/g)) keys.set(m[1], m[2]);
    const calls = [...source.matchAll(/runHook\((\w+), req\.body(?:, '(\w+)')?(, req\.exactPayload)?\)/g)];
    assert.ok(calls.length > 0, `${file} has no runHook calls`);
    for (const call of calls) {
      assert.strictEqual(call[2], keys.get(call[1]), `${file}: ${call[1]} must pass '${keys.get(call[1])}'`);
      assert.ok(call[3], `${file}: ${call[1]} must pass req.exactPayload`);
    }
    assert.strictEqual(calls.length, keys.size, `${file}: every hook must be called once`);
  }
});
