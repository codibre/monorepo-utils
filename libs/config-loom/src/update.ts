import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { compileConfig, findConfigFile, resolveTemplates } from './config';
import { tsconfigEqual } from './diff';
import { LoomError } from './errors';
import {
  isGitRepo,
  listTrackedFiles,
  untrackFiles,
  updateGitignoreBlock,
} from './git';
import { synthesizeIgnoreList } from './ignore';
import { parseJsonc } from './jsonc';
import {
  isTsConfigName,
  serializeConfig,
  synthesizeExclude,
  synthesizePattern,
  templateStemFromPattern,
} from './init';
import { renderFile, scopeFor } from './render';
import { syncAll } from './sync';
import { tsEquivalent, tsSignature } from './tsformat';
import {
  canonicalJson,
  escapeRegExp,
  isStructured,
  normalizeText,
  readOrNull,
} from './util';
import {
  discoverWorkspaces,
  readWorkspaceGlobs,
  type WorkspaceRunner,
} from './workspaces';
import { parseYamlDocument, yamlEquivalent } from './yamlformat';
import type {
  CompiledScope,
  FileFormat,
  FileSpecInput,
  JsonValue,
  LoomConfigInput,
  SyncResult,
} from './types';

export interface UpdateOptions {
  /** Explicit loom path (default: the first config-loom.yaml/yml at root). */
  configPath?: string;
  /** Restrict to these managed file names (default: all entries). */
  filenames?: string[];
  /** Report only: write neither the loom nor the files. */
  dryRun?: boolean;
  runner?: WorkspaceRunner;
  /** Override pnpm-workspace globs (tests). */
  globs?: string[];
}

export interface UpdateSplitReport {
  /** The loom entry the divergence was found under. */
  key: string;
  file: string;
  /** Workspaces whose file no longer matches what the entry renders. */
  diverging: string[];
  /** Patterns added to the existing entry's `exclude` (empty if none). */
  excludeAdded: string[];
  /** Entries created for the diverging content, declaration order. */
  newEntries: Array<{ key: string; include: string; workspaces: string[] }>;
}

export interface UpdateResult {
  configPath: string;
  /** Whether the loom content changed (comments/whitespace ignored). */
  changed: boolean;
  reports: UpdateSplitReport[];
  /** Files on disk claimed by no entry — reported only, never adopted. */
  unclaimed: Array<{ workspace: string; file: string }>;
  /** Diverging files that could not be parsed — reported, never adopted. */
  unparseable: Array<{ workspace: string; file: string; reason: string }>;
  workspaces: string[];
  gitRepo: boolean;
  /** Managed files taken out of the git index — they stay on disk. */
  untracked: string[];
  /** The full .gitignore block patterns after the update. */
  ignorePatterns: string[];
  /** The loom text as it was (or would be) written. */
  newConfig: string;
  /** The sync validating the loom (a dry-run enumeration on dry runs). */
  sync?: SyncResult;
}

/** The target file an entry writes: its `filename` prop or its key. */
function fileOf(name: string, spec: FileSpecInput): string {
  return spec.filename ?? name;
}

/** The generated banner is not data: an adopted value stores the body
 * without it, and render adds the banner back. */
function stripBanner(raw: string, banner: string | false): string {
  return banner !== false && raw.startsWith(`${banner}\n`)
    ? raw.slice(banner.length + 1)
    : raw;
}

/** The new entry's key: the include pattern's identity token when it has
 * one (families read as names), else the target file's basename minus the
 * final extension. */
function keyStem(include: string, file: string): string {
  const fromPattern = templateStemFromPattern(include);
  if (fromPattern !== undefined) {
    return fromPattern;
  }
  const basename = file.slice(file.lastIndexOf('/') + 1);
  const dot = basename.lastIndexOf('.');
  return dot > 0 ? basename.slice(0, dot) : basename;
}

