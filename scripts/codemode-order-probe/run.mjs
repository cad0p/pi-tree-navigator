#!/usr/bin/env node
/**
 * codemode-order-probe — when does a codemode script's rewind get refused?
 *
 * Measures one question against the real extension and the real pi runtime: a
 * turn whose tool calls include a `navigate_tree` rewind and another call — is
 * the rewind refused by the solo rule (#37), does the sibling get swallowed by
 * the pending-summary gate, or does the rewind get cancelled so both are
 * resolved (#169)?
 *
 * No model is in the loop. The probe drives pi's real `codemode` tool through
 * `session.extensionRunner.createToolContext(...)`, so the nested calls come
 * from the real QuickJS worker over the real postMessage path, into the real
 * `NestedToolCallRunner`, past the extension's real `tool_call` gate; then it
 * persists the turn's messages and dispatches the real `turn_end` boundary
 * through `session.extensionRunner.emitBoundary(...)`, which is what pi's
 * `finishTurn` calls. Only the conversation is synthetic: an in-memory session
 * seeded with `anchor:start` plus ~20k tokens after it, so the rewind clears
 * the min-savings floor.
 *
 * Run: node scripts/codemode-order-probe/run.mjs [--runs N] [--mode M]
 *   M = parallel | sequential | sibling-first | parallel-sibling-first | all
 */
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import navigateTree from "../../extensions/navigate-tree/index.ts";

const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
/** ~20k tokens after the anchor: well past MIN_REWIND_SAVINGS_TOKENS. */
const FILLER = "lorem ipsum dolor sit amet ".repeat(3000);
const FOCUS = "x".repeat(80);
const SUMMARY_REQUEST_TYPE = "navigate-tree-summary-request";
const OUTCOME_TYPE = "navigate-tree-rewind-outcome";

/** Gate arrival order, filled by the probe extension. It is registered FIRST:
 * a blocking handler short-circuits the chain, so a logger registered later
 * would miss exactly the gates it is meant to record. */
const gates = [];
const probeExtension = (pi) => {
	pi.on("tool_call", (event) => {
		gates.push(event.toolName);
		return undefined;
	});
};

const REWIND =
	'{ action: "rewind", rewindTo: "start", newLabel: "ctx-gathered", summaryFocus: "' +
	FOCUS +
	'" }';
const WRAP =
	"const wrap = (p) => p.then((v) => ({ ok: String(v).slice(0, 120) }), (e) => ({ err: String(e).slice(0, 200) }));";
const READ = 'tools.read({ path: "/etc/hosts" })';

/** The script shapes under test. */
const SCRIPTS = {
	// rewind and a sibling issued in the same tick, rewind first
	parallel:
		WRAP +
		"\nconst [rw, sib] = await Promise.allSettled([\n" +
		"  wrap(tools.navigate_tree(" +
		REWIND +
		")),\n" +
		"  wrap(" +
		READ +
		"),\n]);\n" +
		'text("REWIND|" + JSON.stringify(rw.value ?? rw.reason));\n' +
		'text("SIBLING|" + JSON.stringify(sib.value ?? sib.reason));',
	// awaited in sequence, rewind first (the shape a real session hit)
	sequential:
		WRAP +
		"\nconst rw = await wrap(tools.navigate_tree(" +
		REWIND +
		"));\nconst sib = await wrap(" +
		READ +
		");\n" +
		'text("REWIND|" + JSON.stringify(rw));\n' +
		'text("SIBLING|" + JSON.stringify(sib));',
	// awaited in sequence, sibling first
	"sibling-first":
		WRAP +
		"\nconst sib = await wrap(" +
		READ +
		");\nconst rw = await wrap(tools.navigate_tree(" +
		REWIND +
		"));\n" +
		'text("REWIND|" + JSON.stringify(rw));\n' +
		'text("SIBLING|" + JSON.stringify(sib));',
	// same tick, sibling first
	"parallel-sibling-first":
		WRAP +
		"\nconst [sib, rw] = await Promise.allSettled([\n" +
		"  wrap(" +
		READ +
		"),\n" +
		"  wrap(tools.navigate_tree(" +
		REWIND +
		")),\n]);\n" +
		'text("REWIND|" + JSON.stringify(rw.value ?? rw.reason));\n' +
		'text("SIBLING|" + JSON.stringify(sib.value ?? sib.reason));',
};

/** pi's own `finishTurn` builds a full preview; the extension reads none of it. */
const preview = () => ({
	contextEntries: [],
	contextMessages: [],
	llmMessages: [],
	pendingMessages: [],
	canContinue: true,
});

