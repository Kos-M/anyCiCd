import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { HOOK_KEYS, validateHookConfig } from '../routes/hookConfig';

const isWindows = process.platform === 'win32';
const posixOnly = { skip: isWindows ? 'POSIX-only: file modes and links' : false };

// A scratch folder with an exec/ folder inside it, the way a deployment is laid out.
function withLayout(fn: (root: string, execDir: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anycicd-config-'));
  const execDir = path.join(root, 'exec');
  fs.mkdirSync(execDir);
  try {
    fn(root, execDir);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// A hook that can be started on the machine running the test.
function makeHook(dir: string, name = isWindows ? 'hook.cmd' : 'hook.sh'): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, isWindows ? '@echo off\r\n' : '#!/bin/sh\n');
  if (!isWindows) fs.chmodSync(file, 0o755);
  return file;
}

function configFor(execDir: string, hooks: Record<string, string>, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ANYCICD_EXEC_DIR: execDir, ...hooks, ...extra };
}

test('no hooks configured is fine (so are blank values)', () => {
  withLayout((_root, execDir) => {
    assert.deepStrictEqual(validateHookConfig(configFor(execDir, {})), []);
    assert.deepStrictEqual(validateHookConfig(configFor(execDir, { repo_push: '', issues_open: '  ' })), []);
  });
});

test('a hook inside the hook folder passes', () => {
  withLayout((_root, execDir) => {
    const hook = makeHook(execDir);
    assert.deepStrictEqual(validateHookConfig(configFor(execDir, { repo_push: hook })), []);
  });
});

test('a hook can be written as a relative path from the working directory', () => {
  withLayout((root, execDir) => {
    makeHook(execDir);
    const relative = path.join('exec', isWindows ? 'hook.cmd' : 'hook.sh');
    const before = process.cwd();
    process.chdir(root);
    try {
      assert.deepStrictEqual(validateHookConfig(configFor('exec', { repo_push: relative })), []);
      assert.deepStrictEqual(validateHookConfig({ repo_push: relative }), [], 'exec/ is the default hook folder');
    } finally {
      process.chdir(before);
    }
  });
});

test('a hook that does not exist is named in the message', () => {
  withLayout((_root, execDir) => {
    const missing = path.join(execDir, 'nope.sh');
    const problems = validateHookConfig(configFor(execDir, { repo_push: missing }));
    assert.strictEqual(problems.length, 1);
    assert.ok(problems[0].startsWith(`repo_push=${missing}:`), problems[0]);
    assert.ok(problems[0].includes('does not exist'), problems[0]);
  });
});

test('a folder is not a hook', () => {
  withLayout((_root, execDir) => {
    const dir = path.join(execDir, 'sub');
    fs.mkdirSync(dir);
    const problems = validateHookConfig(configFor(execDir, { repo_push: dir }));
    assert.ok(problems[0].includes('not a file'), problems[0]);
  });
});

test('a hook outside the hook folder is refused', () => {
  withLayout((root, execDir) => {
    const outside = makeHook(root, isWindows ? 'other.cmd' : 'other.sh');
    const problems = validateHookConfig(configFor(execDir, { repo_push: outside }));
    assert.ok(problems[0].includes('must be inside'), problems[0]);
  });
});

test('a path that climbs out of the hook folder is refused', () => {
  withLayout((root, execDir) => {
    makeHook(root, isWindows ? 'other.cmd' : 'other.sh');
    const climbing = path.join(execDir, '..', isWindows ? 'other.cmd' : 'other.sh');
    const problems = validateHookConfig(configFor(execDir, { repo_push: climbing }));
    assert.ok(problems[0].includes('must be inside'), problems[0]);
  });
});

test('a link inside the hook folder that leads out is refused', posixOnly, () => {
  withLayout((root, execDir) => {
    const outside = makeHook(root, 'other.sh');
    const link = path.join(execDir, 'link.sh');
    fs.symlinkSync(outside, link);
    const problems = validateHookConfig(configFor(execDir, { repo_push: link }));
    assert.ok(problems[0].includes('must be inside'), problems[0]);
  });
});

test('a missing hook folder is reported', () => {
  withLayout((root) => {
    const hook = makeHook(root);
    const problems = validateHookConfig(configFor(path.join(root, 'absent'), { repo_push: hook }));
    assert.ok(problems[0].includes('hook folder'), problems[0]);
  });
});

test('a hook without the executable bit says how to fix it', posixOnly, () => {
  withLayout((_root, execDir) => {
    const hook = makeHook(execDir);
    fs.chmodSync(hook, 0o644);
    const problems = validateHookConfig(configFor(execDir, { repo_push: hook }));
    assert.ok(problems[0].includes('chmod +x'), problems[0]);
  });
});

