/**
 * The pi CLI's own export page (/export), made by the CLI's own code, with
 * EXPORT_HOLE where a session goes. scripts/pack-pc.sh runs this once and packs
 * the page: a host has no pi packages.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportFromFile } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/export-html/index.js";
import { getResolvedThemeColors } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";

/** pi's page reads its session as base64 of {header, entries, leafId}. */
export const EXPORT_HOLE = "{{SESSION}}";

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

/** The colours of pi's two themes, for export-tools.ts: a host has no theme files. */
export const EXPORT_COLORS = {
  dark: getResolvedThemeColors("dark"),
  light: getResolvedThemeColors("light"),
};

/** The page in pi's two themes. */
export const EXPORT_PAGES = {
  dark: await makePage("dark"),
  light: await makePage("light"),
};