function uniqueKey(base: string, used: Set<string>, file: string): string {
  let candidate = base === file ? `${base}-split` : base;
  let i = 2;
  while (used.has(candidate)) {
    candidate = `${base}-${i}`;
    i += 1;
  }
  used.add(candidate);
  return candidate;
}

interface Adoption {
  /** Cluster key: canonical JSON, token signature or normalized text. */
  normalized: string;
  /** The value written as the new entry's `default`. */
  value: JsonValue | string;
}

/**
 * Reduce a diverging workspace's disk content to (cluster key, adopted
 * loom value). Throws for unparsable content — the caller reports and
 * leaves the entry untouched: nothing is ever adopted from garbage.
 */
function classify(
  current: string,
  scope: CompiledScope,
  file: string,
  ws: string,
): Adoption {
  const label = `${ws}/${file}`;
  const format: FileFormat = scope.format;
  if (format === 'text') {
    const value = normalizeText(stripBanner(current, scope.banner));
    return { normalized: value, value };
  }
  if (format === 'ts') {
    // Clustered by token signature (formatting never splits a cluster),
    // adopted verbatim as text — minus the generated banner.
    return {
      normalized: tsSignature(current, file),
      value: normalizeText(stripBanner(current, scope.banner)),
    };
  }
  const parsed =
    format === 'yaml'
      ? parseYamlDocument(current, label)
      : parseJsonc(current, label);
  return { normalized: canonicalJson(parsed), value: parsed };
}

/** True when disk and rendered content are the same tsconfig, judged by
 * TypeScript path semantics (./x ≡ x, set-like include/exclude/files). */
function sameTsConfig(
  current: string,
  expected: string,
  format: FileFormat,
  file: string,
): boolean {
  try {
    const a =
      format === 'yaml'
        ? parseYamlDocument(current, file)
        : parseJsonc(current, file);
    const b =
      format === 'yaml'
        ? parseYamlDocument(expected, file)
        : parseJsonc(expected, file);
    return tsconfigEqual(a, b);
  } catch {
    return false;
  }
}

/**
 * Absorb on-disk drift WITHOUT redesigning the loom — the DEFAULT engine
 * of the `refresh` command (owner ruling: one reconcile verb; the redraw
 * moved to `refresh --rebuild`):
 *
 * - `sync` pushes the loom to disk; drift there is overwritten.
 * - `refresh` (this engine) pulls reality and only ever ADDS: an
 *   existing entry's `default`, `rules`, `template` and `include` are
 *   never touched.
 * - `refresh --rebuild` pulls reality and REDRAWS every managed entry —
 *   the compaction this engine cannot do, since append-only never folds
 *   converged workspaces back nor prunes dead rules.
 *
 * For every workspace an entry claims whose file no longer matches what
 * the entry renders — judged with the loom's own equivalence notions:
 * byte-for-byte, token signature for `ts`, canonical document for
 * `yaml`, plus tsconfig semantic equality for tsconfig-family names so
 * spelling-only edits never trigger adoption — this engine:
 *
 * 1. extends the existing entry's `exclude` with a validated family
 *    pattern covering the diverging workspaces and touching none of the
 *    workspaces the entry still serves (curated `exclude` entries
 *    survive verbatim — merge, never rewrite); and
 * 2. declares one new entry per distinct diverging content — `filename`
 *    + a synthesized `include` + the adopted content inline as
 *    `default` — BEFORE the entry it splits off, copying that entry's
 *    `format`/`arrays`/`banner` semantics.
 *
 * The ordering is required by the scope law: once an entry CLAIMS a
 * workspace (no `include` or a matching one), its `exclude` kills the
 * file there and no later entry revives it. Declared first, each new
 * entry wins its cluster before the original is consulted; the added
 * `exclude` is then the explicit, self-documenting opt-out should the
 * new entry ever be removed. When the original entry holds no workspace
 * anymore, no `exclude` is added at all — a blanket exclusion would
 * starve every FUTURE workspace that the new entries' `include` does not
 * match yet.
 *
 * Files claimed by no entry (outside every `include`, or killed by a
 * curated `exclude`) are only reported: adopting them is `add` or
 * `refresh --rebuild` territory, and curated exclusions must never be
 * silently revived. Missing files are not divergence — `sync` creates
 * them. After writing (only when the loom changed) a full sync runs and
 * the git contract (untrack + the wildcard-first `.gitignore` block) is
 * refreshed exactly like init/add/refresh. A second run finds nothing —
 * adopted content is rewritten canonical by that sync — so the absorb
 * mode is idempotent.
 */