async function runOnce(work, agentDir, mode, i) {
	gates.length = 0;
	const sm = SessionManager.inMemory(work);
	// The anchor, then the work a rewind collapses.
	const anchor = sm.appendMessage({
		role: "user",
		content: [{ type: "text", text: "seed request" }],
		timestamp: Date.now(),
	});
	for (const text of ["seed answer", FILLER]) {
		sm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text }],
			api: "fake",
			provider: "fake",
			model: "fake",
			usage: ZERO_USAGE,
			stopReason: "stop",
			timestamp: Date.now(),
		});
	}
	sm.appendLabelChange(anchor, "anchor:start");

	// A fresh loader per session: a shared one is stale after a replacement.
	const loader = new DefaultResourceLoader({
		cwd: work,
		agentDir,
		additionalExtensionPaths: [],
		extensionFactories: [
			probeExtension,
			navigateTree,
			createCodemodeExtension({ mode: "on" }),
		],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd: work,
		agentDir,
		resourceLoader: loader,
		sessionManager: sm,
		tools: ["+codemode"],
	});
	try {
		await session.bindExtensions({});
		const codemode = session.agent.state.tools.find(
			(t) => t.name === "codemode",
		);
		if (!codemode) throw new Error("codemode is not active");
		const callerId = "probe-" + mode + "-" + i;
		const code = SCRIPTS[mode];
		// pi persists the assistant message before its tools run.
		const message = {
			role: "assistant",
			content: [
				{ type: "toolCall", id: callerId, name: "codemode", arguments: { code } },
			],
			api: "fake",
			provider: "fake",
			model: "fake",
			usage: ZERO_USAGE,
			stopReason: "toolUse",
			timestamp: Date.now(),
		};
		const messageEntryId = sm.appendMessage(message);
		const ctx = session.extensionRunner.createToolContext(callerId, undefined);
		const out = await codemode.execute(callerId, { code }, undefined, undefined, ctx);
		const toolResult = {
			role: "toolResult",
			toolCallId: callerId,
			toolName: "codemode",
			content: out.content ?? [],
			details: out.details,
			isError: out.isError === true,
			timestamp: Date.now(),
		};
		const toolResultEntryId = sm.appendMessage(toolResult);
		const text = (out.content ?? [])
			.filter((c) => c.type === "text")
			.map((c) => c.text)
			.join("\n");
		// The real turn boundary, exactly as pi's finishTurn dispatches it.
		const boundary = await session.extensionRunner.emitBoundary(
			{
				type: "turn_end",
				turnIndex: 0,
				message,
				toolResults: [toolResult],
				messageEntryId,
				toolResultEntryIds: [toolResultEntryId],
				outcome: "completed",
			},
			preview,
		);
		return {
			mode,
			i,
			rewind: (text.match(/REWIND\|(.*)/) ?? [])[1] ?? "",
			sibling: (text.match(/SIBLING\|(.*)/) ?? [])[1] ?? "",
			gates: gates.slice(),
			drafts: boundary.entries ?? [],
			continue: boundary.continue === true,
			raw: text,
		};
	} finally {
		session.dispose();
	}
}

/** What the model will see: the rewind's own result, the sibling's, the ending. */
function classify(row) {
	const sibling = /blocked/.test(row.sibling) ? "blocked" : "ran";
	const summary = row.drafts.some(
		(d) => d.type === "custom_message" && d.customType === SUMMARY_REQUEST_TYPE,
	);
	const outcome = row.drafts.find(
		(d) => d.type === "custom" && d.customType === OUTCOME_TYPE,
	);
	const ending = outcome
		? "ended (" + outcome.data.reason + ")"
		: summary
			? "summary requested"
			: "no ending";
	if (/accepted/.test(row.rewind)) return "accepted · sibling " + sibling + " · " + ending;
	if (/only tool call/.test(row.rewind)) return "refused (solo) · sibling " + sibling + " · " + ending;
	return "other: " + row.rewind.slice(0, 140);
}

const args = process.argv.slice(2);
const runsAt = args.indexOf("--runs");
const runs = runsAt >= 0 ? Number(args[runsAt + 1]) : 10;
const modeAt = args.indexOf("--mode");
const mode = modeAt >= 0 ? args[modeAt + 1] : "all";
const modes = mode === "all" ? Object.keys(SCRIPTS) : [mode];
for (const m of modes) {
	if (!SCRIPTS[m]) throw new Error('unknown mode "' + m + '"');
}

// The package does not export ./package.json: read it from the entry's root.
const piVersion = (() => {
	try {
		const entry = new URL(import.meta.resolve("@earendil-works/pi-coding-agent"));
		return JSON.parse(readFileSync(new URL("../package.json", entry), "utf8")).version;
	} catch {
		return "?";
	}
})();

const work = await mkdtemp(join(tmpdir(), "codemode-order-probe-"));
const summary = {};
try {
	for (const m of modes) {
		for (let i = 0; i < runs; i++) {
			let row;
			try {
				row = await runOnce(work, work, m, i);
			} catch (error) {
				console.log("[" + m + " #" + i + "] ERROR " + String(error).slice(0, 200));
				continue;
			}
			const verdict = classify(row);
			summary[m] = summary[m] ?? {};
			summary[m][verdict] = (summary[m][verdict] ?? 0) + 1;
			console.log(
				"[" + m + " #" + i + "] " + verdict +
					" · continue=" + row.continue +
					" · gates=" + JSON.stringify(row.gates),
			);
			if (verdict.startsWith("other")) console.log("   raw: " + row.raw.slice(0, 400));
		}
	}
} finally {
	await rm(work, { recursive: true, force: true });
}
console.log("\nSUMMARY (" + runs + " runs per mode, pi " + piVersion + ")");
for (const [m, counts] of Object.entries(summary)) {
	console.log("  " + m.padEnd(24) + JSON.stringify(counts));
}
