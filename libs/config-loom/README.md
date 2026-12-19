<p align="center">
  <img
    src="https://raw.githubusercontent.com/codibre/monorepo-utils/main/docs/logo.jpg"
    alt="config-loom logo: two interwoven curly braces"
    width="150"
    height="150"
  />
</p>

# config-loom

> Eliminate config drift in pnpm + Turborepo monorepos.

A 50-package monorepo rots the same way: every `tsconfig.json` starts as a
copy-paste, then one "quick fix" at a time turns fifty identical files into
fifty snowflakes. Nobody reviews those diffs; they are invisible debt.

**config-loom** keeps one template file — `config-loom.yaml` — in git, and
generates every per-project config file from it:

```yaml
files:
  tsconfig.json:
    # everything starts here — JSON stays JSON (a block scalar, not
    # YAML-prop surgery)
    default: |
      {
        "compilerOptions": { "target": "es2023", "strict": true },
        "include": ["src"]
      }
    rules:
      # patterns are regexes matched (full match) against the workspace
      # directory path, deep-merged over the default, top to bottom
      - pattern: libs/.*-application
        value: |
          { "compilerOptions": { "composite": true } }
      - pattern: apps/bff|apps/vd-gestao-admin
        value: |
          { "compilerOptions": { "types": ["node"] } }
```

Then every workspace gets its `tsconfig.json` regenerated before any turbo
command runs — and when wired as a turbo task the task is `cache: false`,
so a stale cache entry can never hide a newly added workspace.
The generated files are **gitignored**: no more config diffs in pull requests,
no more someone hand-editing a generated file.

```sh
pnpm add -D -w @codibre/config-loom  # once: root devDependency
pnpm exec config-loom init           # reverse-engineers config-loom.yaml from your existing configs
pnpm exec config-loom sync           # (re)generate everything
pnpm exec config-loom check          # CI gate: fail if anything drifted
```

