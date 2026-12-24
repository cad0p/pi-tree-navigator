/**
 * Lets node's test runner load @cad0p/pi-background-work, which ships
 * TypeScript: pi and the archive's bundle compile it, node doesn't.
 */
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

registerHooks({
  load(url, context, next) {
    if (!/node_modules\/@cad0p\/[^?]*\.ts$/.test(url))
      return next(url, context);
    return {
      format: "module",
      source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8")),
      shortCircuit: true,
    };
  },
});
