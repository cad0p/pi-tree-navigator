/**
 * Draws tool calls for the export page as the pi CLI does, with the CLI's own
 * code: the page itself draws only bash, read, write, edit and ls. Known here
 * are pi's own tools, so its script tool too; the page shows a call of another
 * extension's tool as plain text. scripts/pack-pc.sh bundles this file.
 */
import { createToolHtmlRenderer } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/export-html/tool-renderer.js";
import { createAllToolRenderers } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/renderers/index.js";
import { codemodeRenderers } from "../node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/renderer.js";
import {
  setThemeInstance,
  Theme,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import type { DrawCall } from "./chat.ts";

type Renderers = ReturnType<
  Parameters<typeof createToolHtmlRenderer>[0]["getToolRenderers"]
>;

const DRAWN_BY_PAGE = new Set(["bash", "read", "write", "edit", "ls"]);
const RENDERERS = new Map<string, unknown>(
  Object.entries({ ...createAllToolRenderers(), codemode: codemodeRenderers }),
);

/** Marks a colour by its place in the list: rgb(1,0,place). */
const MARK = /rgb\(1,0,(\d+)\)/g;

/** The marked colours as the page's variables, which follow its theme. Only in our own style attributes: text has its quotes escaped. */
function asVariables(
  html: string | undefined,
  names: readonly string[],
): string | undefined {
  return html?.replace(/<span style="[^"]*"/g, (span) =>
    span.replace(MARK, (_, place) => `var(--${names[Number(place)]})`),
  );
}

/** `names`: the theme's colours. */
export function toolDrawer(names: readonly string[]): DrawCall {
  const colors = Object.fromEntries(
    names.map((name, place) => [
      name,
      `#0100${place.toString(16).padStart(2, "0")}`,
    ]),
  );
  const theme = new Theme(
    colors as ConstructorParameters<typeof Theme>[0],
    {} as ConstructorParameters<typeof Theme>[1],
    "truecolor",
  );
  // pi's theme leaves these to chalk, which is off without a terminal.
  theme.bold = (text) => `\x1b[1m${text}\x1b[22m`;
  theme.italic = (text) => `\x1b[3m${text}\x1b[23m`;
  theme.underline = (text) => `\x1b[4m${text}\x1b[24m`;
  return (call, result) => {
    if (DRAWN_BY_PAGE.has(call.name) || !RENDERERS.has(call.name)) return;
    // The highlighter reads the theme from here.
    setThemeInstance(theme);
    const drawer = createToolHtmlRenderer({
      getToolRenderers: (name) => RENDERERS.get(name) as Renderers,
      theme,
      cwd: "/",
    });
    const callHtml = drawer.renderCall(call.id, call.name, call.arguments);
    const drawn =
      result &&
      drawer.renderResult(
        call.id,
        call.name,
        result.content as Parameters<typeof drawer.renderResult>[2],
        result.details,
        result.isError,
      );
    return {
      callHtml: asVariables(callHtml, names),
      resultHtmlCollapsed: asVariables(drawn?.collapsed, names),
      resultHtmlExpanded: asVariables(drawn?.expanded, names),
    };
  };
}
