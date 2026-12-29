/**
 * Draws tool calls for the export page as the pi CLI does, with the CLI's own
 * code: the page itself draws only bash, read, write, edit and ls. Known here
 * are pi's own tools, its script tool, and the tools of the two extensions
 * below; the page shows a call of any other tool as plain text.
 * scripts/pack-pc.sh bundles this file.
 */
import {
  KeybindingsManager,
  setKeybindings,
  Text,
} from "@earendil-works/pi-tui";
import { KB_RENDERERS } from "../node_modules/@cad0p/pi-napkin/extensions/napkin-context/renderers.ts";
import { DEFAULT_AGENTS } from "../node_modules/@cad0p/pi-subagents-tintinweb/src/shared/default-agents.ts";
import {
  agentRenderers,
  sendMessageRenderers,
} from "../node_modules/@cad0p/pi-subagents-tintinweb/src/ui/tool-renderers.ts";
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

// A cut output says how to see the rest: here with a click, as the page's own words say.
setKeybindings(
  new KeybindingsManager({
    "app.tools.expand": { defaultKeys: "click" as "o" },
  }),
);

const DRAWN_BY_PAGE = new Set(["bash", "read", "write", "edit", "ls"]);
const RENDERERS = new Map<string, unknown>(
  Object.entries({
    ...createAllToolRenderers(),
    codemode: codemodeRenderers,
    // A person's own agent goes by its file's name: its display name isn't here.
    Agent: agentRenderers(
      (type) => DEFAULT_AGENTS.get(type)?.displayName ?? type,
    ),
    SendMessage: sendMessageRenderers(() => undefined),
    ...KB_RENDERERS,
  }),
);

/** A tool's renderers. The call is drawn as not started, or a search or a script would say that it took 0.0s. */
function renderersOf(name: string): Renderers {
  const own = RENDERERS.get(name) as NonNullable<Renderers>;
  return {
    ...own,
    renderCall: (args, theme, context) =>
      own.renderCall?.(args, theme, { ...context, executionStarted: false }) ??
      new Text(name),
  };
}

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
      getToolRenderers: renderersOf,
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
