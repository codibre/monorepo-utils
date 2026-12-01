import { LoomError } from './errors';
import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import picomatch from 'picomatch';
import { parse as parseYaml } from 'yaml';

const execFileAsync = promisify(execFile);

/**
 * Runs the workspace enumeration at `root` and returns stdout.
 * Injectable so tests do not depend on a real pnpm install.
 */
export type WorkspaceRunner = (root: string) => Promise<string>;

const PNPM_ONLY_MESSAGE =
  'config-loom only supports pnpm workspaces for now: no pnpm-workspace.yaml found. Support for other package managers may come later.';

/**
 * How to ask pnpm for the project list, as an exec spec so the OS decision
 * is unit-testable on any platform.
 *
 * `pwd` is not a command Windows ships in cmd.exe, so the directory echo is
 * done with `node -p process.cwd()` — a command that exists on every OS
 * where config-loom itself can run. On Windows, npm/corepack installs put a
 * `pnpm.cmd` batch shim on PATH, which Node refuses to spawn directly
 * (ENOENT/EINVAL); the shell resolves it via PATHEXT and also finds a
 * standalone `pnpm.exe`. The command line is a fixed literal (the repo root
 * is passed as `cwd`, never interpolated into the shell string), so the
 * shell adds no injection surface.
 */
export function workspaceListInvocation(
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; options: { shell: boolean } } {
  return {
    command: 'pnpm',
    args: ['--silent', '-r', 'exec', 'node', '-p', 'process.cwd()'],
    options: { shell: platform === 'win32' },
  };
}

/**
 * Ask pnpm itself which projects exist: one workspace directory per line.
 * This is the ground truth — it honours pnpm-workspace.yaml semantics
 * exactly (glob negation, `packageManager` quirks, catalogs…) without
 * reimplementing them.
 */
export const pnpmWorkspaceRunner: WorkspaceRunner = async (root) => {
  const { command, args, options } = workspaceListInvocation();
  try {
    const { stdout } = await execFileAsync(command, args, {
      cwd: root,
      maxBuffer: 64 * 1024 * 1024,
      ...options,
    });
    return stdout;
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { stderr?: string };
    if (err.code === 'ENOENT') {
      throw new LoomError(
        'pnpm not found on PATH — config-loom requires a pnpm workspace',
      );
    }
    const detail = (err.stderr ?? err.message).trim().split('\n').slice(-3);
    throw new LoomError(
      `pnpm workspace enumeration failed in ${root}:\n${detail.join('\n')}`,
    );
  }
};

/**
 * Turns enumeration stdout into repo-root-relative posix paths.
 * `pathImpl` selects the path dialect so Windows-shaped output (drive
 * letters, backslashes, CRLF) is parseable — and unit-testable — without a
 * Windows box; at runtime it is always the platform's own module.
 */
export function parseWorkspaceOutput(
  stdout: string,
  root: string,
  pathImpl: typeof path = path,
): string[] {
  const dirs = new Set<string>();
  for (const line of stdout.split('\n')) {
    const dir = line.trim();
    // pnpm may mix informational lines into stdout; only real paths count.
    if (dir === '' || !pathImpl.isAbsolute(dir)) {
      continue;
    }
    const rel = pathImpl
      .relative(root, dir)
      .split(pathImpl.sep)
      .join(pathImpl.posix.sep);
    // The root itself, or a path outside the repo. Crossing drives/roots
    // makes relative() hand back an absolute path, which is outside too.
    if (
      rel === '' ||
      rel === '.' ||
      rel.startsWith('..') ||
      pathImpl.isAbsolute(rel)
    ) {
      continue;
    }
    dirs.add(rel);
  }
  return [...dirs];
}

/**
 * Workspace directories as pnpm sees them: every directory where the
 * enumeration command runs (the workspace root itself is not a workspace).
 * Returns repo-root-relative posix paths, sorted; throws outside a pnpm
 * workspace. `exclude` globs drop directories afterwards.
 */
export async function discoverWorkspaces(
  root: string,
  exclude: string[] = [],
  runner: WorkspaceRunner = pnpmWorkspaceRunner,
): Promise<string[]> {
  try {
    await access(path.join(root, 'pnpm-workspace.yaml'));
  } catch {
    throw new LoomError(`${PNPM_ONLY_MESSAGE} (${root})`);
  }
  const stdout = await runner(root);
  let kept = parseWorkspaceOutput(stdout, root);
  if (exclude.length > 0) {
    const isExcluded = picomatch(exclude);
    kept = kept.filter((dir) => !isExcluded(dir));
  }
  if (kept.length === 0) {
    throw new LoomError(
      `pnpm listed no workspaces under ${root} (after applying exclude patterns, if any)`,
    );
  }
  return kept.sort();
}

/**
 * Raw `packages:` entries from pnpm-workspace.yaml, in declaration order
 * (negations kept as-is, trailing slashes trimmed). These are the shapes
 * where NEW projects can appear, which is exactly what pattern synthesis
 * wants to mirror. Returns `[]` when the file is missing or unparseable —
 * callers then fall back to narrower patterns.
 */
export async function readWorkspaceGlobs(root: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8');
  } catch {
    return [];
  }
  try {
    const data = parseYaml(text) as unknown;
    const packages =
      data !== null && typeof data === 'object'
        ? (data as { packages?: unknown }).packages
        : undefined;
    if (!Array.isArray(packages)) {
      return [];
    }
    return packages
      .filter((glob): glob is string => typeof glob === 'string')
      .map((glob) => glob.trim().replace(/\/+$/, ''))
      .filter((glob) => glob !== '');
  } catch {
    return [];
  }
}
