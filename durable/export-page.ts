/**
 * The pi CLI's own export page (/export), made by the CLI's own code, with
 * EXPORT_HOLE where a session goes. scripts/pack-pc.sh runs this once and packs
 * the page: a host has no pi packages.
 *
 * pi makes a page for one of its themes. This one holds both and follows the
 * reader's system; print is always the light one. At its end is what Pi Roam
 * adds (export-more.ts), with EXPORT_MORE_HOLE for its data: pi's own script
 * and style stay as pi made them.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { exportFromFile } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/export-html/index.js";
import { getResolvedThemeColors } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";

/** pi's page reads its session as base64 of {header, entries, leafId}. */
export const EXPORT_HOLE = "{{SESSION}}";
/** Base64 of export-more.ts's `More`. */
export const EXPORT_MORE_HOLE = "{{ROAM}}";

async function makePage(themeName: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "pi-export-page-"));
  try {
    const session = join(dir, "session.jsonl");
    const page = join(dir, "page.html");
    writeFileSync(
      session,
      `${JSON.stringify({ type: "session", version: 3, id: "hole", timestamp: new Date(0).toISOString(), cwd: "/" })}\n`,
    );
    await exportFromFile(session, { outputPath: page, themeName });
    const html = readFileSync(page, "utf8");
    const parts = html.split(/(?<=<script id="session-data"[^>]*>)[^<]*/);
    if (parts.length !== 2) throw new Error("pi's export page has changed");
    return parts.join(EXPORT_HOLE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A page before, in and after its theme: the first `:root` rule of its style. */
function splitTheme(page: string): [string, string, string] {
  const [whole, before, colors, after] =
    /^(.*?<style>\s*:root \{)([^}]*)(\}.*)$/s.exec(page) ?? [];
  if (!whole || !before || !colors || !after)
    throw new Error("pi's export page has changed: no theme found");
  return [before, colors, after];
}

/** What Pi Roam adds, as one script. */
function moreScript(): string {
  const { outputFiles } = buildSync({
    entryPoints: [new URL("../export-more.ts", import.meta.url).pathname],
    bundle: true,
    format: "iife",
    target: "es2022",
    write: false,
  });
  const code = outputFiles[0]?.text ?? "";
  if (/<\/script|<!--/i.test(code))
    throw new Error("export-more.ts would end its script element");
  return code;
}

/** Joined by a function's value: a replacement string would expand "$&". */
function insertBefore(html: string, mark: string, added: string): string {
  const at = html.lastIndexOf(mark);
  if (at < 0) throw new Error(`pi's export page has changed: no ${mark}`);
  return html.slice(0, at) + added + html.slice(at);
}

async function makeExportPage(): Promise<string> {
  const [before, light, after] = splitTheme(await makePage("light"));
  const dark = splitTheme(await makePage("dark"));
  if (dark[0] !== before || dark[2] !== after)
    throw new Error("pi's export page differs by theme outside its colours");
  const style = `color-scheme: light;${light}}
    @media screen and (prefers-color-scheme: dark) {
      :root {color-scheme: dark;${dark[1]}}
    `;
  return insertBefore(
    before + style + after,
    "</body>",
    `<script id="roam-data" type="application/json">${EXPORT_MORE_HOLE}</script>
  <script>${moreScript()}</script>
`,
  );
}

/** The names of a pi theme's colours, for export-tools.ts: each is a CSS variable of the page. */
export const EXPORT_COLORS = Object.keys(getResolvedThemeColors("dark"));

export const EXPORT_PAGE = await makeExportPage();
