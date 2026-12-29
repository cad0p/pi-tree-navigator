#!/usr/bin/env bash
# Build the archive that Pi Roam and bb load on a piercloud:
# pi-tree-navigator-<version>-pc.tar.gz and its .sha256.
#
# Everything goes out as source but four files: durable/pi.ts,
# durable/roam-accounts.ts and durable/export-tools.ts are bundled with what
# they import, because neither app has pi's packages, and
# durable/export-page.ts goes out as the page it makes. extensions/ stays
# outside the bundles: the core and pi-kit.ts must exist once.
#
# Reproducible: sorted names, fixed owner, mode and mtime, gzip without a name.
#
#   pack-pc.sh [outdir] [version]            the archive
#   pack-pc.sh --folder <folder> [version]   the same files as a folder: npm packs it with the package
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
folder=""
if [[ "${1:-}" == --folder ]]; then folder=${2:?--folder needs a folder}; shift; fi
out=${1:-$root/dist-pc}
version=${2:-$(node -p "require('$root/package.json').version")}
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$ ]] || { echo "pack-pc: '$version' is not a version" >&2; exit 2; }
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/durable" "$stage/extensions/navigate-tree"
cd "$root"
cp pc.json plugin.json *.module.css README.md CHANGELOG.md LICENSE "$stage/"
cp plugin.ts remote.ts messages.ts contract.web.ts composer.ts double-escape.tsx export.tsx folds.ts pane.tsx rights.ts server.ts web.tsx worker.ts "$stage/"
cp durable/*.ts "$stage/durable/"
rm -f "$stage"/durable/*.test.ts "$stage/durable/test-types.ts"
# Some packages inside are CommonJS and ask for node's modules with require().
# A Pi Roam plugin may not read import.meta; nothing here loads a file by it.
banner='import { createRequire as requireOf } from "node:module"; const require = requireOf("file:///");'
for name in pi roam-accounts export-tools; do
  # The rows of the other extensions take one thing from pi's package, how a key is called: the whole package stays out.
  own=()
  [[ $name != export-tools ]] || own=(--alias:@earendil-works/pi-coding-agent=./node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/keybinding-hints.js)
  rm "$stage/durable/$name.ts"
  node_modules/.bin/esbuild "durable/$name.ts" --bundle --platform=node --format=esm --target=node22 \
    '--external:../extensions/*' "--banner:js=$banner" \
    '--define:import.meta.url="file:///pi-tree-navigator/pi.js"' \
    --alias:@earendil-works/pi-ai/compat=./scripts/not-bundled.mjs \
    --alias:undici=./scripts/not-bundled.mjs --alias:cross-spawn=./scripts/not-bundled.mjs "${own[@]}" \
    --log-level=warning --outfile="$stage/durable/$name.js"
  sed -i "s#/$name\.ts\"#/$name.js\"#" "$stage/worker.ts" "$stage"/durable/*.ts
done
rm "$stage/durable/export-page.ts"
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --input-type=module -e '
for (const [name, value] of Object.entries(await import(process.argv[1]))) console.log(`export const ${name} = ${JSON.stringify(value)};`);
' "$root/durable/export-page.ts" > "$stage/durable/export-page.js"
sed -i 's#/export-page\.ts"#/export-page.js"#' "$stage/worker.ts"
# The pi CLI's own entry, its pi bindings and its terminal rows stay out.
for file in extensions/navigate-tree/*.ts; do
  case "$(basename "$file")" in
    *.test.ts | index.ts | pi-bind.ts | pi-session.ts | rows.ts | context-tokens.ts) ;;
    *) cp "$file" "$stage/extensions/navigate-tree/" ;;
  esac
done
node -e '
const fs = require("fs");
const [dir, version, root] = process.argv.slice(1);
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (name, value) => fs.writeFileSync(dir + "/" + name, JSON.stringify(value, null, 2) + "\n");
for (const name of ["pc.json", "plugin.json"]) write(name, { ...read(dir + "/" + name), version });
const { name, description, license } = read(root + "/package.json");
write("package.json", { name, version, type: "module", description, license, peerDependencies: { "@earendil-works/pi-roam": "^1.11.0" } });
' "$stage" "$version" "$root"
node scripts/check-archive-imports.mjs "$stage"
if [[ -n "$folder" ]]; then
  rm -rf "${root:?}/$folder"
  mkdir -p "$root/$folder"
  cp -R "$stage/." "$root/$folder/"
  exit 0
fi
mkdir -p "$out"
name="pi-tree-navigator-$version-pc.tar.gz"
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime='@0' --mode='u=rwX,go=rX' -C "$stage" -cf - . | gzip -9 -n > "$out/$name"
(cd "$out" && sha256sum "$name" > "$name.sha256")
echo "$out/$name"
