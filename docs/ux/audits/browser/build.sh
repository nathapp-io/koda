#!/bin/sh
# From repository root, use an empty temporary directory.
set -eu
target=${1:?Supply an empty absolute temporary directory}
test -d "$target" && test -z "$(ls -A "$target")" || exit 1
cd apps/web
cp -R app.vue assets components composables error.vue i18n layouts lib middleware nuxt.config.ts package.json pages plugins public server tailwind.config.ts tsconfig.json "$target/"
ln -s "$PWD/node_modules" "$target/node_modules"
cd "$target"
sed -i.bak '/export default defineNuxtConfig({/a\
  ssr: false,\
  nitro: { prerender: { crawlLinks: false, routes: ["/"] } },
' nuxt.config.ts
sed -i.bak 's/<token>/‹token›/g;s/<feature>/‹feature›/g' i18n/locales/*.json
NUXT_TELEMETRY_DISABLED=1 E2E_RUN=1 node_modules/.bin/nuxt generate