test('on Windows a file type that cannot be started is refused', () => {
  withLayout((_root, execDir) => {
    const file = path.join(execDir, 'hook.txt');
    fs.writeFileSync(file, 'x');
    const problems = validateHookConfig(configFor(execDir, { repo_push: file }), 'win32');
    assert.ok(problems[0].includes('unsupported hook type'), problems[0]);
  });
});

test('every bad hook is reported, not just the first', () => {
  withLayout((_root, execDir) => {
    const problems = validateHookConfig(
      configFor(execDir, { repo_push: path.join(execDir, 'a.sh'), issues_open: path.join(execDir, 'b.sh'), repo_fork: makeHook(execDir) }),
    );
    assert.strictEqual(problems.length, 2);
    assert.ok(problems[0].startsWith('repo_push='));
    assert.ok(problems[1].startsWith('issues_open='));
  });
});

test('the timeout and the environment list must have usable values', () => {
  withLayout((_root, execDir) => {
    assert.deepStrictEqual(
      validateHookConfig(configFor(execDir, {}, { ANYCICD_HOOK_TIMEOUT: '0', ANYCICD_HOOK_ENV: 'FOO, bar BAZ_1' })),
      [],
    );

    const timeout = validateHookConfig(configFor(execDir, {}, { ANYCICD_HOOK_TIMEOUT: 'soon' }));
    assert.ok(timeout[0].startsWith('ANYCICD_HOOK_TIMEOUT=soon'), timeout[0]);
    assert.strictEqual(validateHookConfig(configFor(execDir, {}, { ANYCICD_HOOK_TIMEOUT: '-1' })).length, 1);

    const secret = validateHookConfig(configFor(execDir, {}, { ANYCICD_HOOK_ENV: 'FOO,secret' }));
    assert.strictEqual(secret.length, 1);
    assert.ok(secret[0].includes('SECRET') && secret[0].includes('never passed'), secret[0]);

    const name = validateHookConfig(configFor(execDir, {}, { ANYCICD_HOOK_ENV: 'FOO=bar' }));
    assert.ok(name[0].includes('not a variable name'), name[0]);
  });
});

test('HOOK_KEYS lists exactly the hooks the routes can run', () => {
  const root = path.resolve(__dirname, '..', '..');
  const used = new Set<string>();
  for (const file of ['issue.ts', 'repository.ts']) {
    const source = fs.readFileSync(path.join(root, 'routes', file), 'utf8');
    for (const m of source.matchAll(/process\.env\.(\w+)/g)) used.add(m[1]);
  }
  assert.deepStrictEqual([...HOOK_KEYS].sort(), [...used].sort());
});

// ---- the server itself ----

const www = path.resolve(__dirname, '..', 'bin', 'www.js');

// The environment for a server started by a test: no hook settings of the machine running the test.
function serverEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: '0', SECRET: 'test-secret', ...extra };
  for (const key of HOOK_KEYS) if (!(key in extra)) delete env[key];
  delete env.ANYCICD_EXEC_DIR;
  delete env.ANYCICD_HOOK_TIMEOUT;
  delete env.ANYCICD_HOOK_ENV;
  return env;
}

test('the server refuses to start with a hook that cannot run', () => {
  withLayout((root) => {
    const result = spawnSync(process.execPath, [www], {
      cwd: root,
      env: serverEnv({ repo_push: path.join('exec', 'missing.sh') }),
      encoding: 'utf8',
      timeout: 20_000,
    });
    assert.strictEqual(result.status, 1, result.stdout + result.stderr);
    assert.ok(result.stderr.includes('cannot start'), result.stderr);
    assert.ok(result.stderr.includes('repo_push=') && result.stderr.includes('does not exist'), result.stderr);
    assert.ok(!result.stdout.includes('Listening'), 'it must not listen');
  });
});

test('the server starts when every hook is fine', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anycicd-boot-'));
  fs.mkdirSync(path.join(root, 'exec'));
  makeHook(path.join(root, 'exec'));
  const child = spawn(process.execPath, [www], {
    cwd: root,
    env: serverEnv({ repo_push: path.join('exec', isWindows ? 'hook.cmd' : 'hook.sh') }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  try {
    const listening = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 15_000);
      const onData = (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes('Listening on')) {
          clearTimeout(timer);
          resolve(true);
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('exit', () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    assert.ok(listening, `the server did not start: ${output}`);
  } finally {
    child.kill();
    await new Promise((resolve) => setTimeout(resolve, 200));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
