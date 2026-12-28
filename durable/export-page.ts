/**
 * The pi CLI's own export page (/export), made by the CLI's own code, with
 * EXPORT_HOLE where a session goes. scripts/pack-pc.sh runs this once and packs
 * the page: a host has no pi packages.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportFromFile } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/export-html/index.js";

/** pi's page reads its session as base64 of {header, entries, leafId}. */
export const EXPORT_HOLE = "{{SESSION}}";

async function makePage(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "pi-export-page-"));
  try {
    const session = join(dir, "session.jsonl");
    const page = join(dir, "page.html");
    writeFileSync(
      session,
      `${JSON.stringify({ type: "session", version: 3, id: "hole", timestamp: new Date(0).toISOString(), cwd: "/" })}\n`,
    );
    // pi's own theme when a person has set none.
    await exportFromFile(session, { outputPath: page, themeName: "dark" });
    const html = readFileSync(page, "utf8");
    const parts = html.split(/(?<=<script id="session-data"[^>]*>)[^<]*/);
    if (parts.length !== 2) throw new Error("pi's export page has changed");
    return parts.join(EXPORT_HOLE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const EXPORT_PAGE: string = await makePage();
