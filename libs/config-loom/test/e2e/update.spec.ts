import { updateLoom } from '../../src/update';
import { initRepo } from '../../src/init';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createWorkspace,
  fakePnpmRunner,
  getRel,
  makeTempDir,
  putFile,
  tsConfig,
} from '../helpers';
import { parse as parseYaml, stringify } from 'yaml';
import type { FileSpecInput, LoomConfigInput } from '../../src/types';

async function readLoom(root: string): Promise<LoomConfigInput> {
  return parseYaml(await getRel(root, 'config-loom.yaml'), {
    prettyErrors: true,
  }) as LoomConfigInput;
}

async function writeLoom(root: string, config: LoomConfigInput): Promise<void> {
  await putFile(root, 'config-loom.yaml', stringify(config));
}

/** Full-match regex membership, the same law the loom applies. */
function matchesAny(patterns: string[], workspace: string): boolean {
  return patterns.some((pattern) =>
    new RegExp(`^(?:${pattern})$`).test(workspace),
  );
}

/** serializeConfig writes structured values as JSON TEXT (block scalars);
 * tests compare against the parsed shape. */
function asValue(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

/** One shared tsconfig across apps/api, apps/web and libs/data, init'd. */
async function baseRepo(): Promise<string> {
  const root = await makeTempDir();
  await putFile(
    root,
    'pnpm-workspace.yaml',
    "packages:\n  - 'apps/*'\n  - 'libs/*'\n",
  );
  await putFile(
    root,
    'package.json',
    JSON.stringify({ name: 'root', private: true }),
  );
  const common = tsConfig();
  await createWorkspace(root, 'apps/api', { 'tsconfig.json': common });
  await createWorkspace(root, 'apps/web', { 'tsconfig.json': common });
  await createWorkspace(root, 'libs/data', { 'tsconfig.json': common });
  await initRepo(root, {
    runner: fakePnpmRunner,
    files: ['tsconfig.json'],
    yes: true,
    force: true,
    noWire: true,
  });
  return root;
}

describe('updateLoom()', () => {
  it('splits a diverging workspace: exclude on the entry, new entry declared before it', async () => {
    const root = await baseRepo();
    // Non-canonical formatting guarantees the trailing sync rewrites.
    await putFile(
      root,
      'apps/api/tsconfig.json',
      JSON.stringify(
        {
          compilerOptions: { target: 'es5', experimentalDecorators: true },
          include: ['src'],
        },
        null,
        4,
      ) + '\n',
    );

    const result = await updateLoom(root, { runner: fakePnpmRunner });
    expect(result.changed).toBe(true);
    expect(result.reports).toHaveLength(1);
    const report = result.reports[0]!;
    expect(report.diverging).toEqual(['apps/api']);
    // The exclude covers the diverging workspace and touches nothing
    // the original entry still serves.
    expect(matchesAny(report.excludeAdded, 'apps/api')).toBe(true);
    expect(matchesAny(report.excludeAdded, 'apps/web')).toBe(false);
    expect(matchesAny(report.excludeAdded, 'libs/data')).toBe(false);

    expect(report.newEntries).toHaveLength(1);
    const created = report.newEntries[0]!;
    expect(created.include).toBe('apps/api');
    expect(created.workspaces).toEqual(['apps/api']);

    const loom = await readLoom(root);
    const keys = Object.keys(loom.files);
    // New entry BEFORE the entry it split off (decisive-exclude law).
    expect(keys.indexOf(created.key)).toBeLessThan(keys.indexOf(report.key));
    const createdSpec = loom.files[created.key]!;
    expect(createdSpec.filename).toBe('tsconfig.json');
    expect(createdSpec.include).toBe('apps/api');
    expect(asValue(createdSpec.default)).toEqual({
      compilerOptions: { target: 'es5', experimentalDecorators: true },
      include: ['src'],
    });
    const original = loom.files[report.key]!;
    // The reviewed content survives untouched; only exclude grew.
    expect(asValue(original.default)).toEqual({
      compilerOptions: { target: 'es2023' },
      include: ['src'],
    });
    expect(
      matchesAny(
        Array.isArray(original.exclude)
          ? original.exclude
          : [original.exclude as string],
        'apps/api',
      ),
    ).toBe(true);

    // The trailing sync rewrote the diverging file canonically.
    const onDisk = await getRel(root, 'apps/api/tsconfig.json');
    expect(onDisk).toContain('"experimentalDecorators": true');
    expect(onDisk).toContain('"target": "es5"');
    expect(result.sync?.updated).toBe(1);
  });

  it('is idempotent: a second run finds nothing', async () => {
    const root = await baseRepo();
    await putFile(root, 'apps/api/tsconfig.json', tsConfig({ target: 'es5' }));
    await updateLoom(root, { runner: fakePnpmRunner });
    const before = await getRel(root, 'config-loom.yaml');

    const again = await updateLoom(root, { runner: fakePnpmRunner });
    expect(again.changed).toBe(false);
    expect(again.reports).toEqual([]);
    expect(await getRel(root, 'config-loom.yaml')).toBe(before);
  });

  it('never splits over tsconfig spelling (./src ≡ src)', async () => {
    const root = await baseRepo();
    await putFile(
      root,
      'apps/api/tsconfig.json',
      JSON.stringify(
        {
          include: ['./src'],
          compilerOptions: { target: 'es2023' },
        },
        null,
        2,
      ) + '\n',
    );

    const result = await updateLoom(root, { runner: fakePnpmRunner });
    expect(result.changed).toBe(false);
    expect(result.reports).toEqual([]);
    // The loom is law for spelling: sync normalizes the file back.
    expect(await getRel(root, 'apps/api/tsconfig.json')).toContain(
      '"include": [\n    "src"\n  ]',
    );
  });

  it('adopts two distinct diverging contents as two entries', async () => {
    const root = await baseRepo();
    await putFile(root, 'apps/api/tsconfig.json', tsConfig({ target: 'es5' }));
    await putFile(
      root,
      'libs/data/tsconfig.json',
      tsConfig({ target: 'es2022', lib: ['dom'] }),
    );

    const result = await updateLoom(root, { runner: fakePnpmRunner });
    const report = result.reports[0]!;
    expect(report.diverging).toEqual(['apps/api', 'libs/data']);
    expect(report.newEntries).toHaveLength(2);
    // The bigger cluster leads; the original exclude covers both and
    // never touches the workspace still served by the original entry.
    for (const created of report.newEntries) {
      expect(matchesAny(report.excludeAdded, created.workspaces[0]!)).toBe(
        true,
      );
    }
    expect(matchesAny(report.excludeAdded, 'apps/web')).toBe(false);
    const loom = await readLoom(root);
    expect(Object.keys(loom.files)).toHaveLength(3);
    for (const created of report.newEntries) {
      expect(matchesAny([created.include], 'apps/web')).toBe(false);
    }
  });

  it('leaves files claimed by no entry alone (reported, never adopted)', async () => {
    const root = await baseRepo();
    const loom = await readLoom(root);
    const key = Object.keys(loom.files)[0]!;
    (loom.files[key] as FileSpecInput).include = 'apps/.*';
    await writeLoom(root, loom);
    await putFile(root, 'libs/data/tsconfig.json', tsConfig({ target: 'es5' }));

    const result = await updateLoom(root, { runner: fakePnpmRunner });
    expect(result.unclaimed).toEqual([
      { workspace: 'libs/data', file: 'tsconfig.json' },
    ]);
    expect(result.reports).toEqual([]);
    expect(result.changed).toBe(false);
    // Hand-written and unproven: sync must not touch it either.
    expect(await getRel(root, 'libs/data/tsconfig.json')).toContain(
      '"target": "es5"',
    );
  });

  it('merges curated excludes instead of rewriting them', async () => {
    const root = await baseRepo();
    const loom = await readLoom(root);
    const key = Object.keys(loom.files)[0]!;
    (loom.files[key] as FileSpecInput).exclude = ['libs/vendor'];
    await writeLoom(root, loom);
    await putFile(
      root,
      'libs/vendor/package.json',
      JSON.stringify({ name: 'vendor', version: '1.0.0' }),
    );
    await putFile(root, 'apps/api/tsconfig.json', tsConfig({ target: 'es5' }));

    const result = await updateLoom(root, { runner: fakePnpmRunner });
    const updated = await readLoom(root);
    const original = updated.files[result.reports[0]!.key]!;
    const excludes = original.exclude as string[];
    expect(excludes[0]).toBe('libs/vendor');
    expect(matchesAny(excludes, 'apps/api')).toBe(true);
    expect(matchesAny(excludes, 'libs/data')).toBe(false);
  });

  it('reports unparsable diverging files and adopts nothing from them', async () => {
    const root = await baseRepo();
    await putFile(root, 'apps/api/tsconfig.json', '{ not json at all');

    const result = await updateLoom(root, { runner: fakePnpmRunner });
    expect(result.reports).toEqual([]);
    expect(result.changed).toBe(false);
    expect(result.unparseable).toHaveLength(1);
    expect(result.unparseable[0]!.workspace).toBe('apps/api');
    // sync restores the loom version of the file.
    expect(await getRel(root, 'apps/api/tsconfig.json')).toContain(
      '"target": "es2023"',
    );
  });

  it('adds no blanket exclude when the entry holds no workspace', async () => {
    const root = await baseRepo();
    const moved = tsConfig({ target: 'es5' });
    await putFile(root, 'apps/api/tsconfig.json', moved);
    await putFile(root, 'apps/web/tsconfig.json', moved);
    await putFile(root, 'libs/data/tsconfig.json', moved);

    const result = await updateLoom(root, { runner: fakePnpmRunner });
    expect(result.changed).toBe(true);
    const report = result.reports[0]!;
    // A blanket exclude over an entry nobody holds would starve every
    // FUTURE workspace: the new entry's include routes the current ones.
    expect(report.excludeAdded).toEqual([]);
    expect(report.newEntries).toHaveLength(1);
    const updated = await readLoom(root);
    expect(updated.files[report.key]!.exclude).toBeUndefined();
    // Idempotent as always.
    const again = await updateLoom(root, { runner: fakePnpmRunner });
    expect(again.changed).toBe(false);
  });

  it('composes: a second divergence splits again, earlier entries untouched', async () => {
    const root = await baseRepo();
    await putFile(root, 'apps/api/tsconfig.json', tsConfig({ target: 'es5' }));
    const first = await updateLoom(root, { runner: fakePnpmRunner });
    const apiEntry = first.reports[0]!.newEntries[0]!.key;
    await putFile(
      root,
      'apps/web/tsconfig.json',
      tsConfig({ target: 'es2022', lib: ['dom'] }),
    );

    const second = await updateLoom(root, { runner: fakePnpmRunner });
    expect(second.reports[0]!.diverging).toEqual(['apps/web']);
    const loom = await readLoom(root);
    // The first split keeps its reviewed content; the original default
    // never moved across both splits.
    expect(asValue(loom.files[apiEntry]!.default)).toEqual({
      compilerOptions: { target: 'es5' },
      include: ['src'],
    });
    expect(asValue(loom.files[second.reports[0]!.key]!.default)).toEqual({
      compilerOptions: { target: 'es2023' },
      include: ['src'],
    });
    // apps/web leaves exclude behind (libs/data is still held), and the
    // earlier apps/api exclusion survives verbatim at the front.
    expect(second.reports[0]!.excludeAdded).toEqual(['apps/web']);
    const originalAfter = loom.files[second.reports[0]!.key]!;
    const excludes = (originalAfter.exclude ?? []) as string[];
    expect(matchesAny(excludes, 'apps/api')).toBe(true);
    expect(matchesAny(excludes, 'apps/web')).toBe(true);
    expect(matchesAny(excludes, 'libs/data')).toBe(false);
    const web = loom.files[second.reports[0]!.newEntries[0]!.key]!;
    expect(web.include).toBe('apps/web');
  });

  it('dry-run reports the plan and changes nothing', async () => {
    const root = await baseRepo();
    const loomBefore = await getRel(root, 'config-loom.yaml');
    await putFile(root, 'apps/api/tsconfig.json', tsConfig({ target: 'es5' }));

    const result = await updateLoom(root, {
      runner: fakePnpmRunner,
      dryRun: true,
    });
    expect(result.changed).toBe(true);
    expect(result.newConfig).toContain('exclude');
    expect(result.newConfig).toContain('es5');
    // The plan is enumerated even though nothing was written. The edit
    // is canonical JSON, so the adopted content re-renders byte-exact:
    // the plan is "unchanged", yet still shown in full.
    expect(result.sync).toBeDefined();
    expect(result.sync!.items).toHaveLength(3);
    expect(result.sync!.updated).toBe(0);
    expect(result.sync!.unchanged).toBe(3);
    expect(await getRel(root, 'config-loom.yaml')).toBe(loomBefore);
    expect(await getRel(root, 'apps/api/tsconfig.json')).toContain(
      '"target": "es5"',
    );
  });

  it('errors on file names the loom does not reference', async () => {
    const root = await baseRepo();
    await expect(
      updateLoom(root, { filenames: ['nope.json'], runner: fakePnpmRunner }),
    ).rejects.toThrow(/not managed by .*nope\.json.*config-loom add/);
    // The managed subset works.
    await putFile(root, 'apps/api/tsconfig.json', tsConfig({ target: 'es5' }));
    const result = await updateLoom(root, {
      filenames: ['tsconfig.json'],
      runner: fakePnpmRunner,
    });
    expect(result.changed).toBe(true);
  });

  it('splits real ts-format edits and folds cosmetic ones', async () => {
    const root = await makeTempDir();
    await putFile(root, 'pnpm-workspace.yaml', "packages:\n  - 'apps/*'\n");
    await putFile(
      root,
      'package.json',
      JSON.stringify({ name: 'root', private: true }),
    );
    const base = 'export default {\n  maxWarnings: 0,\n};\n';
    // apps/api only reformats and comments: token signature folds those.
    await createWorkspace(root, 'apps/api', {
      'eslint.config.mjs': 'export default {/* tuned */maxWarnings: 0};\n',
    });
    await createWorkspace(root, 'apps/web', { 'eslint.config.mjs': base });
    await putFile(
      root,
      'config-loom.yaml',
      [
        'files:',
        "  'eslint.config.mjs':",
        '    default: |',
        '      export default {',
        '        maxWarnings: 0,',
        '      };',
        '',
      ].join('\n'),
    );
    await putFile(
      root,
      'apps/web/eslint.config.mjs',
      'export default {\n  maxWarnings: 5,\n};\n',
    );
    const result = await updateLoom(root, { runner: fakePnpmRunner });
    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]!.diverging).toEqual(['apps/web']);
    expect(result.reports[0]!.excludeAdded).toEqual(['apps/web']);
    expect(result.reports[0]!.newEntries[0]!.key).toBe('web');
    // the token-equivalent file is held, never rewritten, never split
    expect(await getRel(root, 'apps/api/eslint.config.mjs')).toBe(
      'export default {/* tuned */maxWarnings: 0};\n',
    );
  });

  it('missing files are not divergence — sync recreates them', async () => {
    const root = await baseRepo();
    await unlink(join(root, 'apps/web/tsconfig.json'));
    const result = await updateLoom(root, { runner: fakePnpmRunner });
    expect(result.reports).toHaveLength(0);
    expect(result.changed).toBe(false);
    expect(result.sync!.created).toBe(1);
    expect(result.sync!.unchanged).toBe(2);
  });

  it('renames the new entry when its key collides', async () => {
    const root = await baseRepo();
    const config = await readLoom(root);
    // squat the key the split would synthesize for apps/api
    config.files['api'] = {
      filename: 'jsconfig.json',
      default: '{}\n',
    };
    await writeLoom(root, config);
    await putFile(root, 'apps/api/tsconfig.json', tsConfig({ target: 'es5' }));
    const result = await updateLoom(root, { runner: fakePnpmRunner });
    expect(result.reports[0]!.newEntries[0]!.key).toBe('api-2');
    const loom = parseYaml(await getRel(root, 'config-loom.yaml')) as {
      files: Record<string, unknown>;
    };
    expect(Object.keys(loom.files)).toContain('api-2');
  });
});
