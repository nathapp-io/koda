# Runner npm release (design)

Status: APPROVED 2026-11-30, implemented on `feat/runner-npm-release`. Step 3 of the 11-29 ruling "the runner ships as an npm package like nax"
(steps 1-2 done: nax #3087 `choiceAnswers`, koda #546 dropped the nax-agent-acp patch).

## Goal

A release tag publishes `@nathapp/koda-runner` to npm at the same version as api, web and cli. A host installs and
upgrades it with:

```sh
bun add -g @nathapp/koda-runner@<version>
koda-runner enroll ...            # first install only
sudo koda-runner install-service  # first install only; an upgrade is `bun add -g` + a service restart
```

Out of scope: the compiled binary (`build:binary` stays as it is, unreleased), moving wk-mac off its checkout,
koda-prod itself (step 4).

## Facts this rests on

- The runner is Bun-only ESM. Runtime imports: `@nathapp/nax-agent`, `@nathapp/nax-agent-acp`, `commander`, and
  `@nathapp/fleet-protocol`, which is a private workspace package exporting runtime values (constants, regexes,
  `isConfigKind`, ...), so it cannot be an npm dependency.
- Nothing in `apps/runner/src` reads files relative to its own source (`import.meta.dir`, `__dirname`): one bundled
  entry file is enough.
- `selfCommand()` is `[process.execPath, Bun.main]` for a non-compiled entry. Checked 11-30: launched through a
  `node_modules/.bin` symlink, `Bun.main` is the package's real `dist/main.js` and `execPath` the absolute bun path,
  so `install-service` writes a stable unit and a `bun add -g` upgrade keeps it valid.
- `DAEMON_VERSION` is `apps/runner/package.json` `version` (JSON import, inlined by the bundler).
- The API stores `daemonVersion` but never compares it; compatibility is `FLEET_PROTOCOL_VERSION` (the sync 426).
- `release.yml` publishes `@nathapp/koda-cli` with npm trusted publishing (OIDC). npm cannot attach a trusted
  publisher to a package that does not exist yet, and a new trusted-publisher config must see its first publish
  within 2 days ([docs](https://docs.npmjs.com/trusted-publishers)).

## Design

### D1. Version lockstep

`apps/runner/package.json` joins `scripts/lib/release-manifests.ts` and the `Validate version` step of
`release.yml`. `bun run release <kind>` bumps it with the others (0.1.0 -> 0.5.3 now, the current release version the lockstep spec requires; 0.5.4 with the others). RELEASING.md
and the manifest comment that say "the runner is versioned on its own" are rewritten. Consequence:
`koda-runner --version` / `daemonVersion` now name the koda release a runner came from.

### D2. Package shape

- Drop `private`; add `publishConfig.access: public`, `license`, `repository`, `files: ["dist"]`,
  `bin: { "koda-runner": "./dist/main.js" }`, `engines.bun` (the repo's Bun floor).
- `@nathapp/fleet-protocol` moves from `dependencies` to `devDependencies` (it is bundled, D3).
- A `build` script: `bun build src/main.ts --target=bun --outfile=dist/main.js` with every package in
  `dependencies` external (read from package.json, so a new dependency cannot silently be inlined), and a
  `#!/usr/bin/env bun` banner. Workspace packages are inlined. No minify, sourcemap `linked` for stack traces.
- `dist/` is gitignored. Turbo `build` already runs per workspace; the runner gains a `build` output.

### D3. Packaging smoke test (CI and release)

`apps/runner/scripts/pack-smoke.ts`, run by a new CI step in the runner job and again by the release job before
publish:

1. `bun run build`, then `npm pack` into a temp dir.
2. The packed `package.json` has no `workspace:` specifier in `dependencies`, and the tarball holds only
   `package.json`, `README.md`, `dist/**`.
3. `bun add <tarball>` into an empty temp project (real registry install of the externals), then
   `node_modules/.bin/koda-runner --version` prints the package version and `koda-runner --help` lists `run`,
   `enroll`, `status`, `install-service`.
4. A bundle import check: the built file contains no `@nathapp/fleet-protocol` import specifier.

This is what catches the bun-patch class of bug for good: it runs the artifact npm users get, not the checkout.

### D4. Release job

A `runner` job in `release.yml`, a copy of the `cli` job's shape: checkout the tag, Bun 1.4.5, Node 24,
"already on npm" check, `bun install --frozen-lockfile`, pack-smoke, `npm publish --access public --tag $NPM_TAG
--provenance` from `apps/runner`. `docker-build` then needs `[info, cli, runner]` (images only after both npm
publishes succeeded, same rule as today), and `release` needs `runner` too.

### D5. One-time npm bootstrap (USER)

Trusted publishing needs the package to exist. Before the first release that includes the runner:

1. User, logged in to npm locally, publishes once from clean main: `cd apps/runner && bun run pack:smoke &&
   npm publish --access public`. D1 already puts the runner at the current release version (0.5.3), so this is
   main's 0.5.3, and the release job's "already on npm" check skips it later. It is `latest` (without provenance)
   only until the next release.
2. User adds the trusted publisher on npmjs.com (same four fields as koda-cli: `nathapp-io` / `koda` /
   `release.yml` / `release`).
3. The next tag (`v0.5.4`, canary first if preferred) publishes through OIDC within 2 days of step 2.

Alternative considered: `npm stage publish` can create a new package (2026-10 npm changelog), but its details are
unverified here; the plain manual publish is known to work.

### D6. Docs

- RELEASING.md: runner in the manifest list, the bootstrap section, the `runner` job.
- `.nax/mono/apps/runner/context.md`: install/upgrade from npm, `build` vs `build:binary`, pack-smoke.
- Runner README (new, ships in the tarball): install, enroll, install-service, upgrade.

## Tests

- release-manifests / release.ts tooling specs: runner manifest listed and bumped.
- `release.yml` workflow specs (existing tooling suite): runner job present, `docker-build` needs it, validate step
  lists `apps/runner/package.json`.
- Build script unit spec: externals = package.json `dependencies`; banner present.
- pack-smoke runs in CI (D3).
- Live check after the first OIDC release: on a scratch home, `bun add -g @nathapp/koda-runner@<v>`,
  `koda-runner --version`, `install-service --dry-run`-equivalent unit render (or step 4 does the real install).

## Risks

- npm install of `@nathapp/nax-agent-acp` pulls its own `bin: nax-agent`; a global install exposes that name too.
  Acceptable (same as installing nax-agent-acp directly); noted in the README.
- A host's global bun version below `engines.bun`: `bun add -g` warns only; the daemon's own startup checks stay
  the guard.
