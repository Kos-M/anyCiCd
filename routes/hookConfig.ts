import fs from 'fs';
import path from 'path';
import { HOOK_ENV_NEVER, isValidHookTimeout, parseHookEnvList, planLaunch } from './execHook';

/** Every environment variable that names a hook. The routes read the same names. */
export const HOOK_KEYS = [
  'repo_push',
  'repo_create',
  'repo_delete',
  'repo_branch_create',
  'repo_branch_delete',
  'repo_tag_create',
  'repo_tag_delete',
  'repo_fork',
  'repo_release_publish',
  'repo_release_update',
  'repo_release_delete',
  'issues_open',
  'issues_close',
  'issues_reopen',
  'issues_update',
  'issues_label_clear',
  'issues_label_update',
  'issues_comment_create',
  'issues_comment_update',
  'issues_comment_delete',
  'issues_assign',
  'issues_unassign',
  'issues_milestone',
  'issues_demilestone',
] as const;

// The real path of a folder (null if it does not exist).
function realFolder(folder: string): string | null {
  try {
    return fs.realpathSync(folder);
  } catch {
    return null;
  }
}

/** The folder every hook must be inside: ANYCICD_EXEC_DIR or exec/ in the working directory. */
export function hookFolder(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.ANYCICD_EXEC_DIR?.trim() || 'exec');
}

// Why one configured hook cannot be used (null if it is fine).
function hookProblem(value: string, folder: string, root: string | null, platform: NodeJS.Platform): string | null {
  const file = path.resolve(value);

  let real: string;
  try {
    real = fs.realpathSync(file);
  } catch {
    return 'the file does not exist';
  }
  if (!fs.statSync(real).isFile()) return 'it is not a file';

  // The real path decides, which stops a link inside the folder from leading out of it.
  if (root === null) return `the hook folder ${folder} does not exist`;
  const relative = path.relative(root, real);
  if (relative === '' || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    return `it must be inside ${root} (set ANYCICD_EXEC_DIR to use another folder)`;
  }

  try {
    planLaunch(file, platform);
  } catch (err) {
    return (err as Error).message;
  }

  if (platform !== 'win32') {
    try {
      fs.accessSync(real, fs.constants.X_OK);
    } catch {
      return `it is not executable, run: chmod +x ${value}`;
    }
  }
  return null;
}

/**
 * Check the whole hook configuration and return one message per problem. An empty list means the server can
 * start. Each configured hook must exist, be a file inside the hook folder, have a type that can be started
 * and (on POSIX) be executable. The hook settings must also have usable values.
 */
export function validateHookConfig(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
  const problems: string[] = [];

  const root = realFolder(hookFolder(env));

  for (const key of HOOK_KEYS) {
    const value = env[key]?.trim();
    if (!value) continue;
    const problem = hookProblem(value, hookFolder(env), root, platform);
    if (problem) problems.push(`${key}=${value}: ${problem}`);
  }

  if (!isValidHookTimeout(env.ANYCICD_HOOK_TIMEOUT)) {
    problems.push(`ANYCICD_HOOK_TIMEOUT=${env.ANYCICD_HOOK_TIMEOUT}: use a whole number of seconds, 0 turns the timeout off`);
  }

  for (const name of parseHookEnvList(env.ANYCICD_HOOK_ENV)) {
    if (HOOK_ENV_NEVER.has(name)) {
      problems.push(`ANYCICD_HOOK_ENV lists ${name}: it is never passed to hooks, remove it`);
    } else if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) {
      problems.push(`ANYCICD_HOOK_ENV lists "${name}": that is not a variable name`);
    }
  }

  return problems;
}