export async function updateLoom(
  root: string,
  options: UpdateOptions = {},
): Promise<UpdateResult> {
  const configPath = await findConfigFile(root, options.configPath);
  const parsed = parseYaml(await readFile(configPath, 'utf8'), {
    prettyErrors: true,
  }) as unknown;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LoomError(
      `${configPath}: expected a YAML mapping at the top level`,
    );
  }
  const input = parsed as LoomConfigInput;

  const keysByFile = new Map<string, string[]>();
  for (const [name, spec] of Object.entries(input.files)) {
    const plain =
      spec !== null && typeof spec === 'object' && !Array.isArray(spec);
    const file = plain ? fileOf(name, spec) : name;
    const group = keysByFile.get(file) ?? [];
    group.push(name);
    keysByFile.set(file, group);
  }

  let updateSet: string[];
  if (options.filenames !== undefined && options.filenames.length > 0) {
    updateSet = options.filenames.map((raw) => raw.trim());
    const unknown = updateSet.filter((file) => !keysByFile.has(file));
    if (unknown.length > 0) {
      throw new LoomError(
        `not managed by ${configPath}: ${unknown.join(', ')} — add them first with 'config-loom add'`,
      );
    }
  } else {
    updateSet = [...keysByFile.keys()];
  }

  // The CURRENT loom must compile before anything is compared — a broken
  // loom errors out, it never silently "finds no divergence".
  const resolved = await resolveTemplates(input, root, configPath);
  const config = compileConfig(resolved, configPath);

  const globs = options.globs ?? (await readWorkspaceGlobs(root));
  const workspaces = await discoverWorkspaces(
    root,
    config.exclude,
    options.runner,
  );

  const reports: UpdateSplitReport[] = [];
  const unclaimed: UpdateResult['unclaimed'] = [];
  const unparseable: UpdateResult['unparseable'] = [];
  const usedKeys = new Set(Object.keys(input.files));
  /** key -> replacement spec (exclude extended) + entries spliced before. */
  const splits = new Map<
    string,
    { spec: FileSpecInput; before: Array<{ key: string; spec: FileSpecInput }> }
  >();

  for (const [file, keys] of keysByFile) {
    const entry = config.files[file];
    if (!updateSet.includes(file) || entry === undefined) {
      continue;
    }
    // compileConfig pushes exactly one scope per input entry, per target
    // file, in declaration order — so the group's i-th key owns the
    // entry's i-th scope.
    const scopeOwner = new Map<CompiledScope, string>();
    keys.forEach((key, i) => {
      const scope = entry.scopes[i];
      if (scope !== undefined) {
        scopeOwner.set(scope, key);
      }
    });

    const holders = new Map<string, string[]>();
    const adoptions = new Map<string, Array<Adoption & { ws: string }>>();
    for (const key of keys) {
      holders.set(key, []);
      adoptions.set(key, []);
    }

    for (const ws of workspaces) {
      const scope = scopeFor(entry, ws);
      const target = path.join(root, ws, file);
      if (scope === null) {
        // Claimed by no entry — or killed by a decisive curated exclude:
        // report the file, never adopt it.
        if ((await readOrNull(target)) !== null) {
          unclaimed.push({ workspace: ws, file });
        }
        continue;
      }
      const expected = renderFile(entry, ws);
      if (expected === null) {
        if ((await readOrNull(target)) !== null) {
          unclaimed.push({ workspace: ws, file });
        }
        continue;
      }
      const current = await readOrNull(target);
      if (current === null) {
        // Absence is not divergence — sync creates the file.
        continue;
      }
      const owner = scopeOwner.get(scope) ?? keys[0];
      if (owner === undefined) {
        // Unreachable in a compiled loom (every scope has an owner key),
        // but keeps the maps total without type assertions.
        continue;
      }
      const keepHolding = (): void => {
        const list = holders.get(owner);
        if (list !== undefined) {
          list.push(ws);
        }
      };
      if (current === expected) {
        keepHolding();
        continue;
      }
      if (
        (scope.format === 'ts' && tsEquivalent(current, expected, file)) ||
        (scope.format === 'yaml' && yamlEquivalent(current, expected, file))
      ) {
        // Same code / same document — the loom's own tolerance, the same
        // one sync applies: rewriting would only start a formatting
        // tug-of-war with the repo's tooling.
        keepHolding();
        continue;
      }
      let adoption: Adoption;
      try {
        adoption = classify(current, scope, file, ws);
      } catch (e) {
        unparseable.push({
          workspace: ws,
          file,
          reason: (e as Error).message,
        });
        continue;
      }
      if (
        isStructured(scope.format) &&
        isTsConfigName(file) &&
        sameTsConfig(current, expected, scope.format, file)
      ) {
        // Spelling-level tsconfig semantics must never split the loom.
        keepHolding();
        continue;
      }
      const pending = adoptions.get(owner);
      if (pending !== undefined) {
        pending.push({ ...adoption, ws });
      }
    }

    for (const key of keys) {
      const spec = input.files[key] as FileSpecInput;
      const diverging = adoptions.get(key) as Array<Adoption & { ws: string }>;
      if (diverging.length === 0) {
        continue;
      }
      const heldWorkspaces = holders.get(key) as string[];

      const byNorm = new Map<string, Adoption & { members: string[] }>();
      for (const adoption of diverging) {
        const cluster = byNorm.get(adoption.normalized);
        if (cluster === undefined) {
          byNorm.set(adoption.normalized, {
            ...adoption,
            members: [adoption.ws],
          });
        } else {
          cluster.members.push(adoption.ws);
        }
      }
      let clusters = [...byNorm.values()];
      const ownScope = entry.scopes[keys.indexOf(key)];
      if (
        ownScope !== undefined &&
        isStructured(ownScope.format) &&
        isTsConfigName(file)
      ) {
        // tsconfig semantics fold clusters that canonical JSON splits
        // (the same edit that made two files equal above).
        const folded: Array<Adoption & { members: string[] }> = [];
        for (const cluster of clusters) {
          const twin = folded.find(
            (other) =>
              typeof other.value === 'object' &&
              typeof cluster.value === 'object' &&
              tsconfigEqual(
                other.value as JsonValue,
                cluster.value as JsonValue,
              ),
          );
          if (twin === undefined) {
            folded.push(cluster);
          } else {
            twin.members.push(...cluster.members);
          }
        }
        clusters = folded;
      }
      clusters.sort(
        (a, b) =>
          b.members.length - a.members.length ||
          (a.members[0] as string).localeCompare(b.members[0] as string),
      );

      const before: Array<{ key: string; spec: FileSpecInput }> = [];
      const newEntries: UpdateSplitReport['newEntries'] = [];
      for (const cluster of clusters) {
        const members = [...cluster.members].sort();
        const include = synthesizePattern(members, workspaces, globs);
        const newKey = uniqueKey(keyStem(include, file), usedKeys, file);
        before.push({
          key: newKey,
          spec: {
            filename: file,
            include,
            ...(spec.format !== undefined ? { format: spec.format } : {}),
            ...(spec.arrays !== undefined ? { arrays: spec.arrays } : {}),
            ...(spec.banner !== undefined ? { banner: spec.banner } : {}),
            default: cluster.value,
          },
        });
        newEntries.push({ key: newKey, include, workspaces: members });
      }

      // Priority: the existing entry is differentiated by `exclude` —
      // but only when it still has workspaces to protect. Per the
      // decisive-exclude law, a blanket exclusion over an entry that
      // holds nothing would starve every future workspace the new
      // entries' includes do not cover yet, for no benefit.
      let excludeAdded: string[] = [];
      if (heldWorkspaces.length > 0) {
        const claimed = [...heldWorkspaces, ...diverging.map((d) => d.ws)];
        excludeAdded =
          synthesizeExclude(
            diverging.map((d) => d.ws),
            new Set(heldWorkspaces),
            claimed,
          ) ?? diverging.map((d) => escapeRegExp(d.ws));
      }
      let mergedSpec = spec;
      if (excludeAdded.length > 0) {
        const base =
          spec.exclude === undefined
            ? []
            : Array.isArray(spec.exclude)
              ? [...spec.exclude]
              : [spec.exclude];
        for (const pattern of excludeAdded) {
          if (!base.includes(pattern)) {
            base.push(pattern);
          }
        }
        mergedSpec = { ...spec, exclude: base };
      }
      splits.set(key, { spec: mergedSpec, before });

      reports.push({
        key,
        file,
        diverging: diverging.map((d) => d.ws).sort(),
        excludeAdded,
        newEntries,
      });
    }
  }

  // One pass rebuilds the map: new entries are spliced in BEFORE the key
  // they split off, every untouched entry keeps its exact position.
  const mergedFiles: Record<string, FileSpecInput> = {};
  for (const [key, spec] of Object.entries(input.files)) {
    const split = splits.get(key);
    if (split !== undefined) {
      for (const inserted of split.before) {
        mergedFiles[inserted.key] = inserted.spec;
      }
      mergedFiles[key] = split.spec;
    } else {
      mergedFiles[key] = spec;
    }
  }

  const merged: LoomConfigInput = { ...input, files: mergedFiles };
  // Validate the WHOLE resulting loom before touching disk.
  const newResolved = await resolveTemplates(merged, root, configPath);
  const newCompiled = compileConfig(newResolved, configPath);
  const newConfig = serializeConfig(merged);
  const changed = newConfig !== serializeConfig(input);

  const gitRepo = await isGitRepo(root);
  const tracked = gitRepo ? await listTrackedFiles(root) : new Set<string>();
  const managedEntries: { workspace: string; file: string }[] = [];
  for (const compiled of Object.values(newCompiled.files)) {
    for (const ws of workspaces) {
      if (scopeFor(compiled, ws) !== null) {
        managedEntries.push({ workspace: ws, file: compiled.file });
      }
    }
  }
  const untracked = managedEntries
    .map(({ workspace, file }) => `${workspace}/${file}`)
    .filter((file) => tracked.has(file))
    .sort();
  const ignorePatterns = synthesizeIgnoreList(managedEntries, globs, tracked);

  if (options.dryRun === true) {
    const sync = await syncAll(newCompiled, root, {
      dryRun: true,
      runner: options.runner,
    });
    return {
      configPath,
      changed,
      reports,
      unclaimed,
      unparseable,
      workspaces,
      gitRepo,
      untracked,
      ignorePatterns,
      newConfig,
      sync,
    };
  }

  if (changed) {
    await writeFile(configPath, newConfig, 'utf8');
  }
  const sync = await syncAll(newCompiled, root, { runner: options.runner });
  if (gitRepo) {
    if (untracked.length > 0) {
      await untrackFiles(root, untracked);
    }
    await updateGitignoreBlock(root, ignorePatterns);
  }
  return {
    configPath,
    changed,
    reports,
    unclaimed,
    unparseable,
    workspaces,
    gitRepo,
    untracked,
    ignorePatterns,
    newConfig,
    sync,
  };
}
