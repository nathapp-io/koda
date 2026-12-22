#!/usr/bin/env bash
#
# Checks that the api and web Docker images can install their dependencies, without Docker.
#
# The images install from the lockfile `turbo prune` writes, not from the repo's own. A prune can drop an entry the
# app still needs, for example under a versioned override such as `glob@^7` (#724, fixed in #727), and then only the
# image build fails. CI builds no image before a release tag, so this runs the same prune and frozen installs as
# apps/*/Dockerfile. `--lockfile-only` makes bun check the lockfile and install nothing.
#
# Usage: ./scripts/check-image-lockfiles.sh     (needs `bun install` first, for turbo)
#
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
turbo="$root/node_modules/.bin/turbo"
out="$(mktemp -d "${TMPDIR:-/tmp}/koda-image-lockfiles.XXXXXX")"
trap 'rm -rf "$out"' EXIT
export DO_NOT_TRACK=1

[[ -x "$turbo" ]] || { echo "turbo is not installed; run bun install first."; exit 1; }

# Runs one step and prints its output only when it fails.
run() {
  local label="$1" log="$out/step.log"
  shift
  if "$@" > "$log" 2>&1; then
    echo "ok    $label"
  else
    echo "FAIL  $label"
    cat "$log"
    return 1
  fi
}

# The api image deletes devDependencies before its production install (apps/api/Dockerfile, runtime-deps).
strip_dev_dependencies() {
  bun -e '
    const fs = require("fs");
    for (const file of process.argv.slice(1)) {
      const { devDependencies, ...manifest } = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
    }
  ' "$@"
}

check() {
  local app="$1" package="$2"
  cd "$root"
  run "$app: turbo prune" "$turbo" prune "$package" --docker --out-dir "$out/$app" || return 1
  cd "$out/$app/json"
  run "$app: install" bun install --frozen-lockfile --lockfile-only || return 1
  if [[ "$app" == api ]]; then
    run "$app: remove devDependencies" strip_dev_dependencies package.json apps/*/package.json packages/*/package.json || return 1
    run "$app: re-lock" bun install --lockfile-only || return 1
  fi
  run "$app: production install" bun install --frozen-lockfile --lockfile-only --production || return 1
}

failed=0
check api @nathapp/koda-api || failed=1
check web @nathapp/koda-web || failed=1

if [[ "$failed" == 1 ]]; then
  echo "A Docker image would fail to build: its pruned lockfile does not match its manifests."
  echo "Look for a new or changed entry in the root package.json overrides, or in bun.lock."
  exit 1
fi
echo "Both images can install from their pruned lockfiles."
