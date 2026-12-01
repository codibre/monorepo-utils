import { main } from '../../src/cli';
import { loadConfig } from '../../src/config';
import { syncAll } from '../../src/sync';
import {
  createWorkspace,
  fakePnpmRunner,
  getRel,
  makeTempDir,
  putFile,
} from '../helpers';

async function loadFrom(root: string) {
  return await loadConfig(root);
}

async function makeRepoWithLoom(): Promise<string> {
  const root = await makeTempDir();
  await putFile(root, 'pnpm-workspace.yaml', "packages:\n  - 'apps/*'\n");
  await putFile(
    root,
    'package.json',
    JSON.stringify({ name: 'root', private: true }),
  );
  await createWorkspace(root, 'apps/api');
  await putFile(
    root,
    'config-loom.yaml',
    [
      'files:',
      "  'tsconfig.json':",
      '    format: jsonc',
      '    default:',
      '      compilerOptions:',
      '        strict: true',
      '',
    ].join('\n'),
  );
  return root;
}

describe('cli main()', () => {
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('help and version exit 0', async () => {
    expect(await main(['help'])).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('loom <command>'),
    );
    expect(await main(['version'])).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/\d+\.\d+\.\d+/));
  });

  it('unknown command exits 2', async () => {
    expect(await main(['frobnicate'])).toBe(2);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('unknown command'),
    );
  });

  it('unknown option exits 2', async () => {
    expect(await main(['sync', '--wat'])).toBe(2);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("unknown option '--wat'"),
    );
  });

  it('--help works per command and shows only that command options', async () => {
    expect(await main(['init', '--help'])).toBe(0);
    const initHelp = logSpy.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .join('\n');
    expect(initHelp).toContain('Usage: config-loom init');
    expect(initHelp).toContain('--files <a,b,...>');
    expect(initHelp).toContain('--no-wire');

    logSpy.mockClear();
    expect(await main(['sync', '--help'])).toBe(0);
    const syncHelp = logSpy.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .join('\n');
    expect(syncHelp).toContain('--dry-run');
    expect(syncHelp).not.toContain('--files');

    logSpy.mockClear();
    expect(await main(['--help'])).toBe(0);
    const top = logSpy.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .join('\n');
    for (const cmd of ['sync', 'check', 'wire', 'init']) {
      expect(top).toContain(cmd);
    }
    expect(top).toContain('postinstall');
  });

  it('sync then check exit 0', async () => {
    const root = await makeRepoWithLoom();
    expect(
      await main(['sync', '--root', root], { runner: fakePnpmRunner }),
    ).toBe(0);
    expect(
      await main(['check', '--root', root], { runner: fakePnpmRunner }),
    ).toBe(0);
  });

  it('check exits 1 when files are stale and sync repairs', async () => {
    const root = await makeRepoWithLoom();
    expect(
      await main(['check', '--root', root], { runner: fakePnpmRunner }),
    ).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('out of sync'),
    );
    expect(
      await main(['sync', '--root', root], { runner: fakePnpmRunner }),
    ).toBe(0);
    expect(
      await main(['check', '--root', root], { runner: fakePnpmRunner }),
    ).toBe(0);
  });

  it('sync without a config fails with a useful message', async () => {
    const root = await makeTempDir();
    expect(
      await main(['sync', '--root', root], { runner: fakePnpmRunner }),
    ).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('loom init'));
  });

  it('dry-run writes nothing', async () => {
    const root = await makeRepoWithLoom();
    expect(
      await main(['sync', '--root', root, '--dry-run'], {
        runner: fakePnpmRunner,
      }),
    ).toBe(0);
    // same repo, programmatic check of the same invariant
    const { config } = await loadFrom(root);
    const check = await syncAll(config, root, {
      dryRun: true,
      runner: fakePnpmRunner,
    });
    expect(check.created).toBe(1);
    await syncAll(config, root, { runner: fakePnpmRunner });
    const after = await syncAll(config, root, {
      dryRun: true,
      runner: fakePnpmRunner,
    });
    expect(after.created).toBe(0);
  });

  it('refresh absorbs drift by default: exclude plus a new entry', async () => {
    const root = await makeRepoWithLoom();
    // a second workspace keeps the original entry non-empty after the
    // split — with only the diverging one, the no-blanket-exclude rule
    // correctly omits the exclude.
    await createWorkspace(root, 'apps/web');
    expect(
      await main(['sync', '--root', root], { runner: fakePnpmRunner }),
    ).toBe(0);
    await putFile(
      root,
      'apps/api/tsconfig.json',
      JSON.stringify({ compilerOptions: { strict: false } }, null, 4) + '\n',
    );
    expect(
      await main(['refresh', '--root', root], { runner: fakePnpmRunner }),
    ).toBe(0);
    const loom = await getRel(root, 'config-loom.yaml');
    // real property lines, not the header comment that mentions them
    expect(loom).toMatch(/^\s+exclude:/m);
    expect(loom).toMatch(/^\s+api:/m);
    expect(loom).toContain('apps/api');
    expect(
      logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n'),
    ).toContain('diverging workspace(s): apps/api');
  });

  it('refresh --rebuild redraws the entry instead of splitting', async () => {
    const root = await makeRepoWithLoom();
    expect(
      await main(['sync', '--root', root], { runner: fakePnpmRunner }),
    ).toBe(0);
    await putFile(
      root,
      'apps/api/tsconfig.json',
      JSON.stringify({ compilerOptions: { strict: false } }, null, 4) + '\n',
    );
    expect(
      await main(['refresh', '--rebuild', '--root', root], {
        runner: fakePnpmRunner,
      }),
    ).toBe(0);
    const loom = await getRel(root, 'config-loom.yaml');
    // redraw folds the reality into the entry: no exclude PROPERTY is
    // added (the header comment mentions the word, never a real line)
    expect(loom).not.toMatch(/^\s+exclude:/m);
    expect(loom).toMatch(/strict.*false/);
  });

  it('refresh --dry-run prints the plan and changes nothing', async () => {
    const root = await makeRepoWithLoom();
    await createWorkspace(root, 'apps/web');
    expect(
      await main(['sync', '--root', root], { runner: fakePnpmRunner }),
    ).toBe(0);
    const loomBefore = await getRel(root, 'config-loom.yaml');
    await putFile(
      root,
      'apps/api/tsconfig.json',
      JSON.stringify({ compilerOptions: { strict: false } }, null, 4) + '\n',
    );
    logSpy.mockClear();
    expect(
      await main(['refresh', '--dry-run', '--root', root], {
        runner: fakePnpmRunner,
      }),
    ).toBe(0);
    const printed = logSpy.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .join('\n');
    expect(printed).toContain('loom refresh would write to');
    expect(printed).toContain('(dry run — nothing written)');
    expect(await getRel(root, 'config-loom.yaml')).toBe(loomBefore);
  });

  it('refresh --rebuild --dry-run prints the redraw plan', async () => {
    const root = await makeRepoWithLoom();
    expect(
      await main(['sync', '--root', root], { runner: fakePnpmRunner }),
    ).toBe(0);
    await putFile(
      root,
      'apps/api/tsconfig.json',
      JSON.stringify({ compilerOptions: { strict: false } }, null, 4) + '\n',
    );
    const loomBefore = await getRel(root, 'config-loom.yaml');
    logSpy.mockClear();
    expect(
      await main(['refresh', '--rebuild', '--dry-run', '--root', root], {
        runner: fakePnpmRunner,
      }),
    ).toBe(0);
    expect(
      logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n'),
    ).toContain('loom refresh would write to');
    expect(await getRel(root, 'config-loom.yaml')).toBe(loomBefore);
  });

  it('refresh reports no divergence on a clean repo', async () => {
    const root = await makeRepoWithLoom();
    expect(
      await main(['sync', '--root', root], { runner: fakePnpmRunner }),
    ).toBe(0);
    logSpy.mockClear();
    expect(
      await main(['refresh', '--root', root], { runner: fakePnpmRunner }),
    ).toBe(0);
    expect(
      logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n'),
    ).toContain('no divergence found');
  });

  it('refresh rejects file names the loom does not manage', async () => {
    const root = await makeRepoWithLoom();
    expect(
      await main(['refresh', 'nope.txt', '--root', root], {
        runner: fakePnpmRunner,
      }),
    ).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('nope.txt'));
  });
});