> Before the first `init`, give the repo the shape `init` rewards: package
> configs that **inherit** a root base instead of copying one — see
> [Before `init`: give your configs a base](#before-init-give-your-configs-a-base).

## Why not X?

| Tool                                                                                                  | What it does                       | Why we built this instead                                                                               |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------- |
| [Projen](https://projen.io)                                                                           | Config-as-code, generates projects | Opinionated project model; heavy to retrofit into an existing 50-package monorepo.                      |
| [moon](https://moonrepo.dev) `project.sync`                                                           | File templates + syncing           | Requires migrating task running to moon.                                                                |
| Nx generators/plugin graph                                                                            | Scaffold + inference               | Nx-specific; Turborepo has **no plugin lifecycle hooks** by design, so there is nothing to hook into.   |
| [manypkg](https://github.com/trymanypkg/manypkg) / [Syncpack](https://github.com/JamieMason/syncpack) | package.json consistency only      | `package.json` is precisely what config-loom refuses to generate (pnpm resolves the workspace from it). |
| `turbo gen` (Plop)                                                                                    | Scaffolding                        | One-shot generation; does not keep existing files in sync continuously.                                 |

Turborepo's official answer to drift is shared presets (`extends:
"@repo/tsconfig/base"`), which works — but leaves a committed per-project file
that can still diverge (and reviewers still read it). config-loom deletes
that file entirely.

## Getting started

### 1. Add it to the workspace root

```sh
pnpm add -D -w @codibre/config-loom
```

### 2. Run init

```sh
pnpm exec config-loom init --dry-run   # preview: shows the config-loom.yaml it would write
pnpm exec config-loom init             # writes config-loom.yaml, deletes the scattered files,
                              # git-rms them from the index, adds the .gitignore block
```

`init` asks pnpm itself which projects exist (`pnpm -r exec pwd`), scans every workspace for known config
files (`tsconfig.json`, `eslint.config.mjs`, `vitest.config.mts`,
`jest.config.js`, `nest-cli.json`, …), clusters them by content, takes the
shared skeleton as `default`, and emits delta rules for each exception. Keys
are synthesized to stay short and future-proof instead of enumerating paths:
naming families (`libs/.*-application`), whole directories (`apps/.*`), a
directory minus a few siblings (`libs/adapters/(?!legacy-sql$|old-auth$).*`),
and per-directory composites for clusters spanning several folders
(`apps/.*|libs/(?:domain/x|shared/(?:a|b))`). Workspaces that never had the
file become `exclude` families — including **broad shape families** derived
from token boundaries in the missing names (`.*-rs` excludes every rust
subproject of `fluent-iterable`, present and future). Every candidate —
rule key or exclude pattern — is validated against the full workspace set:
it must cover its target and touch nothing it must not, so a key never
over-matches today, and the shape-based ones keep holding tomorrow when a
new project joins the family. Only when nothing collapses does a key fall
back to the exact `apps/bff|apps/other` alternation (and a sparse file
without a compact cover is scoped with `include`). Use
`--files tsconfig.json,eslint.config.mjs` to restrict the scope.

tsconfig deltas are computed with TypeScript semantics, not byte equality:
`./dist` and `dist` address the same directory, a bare `src` includes exactly
what `src/**/*` includes, and `include`/`exclude`/`files` are **sets** — the
same globs in another order (or with a duplicate) compile the same files. A
rule that differs from `default` only in such spellings is pruned down to its
real differences — e.g. a library whose compiler options match the default
but simply has no `exclude` ends up as a `libs/delta` rule carrying the JSON
text `{ "exclude": null }`, and a library that is merely spelled differently
joins the `default` outright.

### 3. Wire it up — one line (init does it for you)

```jsonc
// package.json (root)
{
  "scripts": {
    "postinstall": "config-loom sync",
  },
}
```

`init` writes exactly this. If the repo also has a **`turbo.json`**, init
wires that too — the `//#config-loom` root task (wired `{ "cache": false }`,
see the Turborepo upgrade below) plus `dependsOn: ["//#config-loom"]` on
every other task, and the small `config-loom` script the task runs. All edits are
surgical (jsonc-parser): comments and formatting survive, nothing that
exists is overwritten (a custom `postinstall` earns a note to chain
`config-loom sync` instead), and everything is idempotent — `config-loom
wire` re-applies the wiring any time, `init --no-wire` opts out.

That one script is the whole integration. `pnpm install` — fresh clone, CI runner, or a
Tuesday afternoon pull — regenerates every managed file, and the files are on
disk before anything else runs (TS server included). It is task-runner
agnostic: works with npm/yarn/pnpm scripts, Turborepo, moon, or no runner at
all. Add a CI gate with a second script, since `check` never writes:

```jsonc
"check:configs": "config-loom check"
```

**Optional Turborepo upgrade.** Turbo has no plugin API, but you can also
declare a root task so every turbo command re-syncs first — useful when
installs run with `--ignore-scripts`, or when you want drift caught between
commands rather than only at install time:

```jsonc
// turbo.json — also add script "config-loom": "config-loom sync"
{
  "tasks": {
    "//#config-loom": { "cache": false },
    "build": { "dependsOn": ["//#config-loom", "^build"] },
    "test": { "dependsOn": ["//#config-loom"] },
  },
}
```

The task is `{ "cache": false }` **only** — no `inputs`, no `outputs`. It
must re-run on every turbo invocation so a stale cache entry can never hide
a newly added workspace; the sync itself takes about a second and dependent
tasks keep their own cache hits. `outputs` would be inert under `cache:
false`, and with no `inputs` turbo's broad default applies — any root-file
change re-runs the task — an accepted trade-off for never serving stale
config. Never list package manifests in `inputs`: one global hash across
every package would couple unrelated packages together.

## Before `init`: give your configs a base

config-loom is built for monorepos where subprojects **inherit** a base
config. The shape of your repo _before_ `init` decides the quality of the
loom you get: `init` clusters files by exact content, so thin inherited
configs collapse into one clean default plus small rules, while thick
standalone configs produce many rules full of copy-paste noise (paths,
package names, flags that drifted apart by accident).

Recommended shape — one base per config family at the **repo root**, each
package config referencing it and adding only genuine overrides:

```
repo/
├── tsconfig.base.json      ← shared compilerOptions (stays manual)
├── vitest.base.ts          ← shared test setup      (stays manual)
└── packages/
    ├── api/tsconfig.json   ← extends the base + { "outDir": "dist" }
    └── web/tsconfig.json   ← identical → clusters into one default, zero rules
```

```jsonc
// packages/api/tsconfig.json — thin by design
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "outDir": "dist", // the ONLY thing that differs
  },
}
```

```ts
// packages/api/vitest.config.ts — compose, don't copy
import { mergeConfig } from 'vitest/config';
import base from '../../vitest.base';

export default mergeConfig(base, {
  test: { include: ['src/**/*.spec.ts'] },
});
```

Why it pays off:

- **`init` gets clean.** Every package whose config is just `extends` is
  byte-identical: one cluster, zero rules. Only true differences become
  one-key rules — diffs a human can approve at a glance.
- **Rules stay honest.** With thick standalone files, `init` invents rules
  to reconcile coincidental differences and misses real ones buried in the
  bulk. With inheritance, a rule means "this workspace really is
  different".
- **The root base is not loom-managed** — workspaces are packages, the repo
  root is not one. It stays the manual source of truth; loom polices the
  thin leaf files.

Prefer loom itself as the inheritance engine instead? Skip the native
chain: put the base in the entry as `default:` — or as
`template: ./tsconfig.base.json`, reusing the root file — and let rules
carry the per-workspace overrides. Loom then writes each file **fully
materialized**; remove any `extends`/import from those files, because sync
overwrites them whole. Pick one style per file entry — inherited thin
files, or flattened generation — never both in the same file.

Finally, `exclude` anything that is not a real consumer (`fixture*`,
`example*`, playgrounds): config-loom never writes into a workspace that
lacks the `scripts.build` / `main` / `module` marker, and a stray
half-config in a fixture fragments your clusters for no reason.

## `config-loom.yaml` reference

> The template is YAML on purpose: `default` is a plain property, `rules` is
> a list of `{ pattern, value }` entries (no escaped quotes, no comma wall),
> text values are native multiline block scalars — and `json`/`jsonc` values
> are **JSON text** block scalars too, so a tsconfig stays a tsconfig:
> readable, diffable, copy-pasteable — big scripts can live in `template:`
> files instead of the config, and comments document the regex rules right
> where they matter. The canonical file is `config-loom.yaml`
> (`config-loom.yml` also loads); the pre-YAML `config-loom.jsonc` /
> `config-loom.json` are **not** read anymore — `init --force` removes any
> stray legacy file. Generated files follow the same
> law: banners only where comments are safe for _every_ consumer — a file
> named `*.jsonc` opted in by name and gets one.
> `tsconfig.json`/`jsconfig.json` do **not**: tsc tolerates comments but
> `require('tsconfig.json')` (jest configs, bundlers) is Node's strict JSON
> parser. Everything else renders as strict JSON, no banner — per-entry
> `banner: true|"<string>"` and `format: jsonc` override if your tools
> tolerate comments).

Top level:

| Key       | Default  | Meaning                                                               |
| --------- | -------- | --------------------------------------------------------------------- |
| `exclude` | `[]`     | Regexes of workspace directories to skip entirely.                    |
| `files`   | required | Map of entry name → file entry (the entry writes one workspace file). |

Workspace discovery is delegated to pnpm itself — `pnpm -r exec pwd` runs in
the repo root and every reported directory is a workspace (the root is not).
That honours all of pnpm's own semantics without reimplementing them, so
pnpm is required **for now**; support for other package managers may come
later. You do not need `pnpm-workspace.yaml` in any `inputs` list to catch
new projects: the wired task is uncached and re-runs on every command.

Per-entry fields:

| Key        | Default                                                                                                                                                                            | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `filename` | the entry's key in `files:`                                                                                                                                                        | The workspace-relative file this entry writes. **Several entries may share one filename** to serve different subsets (see below).                                                                                                                                                                                                                                                                                                                               |
| `include`  | every workspace                                                                                                                                                                    | One regex or a list of regexes: the workspace directories this entry generates for.                                                                                                                                                                                                                                                                                                                                                                             |
| `exclude`  | `[]`                                                                                                                                                                               | One regex or a list of regexes that must NEVER get this file from this entry — a hard opt-out beating `default` and every rule. Prefer families (`packages/mq-.*`, `.*-rs`) over name lists: new projects joining the family stay excluded for free.                                                                                                                                                                                                            |
| `format`   | `jsonc` for `tsconfig`/`jsconfig`/`*.jsonc`, `json` for other `.json`, `yaml` for `.yaml`/`.yml`, `ts` for `.ts`/`.mts`/`.cts`/`.tsx`/`.js`/`.mjs`/`.cjs`/`.jsx`, `text` otherwise | `json`, `jsonc` (comments tolerated when read), `yaml` (parsed document: deep-merged like `json`; indentation, quoting, comments and key order never count as drift), `ts` (verbatim source; two files differing only in whitespace, comments, quote style or trailing commas are the same content) or `text` (verbatim content)                                                                                                                                |
| `arrays`   | `replace`                                                                                                                                                                          | What a rule's array does to the base array: `replace`, `concat` or `unique`                                                                                                                                                                                                                                                                                                                                                                                     |
| `banner`   | `*.jsonc` only: warning comment; else none                                                                                                                                         | Header line. `false` disables; `true` works for `jsonc`/`ts`/`yaml` (comment syntax follows the format); explicit strings work for anything but `json`.                                                                                                                                                                                                                                                                                                         |
| `default`  | required (or `template:`)                                                                                                                                                          | Base content for every workspace in the entry's scope. For `json`/`jsonc` it is JSON text (a block scalar) or a YAML mapping — both parse to the same value; `init` writes JSON text. For `yaml` it is YAML text (block scalar) or a mapping — `init` writes YAML text, so the managed document never mixes with loom properties. For `ts`/`text` it is a source string (`ts` values must parse). There is no null/opt-in mode: scope with `include`/`exclude`. |
| `template` | —                                                                                                                                                                                  | Instead of `default`: a **repo-relative file** used as the base — verbatim for `text`/`ts`, parsed for `json`/`jsonc` (comments allowed) and `yaml`.                                                                                                                                                                                                                                                                                                            |
| `rules`    | `[]`                                                                                                                                                                               | Ordered list of `{ pattern, value }` or `{ pattern, template }` entries; values must have content.                                                                                                                                                                                                                                                                                                                                                              |

Script rules read best in YAML — block scalars keep the script verbatim.
`.ts`/`.mts`/`.js`/`.mjs`/… files default to `format: ts`, where the content
is compared as a token stream: prettier nudges (indentation, quotes,
comments, trailing commas) never spawn a spurious rule or drift:
`yaml` files work the same way from the other side: content is compared as
the PARSED document (indentation, quoting, comments and key order fold;
list order and scalar types stay data), and rules deep-merge like `json`
with `~` (null) removing inherited keys.

```yaml
files:
  eslint.config.mjs:
    default: |
      import base from '@repo/eslint-config';
      export default base;
    exclude: libs/.*-legacy # these workspaces never get the file
    rules:
      - pattern: apps/.*-front
        value: |
          import front from '@repo/eslint-config-front';
          export default front;
      - pattern: libs/other-front
        template: templates/eslint-other-front.mjs # content from a file
```

`template` keeps big payloads out of the config (and syntax-highlighted on
their own): repo-relative, must stay inside the repo, and — like the config
itself — it is read on every run (the turbo task is uncached), so editing
one takes effect on the next command.
`init` does this for you: any rendered value longer than
`--template-threshold` lines (default 40) is written to
`.config-loom/<file>/default<ext>` — for rules, the file is named after the
rule's pattern when it is simple (a literal path `libs/core` → `core`, a
naming family `packages/mq-.*` → `mq`, `.*-sdk` → `sdk`, an alternation
`libs/(?:mq-one|mq-two)` → `mq`, a directory family `apps/.*` → `apps`),
falling back to `rule-N<ext>` for regex shapes a stem could misrepresent —
and referenced by `template:`. The generator reads them on every run:
commit them together with `config-loom.yaml`. Pass `--template-threshold 0`
to keep everything inline.

Rule semantics:

- `default` (the property above `rules`) is the base content — it always
  exists; which workspaces receive the file is scope (`include`/`exclude`),
  never content. Every rule `pattern` is a JavaScript regular expression,
  matched **fully anchored** (`^(?:pattern)$`) against the workspace
  directory path relative to the repo root (`apps/bff`, `libs/some-ui`…),
  always with posix separators. Patterns are never special: even
  `pattern: default` just matches a workspace folder literally named
  `default`.
- For `json`/`jsonc`, every matching rule is deep-merged over the accumulated
  value **in declaration order** — the last rule wins on conflicts. Arrays
  follow `arrays`; everything else is overwritten. A `null` **inside** a
  rule value removes an inherited key (JSON Merge Patch, RFC 7386) — only
  a whole null value is forbidden.
- For `text`, the **last matching rule replaces** the content entirely.
- When a file is missing from some workspaces, `init` scopes it instead of
  opting it in: a `default` + compact `exclude` family when the missing
  workspaces collapse (`packages/mq-.*`, `.*-rs` — future projects joining
  the family are ignored for free), otherwise a `default` + `include` over
  the holders.
- Rule values must be objects or JSON-text strings (`json`/`jsonc`), or
  strings (`text`).

### One file, several entries

`files:` keys name entries, not files — `filename:` sets the target, so the
same file can be generated differently for disjoint subsets. For each
workspace, the **first** entry whose `include` matches (or has none) is the
one that renders; if that entry's `exclude` also matches, the workspace gets
no file — a claiming entry's exclude is decisive and a later entry never
revives it:

```yaml
files:
  tsconfig-lib:
    filename: tsconfig.json
    include: libs/.*
    default: |
      { "compilerOptions": { "composite": true } }
  tsconfig-rest:
    filename: tsconfig.json
    default: |
      { "compilerOptions": { "noEmit": true } }
```

### What can never be generated

`package.json`, lockfiles, `pnpm-workspace.yaml`, `turbo.json`, `.gitignore`,
`.npmrc` and `config-loom.*` itself: pnpm resolves the workspace from
`package.json`, so template-generating it would undermine the tool itself.
Use [manypkg](https://github.com/trymanypkg/manypkg)/Syncpack for package.json
drift, and [pnpm catalog](https://pnpm.io/catalogs) for dependency versions.

## The `.gitignore` trade-off (read this)

Generated files being gitignored means they exist only where the tool has
run. The `postinstall` wiring above closes that gap by construction — every
`pnpm install` regenerates before any developer or CI job touches the tree —
and `config-loom check` in CI is the safety net. If gitignoring is still
unacceptable for your workflow, don't let init touch git: run
`config-loom init --keep --dry-run`, adapt the config, and commit the
generated files as normal artifacts (`check` still polices them).

## CLI

```
config-loom <command> [options]

  init     Reverse-engineer config-loom.yaml from the configs scattered across
           workspaces; delete, gitignore and regenerate them.
  add      Seed managed files that exist nowhere yet: config-loom add <file...>
           Content comes from --template or from the built-in known templates
           (.release-it.js, .release-it.json — see "Growing the loom").
  refresh  Reconcile the loom with on-disk reality: by default absorbs drift
           conservatively (a hand-edited workspace is split off — exclude on
           its entry, a new entry with the adopted content declared before
           it; reviewed defaults, rules and templates are never rewritten).
           --rebuild redraws every managed entry from disk — the periodic
           compaction. Optionally restrict: config-loom refresh a,b.
  sync     Generate every managed file (creates/updates only what changed).
  check    Exit 1 if any managed file is missing or stale. Never writes.
  wire     (Re)apply the integration: postinstall in the root package.json,
           plus a //#config-loom task in turbo.json when it exists.

  --root <dir>       repository root (default cwd)
  --config <path>    config file path (default <root>/config-loom.yaml)
  --files a,b,...    [init] restrict to these file names
  --template <path>  [add] repo-relative file supplying the content
                     (single filename only)
  --include <regex>  [add] restrict the new entry to matching workspaces
                     (repeatable; patterns are fully anchored, e.g. 'apps/.*')
  --exclude <regex>  [add] workspaces that must never receive the file
  --template-threshold <n>
                     [init] values over n lines move to .config-loom/
                     template files (default 40; 0 keeps everything inline)
  --dry-run          preview, change nothing
  --keep             [init] don't delete existing files
  --force            [init] overwrite the config (removes a legacy JSON one)
  --yes              skip the confirmation prompt
  --no-wire          [init] skip the package.json/turbo.json wiring
  --verbose          also list unchanged files
  -h, --help         show help — works per command: config-loom init --help
  -v, --version      print the version
```

## Growing the loom: `add` and `refresh`

`init` discovers what exists; these commands _grow_ and _heal_.

### `add` — seed a file that exists nowhere yet

A new standard config (a release-it shim, say) starts out present in zero
workspaces, so `init` has nothing to cluster. `add` writes the entry,
generates everywhere and keeps init's full contract — generated files
leave the git index and the `.gitignore` block is re-synthesized from ALL
managed entries, exactly where init would put them:

```sh
config-loom add .release-it.js .release-it.json   # known templates, every workspace
config-loom add .eslintrc.json --template templates/eslint.json --include 'apps/.*'
```

Content sources, in order: `--template <repo-relative path>`; the
**current on-disk instances**, clustered with init's exact machinery — if
workspaces already carry the file (even in divergent flavors like a cargo
release hook), every variant is _adopted_ as default + rules and nothing
is rewritten; the source is reported as `disk`. Only when no workspace
has the file does the built-in **known templates** registry
(`KNOWN_TEMPLATES`: `.release-it.js` and `.release-it.json`, each wiring
one root `.release-it.base.js`) seed it. Anything else errors with hints.
Already-managed files are refused — edit the loom or use `refresh`.

Known templates may contain the `{{root}}` token: at sync time it expands
to one `../` per workspace path segment, so `apps/api` renders
`require('../../.release-it.base.js')` while a root-level `tool` renders
`require('../.release-it.base.js')`. The loom keeps the token; only
rendering expands it.

### `refresh` — reconcile the loom with on-disk reality

Someone hand-edits a generated file, or a new project lands with
hand-written configs — normally that drift fights `sync`. `refresh`
reverses the flow, and its **default mode is the safe one: it only ever
adds**. For every workspace whose file no longer matches what the entry
covering it renders:

1. the existing entry gets an `exclude` covering the diverging
   workspaces (a validated family pattern when one exists; curated
   exclude entries survive verbatim);
2. one new entry per distinct diverging content is declared **before**
   that entry, carrying `filename:`, an `include` over its workspaces
   and the adopted content inline as `default`.

Existing `default`s, `rules`, `template`s and `include`s are **never**
rewritten — reviewed entries stay frozen and the drift shows up as new
scope. The ordering is required by the scope law (an entry's `exclude`
is decisive — a later entry cannot revive a file it kills); the added
`exclude` documents the split and protects the remaining workspaces if
the new entry is ever removed. Divergence is judged with the loom's own
equivalence notions — token signature for `ts`, canonical document for
`yaml`, and tsconfig semantic equality (`./src` ≡ `src`) so spelling
never splits an entry. Files that fail to parse, and files claimed by no
entry at all, are reported and left alone; adopting those is `add` or
`--rebuild` territory. Idempotent: a second run finds nothing.

```sh
config-loom refresh                    # absorb every divergence found
config-loom refresh tsconfig.json      # just this one
config-loom refresh --dry-run          # print the loom it would write
```

**`--rebuild` is the compaction step**: it redraws every managed entry
from the current files with init's exact machinery — re-clustering
`default` + `rules`, generalizing pattern keys, folding converged
workspaces back into the default and pruning rules for workspaces that
no longer exist. Reach for it after restructuring, not after a single
hand edit. What survives untouched: entry keys (alias keys keep
working), curated top-level `exclude`, entries outside the requested
filenames, entries sharing one filename — the splits the default mode
created are respected, and folding one back is a curation call (delete
the split entry, `--rebuild` re-clusters the rest) — and entries whose
files exist nowhere right now. `--rebuild` replaces `template:` sources
with the inline rules found on disk — the workspace becomes the source
of truth.

```sh
config-loom refresh --rebuild          # redraw every managed entry
config-loom refresh --rebuild --dry-run
```

Positioning: `sync` **pushes** the loom to disk; `refresh` **pulls**
reality back — additively by default, wholesale under `--rebuild`.

## Programmatic API

```ts
import {
  loadConfig,
  syncAll,
  checkAll,
  buildPlan,
  initRepo,
  addFiles,
  refreshLoom,
  updateLoom,
  KNOWN_TEMPLATES,
  deepMerge,
  computeDelta,
} from '@codibre/config-loom';

const { config } = await loadConfig(process.cwd());
const report = await syncAll(config, process.cwd(), { dryRun: true });
```

## License

MIT
