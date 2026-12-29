#!/usr/bin/env node
/**
 * Refuse an archive a host cannot load: a module its entries import is missing,
 * or a file imports a package the host does not have (pc-agentd has none, Pi
 * Roam only its own). Usage: check-archive-imports.mjs <staged-dir>
 */
import { isBuiltin } from "node:module";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const stage = resolve(process.argv[2] ?? "");
const ROAM = /^@earendil-works\/(pi-roam\/v1|elanor-react$|elanor-react\/|elanor-markdown\/)/;
const HOSTS = { "durable/index.ts": [], "server.ts": [ROAM], "worker.ts": [ROAM], "web.tsx": [ROAM, /^react/] };

for (const [entry, allowed] of Object.entries(HOSTS)) {
  await build({
    entryPoints: [join(stage, entry)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    outdir: "out",
    logLevel: "error",
    plugins: [
      {
        name: "packages",
        setup(on) {
          on.onResolve({ filter: /^[^./]/ }, ({ path, kind }) => {
            if (kind === "entry-point") return undefined;
            if (isBuiltin(path) || allowed.some((ok) => ok.test(path))) {
              return { path, external: true };
            }
            return { errors: [{ text: `${entry}: no host has ${path}` }] };
          });
        },
      },
    ],
  });
}
