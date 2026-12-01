import {
  discoverWorkspaces,
  parseWorkspaceOutput,
  workspaceListInvocation,
} from '../../src/workspaces';
import path from 'node:path';
import { createWorkspace, makeTempDir, putFile } from '../helpers';

function fakeRunner(...dirs: string[]) {
  return async () => dirs.join('\n') + '\n';
}

async function repoWithWorkspaceYaml(): Promise<string> {
  const root = await makeTempDir();
  await putFile(root, 'pnpm-workspace.yaml', "packages:\n  - 'apps/*'\n");
  return root;
}

describe('discoverWorkspaces', () => {
  it('turns enumeration output into sorted, root-relative posix paths', async () => {
    const root = await repoWithWorkspaceYaml();
    const run = fakeRunner(`${root}/libs/b`, `${root}/apps/a`);
    expect(await discoverWorkspaces(root, [], run)).toEqual([
      'apps/a',
      'libs/b',
    ]);
  });

  it('ignores informational pnpm lines mixed into stdout', async () => {
    const root = await repoWithWorkspaceYaml();
    const run = fakeRunner(
      'Scope: all 2 workspace projects',
      '',
      `${root}/apps/a`,
      'Done in 13ms using pnpm v12.5.1',
      `${root}/apps/b`,
    );
    expect(await discoverWorkspaces(root, [], run)).toEqual([
      'apps/a',
      'apps/b',
    ]);
  });

  it('drops the workspace root itself and paths outside the repo', async () => {
    const root = await repoWithWorkspaceYaml();
    const run = fakeRunner(root, `${root}/../sibling`, `${root}/apps/a`);
    expect(await discoverWorkspaces(root, [], run)).toEqual(['apps/a']);
  });

  it('applies exclude globs', async () => {
    const root = await repoWithWorkspaceYaml();
    const run = fakeRunner(
      `${root}/apps/keep`,
      `${root}/apps/draft-x`,
      `${root}/apps/draft-y`,
    );
    expect(await discoverWorkspaces(root, ['apps/draft-*'], run)).toEqual([
      'apps/keep',
    ]);
  });

  it('throws outside a pnpm workspace', async () => {
    const root = await makeTempDir();
    await putFile(root, 'package.json', JSON.stringify({ name: 'solo' }));
    await expect(discoverWorkspaces(root)).rejects.toThrow(
      /only supports pnpm workspaces/,
    );
  });

  it('throws when pnpm lists nothing', async () => {
    const root = await repoWithWorkspaceYaml();
    await expect(discoverWorkspaces(root, [], fakeRunner())).rejects.toThrow(
      /no workspaces/,
    );
  });

  it('integrates with a real pnpm (dep-less fixtures need no install)', async () => {
    const root = await makeTempDir('loom-real-pnpm-');
    await putFile(
      root,
      'pnpm-workspace.yaml',
      "packages:\n  - 'apps/*'\n  - 'libs/*'\n",
    );
    await createWorkspace(root, 'apps/a');
    await createWorkspace(root, 'libs/b');
    const dirs = await discoverWorkspaces(root);
    expect(dirs).toEqual(['apps/a', 'libs/b']);
  }, 60_000);
});

describe('workspaceListInvocation', () => {
  it('echoes the directory with node, never with pwd', () => {
    const { command, args } = workspaceListInvocation('linux');
    expect(command).toBe('pnpm');
    expect(args).not.toContain('pwd');
    expect(args).toEqual([
      '--silent',
      '-r',
      'exec',
      'node',
      '-p',
      'process.cwd()',
    ]);
  });

  it('spawns pnpm through a shell only on windows (cmd shims need it)', () => {
    expect(workspaceListInvocation('linux').options.shell).toBe(false);
    expect(workspaceListInvocation('darwin').options.shell).toBe(false);
    expect(workspaceListInvocation('win32').options.shell).toBe(true);
  });
});

describe('parseWorkspaceOutput', () => {
  it('parses windows-shaped output (drive letters, backslashes, CRLF)', () => {
    const stdout =
      'Scope: 2 projects\r\n' +
      'C:\\repos\\mono\\libs\\b\r\n' +
      'C:\\repos\\mono\r\n' +
      'C:\\repos\\mono\\apps\\a\r\n';
    expect(parseWorkspaceOutput(stdout, 'C:\\repos\\mono', path.win32)).toEqual(
      ['libs/b', 'apps/a'],
    );
  });

  it('drops workspaces reachable only across a drive change', () => {
    const stdout = 'C:\\repos\\mono\\apps\\a\r\nD:\\elsewhere\\pkg\r\n';
    expect(parseWorkspaceOutput(stdout, 'C:\\repos\\mono', path.win32)).toEqual(
      ['apps/a'],
    );
  });
});
