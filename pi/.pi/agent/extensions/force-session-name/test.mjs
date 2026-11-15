/**
 * Test harness for force-session-name. Loads the extension via jiti (the same
 * loader pi uses) with a mock ExtensionAPI/ExtensionContext and drives the
 * session_before_switch / session_before_fork / session_start / input /
 * session_info_changed flows.
 *
 *   node test.mjs
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PI_INSTALL =
	process.env.PI_MANAGED_INSTALL_ROOT ?? `${process.env.HOME}/.pi/agent/install`;
const PIROOT =
	process.env.PI_PKG_ROOT ??
	`${PI_INSTALL}/releases/${readFileSync(`${PI_INSTALL}/current-version`, "utf8").trim()}/node_modules/@earendil-works/pi-coding-agent`;
const require = createRequire(`${PIROOT}/`);
const { createJiti } = require("jiti");
// moduleCache off: config is read at module scope, so each setup() must
// re-evaluate the module to pick up env changes made by a test.
const jiti = createJiti(import.meta.url, {
	alias: { "@earendil-works/pi-coding-agent": PIROOT },
	moduleCache: false,
});

const ENTRY = new URL("./index.ts", import.meta.url).pathname;

let pass = 0;
let fail = 0;
const check = (name, cond) => {
	console.log(`${cond ? "PASS" : "FAIL"}  ${name}`);
	cond ? pass++ : fail++;
};

// SessionManager.list() is called for real, so point it at throwaway dirs.
// Empty dir => nothing to resume; writeSession() makes one resumable.
const EMPTY_SESSION_DIR = mkdtempSync(join(tmpdir(), "fsn-empty-"));
const DEFAULT_CWD = mkdtempSync(join(tmpdir(), "fsn-cwd-"));

/**
 * Write a session jsonl that SessionManager.list() reports as resumable.
 * `cwd` must match the context cwd: list() filters by it for custom dirs.
 */
function writeSession(dir, cwd, id = "11111111-2222-3333-4444-555555555555") {
	const file = join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
	const lines = [
		{ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd },
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-01-01T00:00:01.000Z",
			message: {
				role: "user",
				content: [{ type: "text", text: "previous work" }],
				timestamp: 1,
			},
		},
	];
	writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
	return file;
}

/** Fresh extension instance + mocks. `answers` are consumed per ui.input(). */
async function setup({
	answers = [],
	entries = [],
	name,
	hasUI = true,
	choices = [],
	cwd = DEFAULT_CWD,
	sessionDir = EMPTY_SESSION_DIR,
	header = null,
} = {}) {
	const mod = await jiti.import(ENTRY, { default: true });
	const h = {};
	const state = {
		name,
		prompts: [],
		notices: [],
		status: undefined,
		selects: [],
		editorText: "",
		nameWrites: [],
	};
	const bus = new Map();
	const pi = {
		on: (event, fn) => {
			h[event] = fn;
		},
		events: {
			on: (channel, fn) => {
				bus.set(channel, [...(bus.get(channel) ?? []), fn]);
				return () => {};
			},
			emit: (channel, data) => {
				for (const fn of bus.get(channel) ?? []) fn(data);
			},
		},
		getSessionName: () => state.name,
		setSessionName: (n) => {
			// pi appends a session_info entry per call, with no dedupe.
			state.nameWrites.push(n);
			state.name = n;
		},
	};
	mod(pi);
	const ctx = {
		hasUI,
		cwd,
		sessionManager: {
			getEntries: () => entries,
			getHeader: () => header,
			getSessionDir: () => sessionDir,
			getSessionId: () => "current-session-id",
			getSessionFile: () => join(sessionDir, "current.jsonl"),
		},
		ui: {
			input: async (title, placeholder) => {
				state.prompts.push({ title, placeholder });
				return answers.shift();
			},
			select: async (title, options) => {
				state.selects.push({ title, options });
				return choices.shift();
			},
			setEditorText: (text) => {
				state.editorText = text;
			},
			notify: (msg, type) => state.notices.push({ msg, type }),
			setStatus: (_key, text) => {
				state.status = text;
			},
		},
	};
	const handOff = (name) => pi.events.emit("session-name:handoff", { name });
	return { h, ctx, state, handOff };
}

// 1. /new asks before the switch, and the name lands on the new session
{
	const { h, ctx, state } = await setup({ answers: ["Refactor auth"] });
	const res = await h.session_before_switch(
		{ type: "session_before_switch", reason: "new" },
		ctx,
	);
	check("new: prompts once", state.prompts.length === 1);
	check("new: switch not cancelled", res?.cancel !== true);
	check("new: name not set before the switch", state.name === undefined);

	await h.session_start({ type: "session_start", reason: "new" }, ctx);
	check("new: name applied on session_start", state.name === "Refactor auth");
	check("new: no second prompt", state.prompts.length === 1);
	check("new: no warning status", state.status === undefined);
}

// 2. fork prompts even though the name is inherited, and suggests a variant
{
	const { h, ctx, state } = await setup({
		name: "Parent task",
		answers: ["Try redis cache"],
	});
	const res = await h.session_before_fork(
		{ type: "session_before_fork", entryId: "e1", position: "before" },
		ctx,
	);
	check("fork: prompts despite inherited name", state.prompts.length === 1);
	check(
		"fork: suggests parent-derived name",
		state.prompts[0].placeholder === "Parent task (fork) — press Enter to accept",
	);
	check("fork: not cancelled", res?.cancel !== true);
	check("fork: parent keeps its name", state.name === "Parent task");

	await h.session_start({ type: "session_start", reason: "fork" }, ctx);
	check("fork: name replaced on the fork", state.name === "Try redis cache");
}

// 2-clone. /clone (position "at") is named as a clone, not a fork
{
	const { h, ctx, state } = await setup({ name: "Parent task", answers: [""] });
	await h.session_before_fork(
		{ type: "session_before_fork", entryId: "e1", position: "at" },
		ctx,
	);
	check("clone: titled as a clone", state.prompts[0]?.title === "Name this cloned session");
	check(
		"clone: suggests a clone variant",
		state.prompts[0]?.placeholder === "Parent task (clone) — press Enter to accept",
	);
	await h.session_start({ type: "session_start", reason: "fork" }, ctx);
	check("clone: empty submit takes it", state.name === "Parent task (clone)");

	const { h: h2, ctx: c2, state: s2 } = await setup({ name: "Parent task", answers: ["x1"] });
	await h2.session_before_fork(
		{ type: "session_before_fork", entryId: "e1", position: "before" },
		c2,
	);
	check("clone: /fork keeps its own title", s2.prompts[0]?.title === "Name this forked session");
}

// 1b. a name handed off by another extension (rm-session's reset) replaces the
//     prompt instead of asking about a name that is not in question
{
	const { h, ctx, state, handOff } = await setup({ answers: ["Should not be asked"] });
	handOff("Carried over");
	const res = await h.session_before_switch(
		{ type: "session_before_switch", reason: "new" },
		ctx,
	);
	check("handoff: no prompt", state.prompts.length === 0);
	check("handoff: switch not cancelled", res?.cancel !== true);

	await h.session_start({ type: "session_start", reason: "new" }, ctx);
	check("handoff: name applied to the new session", state.name === "Carried over");
	check("handoff: still no prompt", state.prompts.length === 0);

	await h.session_before_switch({ type: "session_before_switch", reason: "new" }, ctx);
	check("handoff: read once — the next /new prompts", state.prompts.length === 1);
}

// 1b-0. a withdrawn handoff (rm-session's cancelled reset) prompts normally
{
	const { h, ctx, state, handOff } = await setup({ answers: ["Typed"] });
	handOff("Carried over");
	handOff(undefined);
	await h.session_before_switch({ type: "session_before_switch", reason: "new" }, ctx);
	check("handoff: withdrawn name is not used", state.prompts.length === 1);
}

// 1b-bis. regression: rm-session's reset applies the handed-off name from
//     newSession({ setup }), which runs *before* session_start. Re-applying it
//     here would append a second, identical session_info entry.
{
	const { h, ctx, state, handOff } = await setup({ answers: ["Should not be asked"] });
	handOff("Carried over");
	await h.session_before_switch(
		{ type: "session_before_switch", reason: "new" },
		ctx,
	);
	// The new session already carries the name when session_start fires.
	state.name = "Carried over";
	await h.session_start({ type: "session_start", reason: "new" }, ctx);
	check(
		"handoff: name already applied is not written again",
		state.nameWrites.length === 0,
	);
	check("handoff: name still correct", state.name === "Carried over");
}

// 1b-ter. the same path still writes when nobody applied the name first
{
	const { h, ctx, state, handOff } = await setup({ answers: ["Should not be asked"] });
	handOff("Carried over");
	await h.session_before_switch(
		{ type: "session_before_switch", reason: "new" },
		ctx,
	);
	await h.session_start({ type: "session_start", reason: "new" }, ctx);
	check(
		"handoff: unapplied name is written exactly once",
		state.nameWrites.length === 1 && state.nameWrites[0] === "Carried over",
	);
}

// 1c. a stale handoff is dropped, not applied to some later unrelated switch
{
	const { h, ctx, state, handOff } = await setup({ answers: ["Typed name"] });
	handOff("Stale");
	await h.session_before_switch(
		{ type: "session_before_switch", reason: "resume" },
		ctx,
	);
	await h.session_before_switch({ type: "session_before_switch", reason: "new" }, ctx);
	await h.session_start({ type: "session_start", reason: "new" }, ctx);
	check("stale handoff: normal prompt still runs", state.prompts.length === 1);
	check("stale handoff: typed name wins", state.name === "Typed name");
}

// 2b. a pending name never leaks into an unrelated later switch
{
	const { h, ctx, state } = await setup({ answers: ["Abandoned", "Real name"] });
	await h.session_before_switch({ type: "session_before_switch", reason: "new" }, ctx);
	// the switch never completes; a resume happens instead
	await h.session_before_switch(
		{ type: "session_before_switch", reason: "resume" },
		ctx,
	);
	await h.session_start({ type: "session_start", reason: "resume" }, ctx);
	check("leak: abandoned name not applied to the resumed session", state.name === undefined);
	check("leak: resume is not prompted by default", state.prompts.length === 1);
}

// 3. too-short names are rejected and re-prompted
{
	const { h, ctx, state } = await setup({ answers: ["ab", "  ", "Fix CI"] });
	await h.session_before_switch({ type: "session_before_switch", reason: "new" }, ctx);
	await h.session_start({ type: "session_start", reason: "new" }, ctx);
	check("short: re-prompts until valid", state.prompts.length === 3);
	check("short: final name accepted", state.name === "Fix CI");
	check(
		"short: warned about minimum length",
		state.notices.some((n) => n.type === "warning"),
	);
}

// 3b. escaping cancels the switch/fork instead of stranding an unnamed session
{
	const { h, ctx, state } = await setup({ answers: [undefined] });
	const res = await h.session_before_switch(
		{ type: "session_before_switch", reason: "new" },
		ctx,
	);
	check("cancel: /new escape cancels the switch", res?.cancel === true);
	check("cancel: no block armed (we never left)", state.status === undefined);

	const { h: h2, ctx: c2 } = await setup({ answers: [undefined], name: "Parent" });
	const res2 = await h2.session_before_fork(
		{ type: "session_before_fork", entryId: "e1", position: "before" },
		c2,
	);
	check("cancel: fork escape cancels the fork", res2?.cancel === true);

	// BLOCK=off means never obstruct: proceed unnamed instead of cancelling
	process.env.PI_FORCE_SESSION_NAME_BLOCK = "off";
	const { h: h3, ctx: c3, state: s3 } = await setup({ answers: [undefined] });
	const res3 = await h3.session_before_switch(
		{ type: "session_before_switch", reason: "new" },
		c3,
	);
	check("cancel: BLOCK=off lets the switch through", res3?.cancel !== true);
	check(
		"cancel: BLOCK=off still warns",
		s3.notices.some((n) => n.type === "warning"),
	);
	await h3.session_start({ type: "session_start", reason: "new" }, c3);
	check("cancel: BLOCK=off does not re-ask in the new session", s3.prompts.length === 1);
	delete process.env.PI_FORCE_SESSION_NAME_BLOCK;
}

// 4. escaping the startup prompt defers, then input is blocked until named
//    (startup has no `before` event to cancel, so the gate still applies)
{
	const { h, ctx, state } = await setup({ answers: [undefined] });
	await h.session_start({ type: "session_start", reason: "startup" }, ctx);
	check("escape: marked unnamed in status", /unnamed/.test(state.status ?? ""));

	// slash commands still pass through
	const slash = await h.input(
		{ type: "input", text: "/name Something", source: "interactive" },
		ctx,
	);
	check("escape: slash commands not blocked", slash === undefined);

	// a normal message re-prompts; escaping again blocks it
	const before = state.prompts.length;
	const blocked = await h.input(
		{ type: "input", text: "do the thing", source: "interactive" },
		ctx,
	);
	check("escape: re-prompts on message", state.prompts.length > before);
	check("escape: message blocked", blocked?.action === "handled");

	// answering the gate prompt lets the next message through
	const { h: h2, ctx: ctx2, state: s2 } = await setup({
		answers: [undefined, "Named later"],
	});
	await h2.session_start({ type: "session_start", reason: "startup" }, ctx2);
	const allowed = await h2.input(
		{ type: "input", text: "go", source: "interactive" },
		ctx2,
	);
	check("gate: naming unblocks message", allowed === undefined);
	check("gate: name persisted", s2.name === "Named later");
	check("gate: status cleared", s2.status === undefined);
}

// 4b. escaping, then switching session, drops the block (it belonged to the
//     session we left) — `/resume` must not inherit it.
{
	const { h, ctx, state } = await setup({ answers: [undefined] });
	await h.session_start({ type: "session_start", reason: "startup" }, ctx);
	check("switch: blocked before resuming", /unnamed/.test(state.status ?? ""));

	state.name = "Yesterday's work";
	await h.session_start({ type: "session_start", reason: "resume" }, ctx);
	check("switch: status cleared on resume", state.status === undefined);

	const res = await h.input(
		{ type: "input", text: "carry on", source: "interactive" },
		ctx,
	);
	check("switch: resumed session not blocked", res === undefined);

	// but a reload re-enters the same unnamed session, so the block stays
	const { h: h2, ctx: c2, state: s2 } = await setup({ answers: [undefined, undefined] });
	await h2.session_start({ type: "session_start", reason: "startup" }, c2);
	await h2.session_start(
		{ type: "session_start", reason: "reload" },
		c2,
	);
	check("switch: reload keeps the block", /unnamed/.test(s2.status ?? ""));
}

// 5. /name via session_info_changed clears the block
{
	const { h, ctx, state } = await setup({ answers: [undefined] });
	await h.session_start({ type: "session_start", reason: "startup" }, ctx);
	h.session_info_changed({ type: "session_info_changed", name: "Manual name" }, ctx);
	check("session_info_changed: status cleared", state.status === undefined);
	const res = await h.input(
		{ type: "input", text: "go", source: "interactive" },
		ctx,
	);
	check("session_info_changed: input unblocked", res === undefined);
}

// 6. skipped where it cannot work / is not wanted
{
	const { h, ctx, state } = await setup({ answers: ["x"], hasUI: false });
	const res = await h.session_before_switch(
		{ type: "session_before_switch", reason: "new" },
		ctx,
	);
	await h.session_start({ type: "session_start", reason: "new" }, ctx);
	check("no UI: never prompts", state.prompts.length === 0);
	check("no UI: never cancels", res?.cancel !== true);

	const { h: h2, ctx: c2, state: s2 } = await setup({ answers: ["x"] });
	await h2.session_start({ type: "session_start", reason: "resume" }, c2);
	check("resume: not in default reasons", s2.prompts.length === 0);

	// REASONS opt-out must skip the pre-switch prompt too
	process.env.PI_FORCE_SESSION_NAME_REASONS = "startup";
	const { h: h3, ctx: c3, state: s3 } = await setup({ answers: ["x"] });
	const res3 = await h3.session_before_switch(
		{ type: "session_before_switch", reason: "new" },
		c3,
	);
	const res4 = await h3.session_before_fork(
		{ type: "session_before_fork", entryId: "e1", position: "before" },
		c3,
	);
	check(
		"REASONS opt-out: no pre-switch prompt or cancel",
		s3.prompts.length === 0 && res3?.cancel !== true && res4?.cancel !== true,
	);
	delete process.env.PI_FORCE_SESSION_NAME_REASONS;

	const { h: h5, ctx: c5, state: s5 } = await setup({ answers: ["x"], name: "Kept" });
	await h5.session_start({ type: "session_start", reason: "startup" }, c5);
	check("already named: no prompt", s5.prompts.length === 0 && s5.name === "Kept");
}

// 7. startup (default reason): only for an empty session
{
	const { h, ctx, state } = await setup({ answers: ["Fresh start"], entries: [] });
	await h.session_start({ type: "session_start", reason: "startup" }, ctx);
	check("startup: prompts on empty session", state.name === "Fresh start");

	// pi writes model_change / thinking_level_change before extensions bind,
	// so a fresh session is never entry-free — it is still "empty".
	const { h: hb, ctx: cb, state: sb } = await setup({
		answers: ["Fresh again"],
		entries: [{ type: "model_change" }, { type: "thinking_level_change" }],
	});
	await hb.session_start({ type: "session_start", reason: "startup" }, cb);
	check("startup: bookkeeping entries still count as empty", sb.name === "Fresh again");

	const { h: h2, ctx: c2, state: s2 } = await setup({
		answers: ["nope"],
		entries: [{ type: "model_change" }, { type: "message" }],
	});
	await h2.session_start({ type: "session_start", reason: "startup" }, c2);
	check("startup: skips continued session", s2.prompts.length === 0);

	process.env.PI_FORCE_SESSION_NAME_REASONS = "new,fork";
	const { h: h3, ctx: c3, state: s3 } = await setup({ answers: ["x"], entries: [] });
	await h3.session_start({ type: "session_start", reason: "startup" }, c3);
	check("startup: opt-out via REASONS", s3.prompts.length === 0);
	delete process.env.PI_FORCE_SESSION_NAME_REASONS;
}

// 7b. startup picker: new vs resume — only when there is something to resume
{
	// nothing on disk: a one-option menu is noise, so go straight to naming
	const { h: h0, ctx: c0, state: s0 } = await setup({
		answers: ["Nothing to resume"],
	});
	await h0.session_start({ type: "session_start", reason: "startup" }, c0);
	check("picker: skipped when no resumable session exists", s0.selects.length === 0);
	check("picker: still names the session", s0.name === "Nothing to resume");

	const RESUMABLE = mkdtempSync(join(tmpdir(), "fsn-sessions-"));
	const RESUMABLE_CWD = mkdtempSync(join(tmpdir(), "fsn-cwd-"));
	writeSession(RESUMABLE, RESUMABLE_CWD);
	const withHistory = (opts) =>
		setup({ ...opts, cwd: RESUMABLE_CWD, sessionDir: RESUMABLE });

	const { h, ctx, state } = await withHistory({
		choices: ["New session"],
		answers: ["Named after picking"],
	});
	await h.session_start({ type: "session_start", reason: "startup" }, ctx);
	check("picker: offers both options", state.selects[0]?.options.length === 2);
	check("picker: new leads to the name prompt", state.name === "Named after picking");

	// resume hands off to the built-in /resume; extensions cannot switch
	// sessions from an event handler.
	const { h: h2, ctx: c2, state: s2 } = await withHistory({
		choices: ["Resume a previous session"],
		answers: [undefined], // escapes the later gate prompt
	});
	await h2.session_start({ type: "session_start", reason: "startup" }, c2);
	check("picker: resume prefills /resume", s2.editorText === "/resume");
	check("picker: resume skips the name prompt", s2.prompts.length === 0);
	check("picker: resume passes the slash command", 
		(await h2.input({ type: "input", text: "/resume", source: "interactive" }, c2)) ===
			undefined);

	// abandoning the resume and typing instead still demands a name
	const blocked = await h2.input(
		{ type: "input", text: "actually, do this", source: "interactive" },
		c2,
	);
	check(
		"picker: abandoned resume re-prompts and blocks",
		s2.prompts.length === 1 && blocked?.action === "handled",
	);

	// escaping the picker is not an opt-out
	const { h: h3, ctx: c3, state: s3 } = await withHistory({
		choices: [undefined],
		answers: ["Escaped picker"],
	});
	await h3.session_start({ type: "session_start", reason: "startup" }, c3);
	check("picker: escape falls through to naming", s3.name === "Escaped picker");

	// /new already states the intent, so no picker there
	const { h: h4, ctx: c4, state: s4 } = await withHistory({
		answers: ["Straight to name"],
	});
	await h4.session_before_switch({ type: "session_before_switch", reason: "new" }, c4);
	await h4.session_start({ type: "session_start", reason: "new" }, c4);
	check(
		"picker: /new skips the picker",
		s4.selects.length === 0 && s4.name === "Straight to name",
	);

	process.env.PI_FORCE_SESSION_NAME_PICKER = "off";
	const { h: h5, ctx: c5, state: s5 } = await withHistory({ answers: ["No picker"] });
	await h5.session_start({ type: "session_start", reason: "startup" }, c5);
	check(
		"picker: opt-out asks for a name directly",
		s5.selects.length === 0 && s5.name === "No picker",
	);
	delete process.env.PI_FORCE_SESSION_NAME_PICKER;
}

// 7c. copy-forks (`pi --fork`, or pi's "Fork" for a session whose folder is
//     gone) arrive as startup/resume, but are named like a fork
{
	const FORKED_AT = "2026-02-01T00:00:00.000Z";
	const forkHeader = {
		type: "session",
		id: "fork-id",
		timestamp: FORKED_AT,
		cwd: DEFAULT_CWD,
		parentSession: "/sessions/parent.jsonl",
	};
	const copied = [
		{ type: "message", timestamp: "2026-01-01T00:00:01.000Z" },
		{ type: "session_info", timestamp: "2026-01-01T00:00:02.000Z", name: "Parent task" },
		// pi's own bookkeeping after the fork does not make it "used"
		{ type: "model_change", timestamp: "2026-02-01T00:00:05.000Z" },
	];

	for (const reason of ["startup", "resume"]) {
		const { h, ctx, state } = await setup({
			name: "Parent task",
			entries: copied,
			header: forkHeader,
			answers: [""],
		});
		await h.session_start({ type: "session_start", reason }, ctx);
		check(`copy-fork (${reason}): prompts despite inherited name`, state.prompts.length === 1);
		check(
			`copy-fork (${reason}): offers the fork default`,
			state.prompts[0]?.placeholder === "Parent task (fork) — press Enter to accept",
		);
		check(`copy-fork (${reason}): no new/resume picker`, state.selects.length === 0);
		check(`copy-fork (${reason}): renamed`, state.name === "Parent task (fork)");
	}

	// escaping arms the input gate: there was no pre-event to cancel
	const { h: h1, ctx: c1, state: s1 } = await setup({
		name: "Parent task",
		entries: copied,
		header: forkHeader,
		answers: [undefined],
	});
	await h1.session_start({ type: "session_start", reason: "resume" }, c1);
	check("copy-fork: escape arms the gate", /unnamed/.test(s1.status ?? ""));

	// once something was added after the fork, it is ordinary history
	const { h: h2, ctx: c2, state: s2 } = await setup({
		name: "Renamed fork",
		entries: [
			...copied,
			{ type: "session_info", timestamp: "2026-02-01T00:00:10.000Z", name: "Renamed fork" },
		],
		header: forkHeader,
		answers: ["x"],
	});
	await h2.session_start({ type: "session_start", reason: "startup" }, c2);
	check("copy-fork: named after the fork is not re-asked", s2.prompts.length === 0);

	const { h: h3, ctx: c3, state: s3 } = await setup({
		name: "Parent task",
		entries: [...copied, { type: "message", timestamp: "2026-02-02T00:00:00.000Z" }],
		header: forkHeader,
		answers: ["x"],
	});
	await h3.session_start({ type: "session_start", reason: "resume" }, c3);
	check("copy-fork: worked-in fork is not re-asked", s3.prompts.length === 0);

	// a session with a parent but nothing copied (e.g. a /new with parentSession)
	const { h: h4, ctx: c4, state: s4 } = await setup({
		name: "Kept",
		entries: [{ type: "model_change", timestamp: "2026-02-01T00:00:05.000Z" }],
		header: forkHeader,
		answers: ["x"],
	});
	await h4.session_start({ type: "session_start", reason: "resume" }, c4);
	check("copy-fork: nothing copied is not a fork", s4.prompts.length === 0);

	// no parent: a plain continued session, as before
	const { h: h5, ctx: c5, state: s5 } = await setup({
		name: "Parent task",
		entries: copied,
		header: { ...forkHeader, parentSession: undefined },
		answers: ["x"],
	});
	await h5.session_start({ type: "session_start", reason: "startup" }, c5);
	check("copy-fork: no parentSession is not a fork", s5.prompts.length === 0);

	// opting out of fork naming opts out of copy-forks too
	process.env.PI_FORCE_SESSION_NAME_REASONS = "startup,new";
	const { h: h6, ctx: c6, state: s6 } = await setup({
		name: "Parent task",
		entries: copied,
		header: forkHeader,
		answers: ["x"],
	});
	await h6.session_start({ type: "session_start", reason: "startup" }, c6);
	check("copy-fork: REASONS without fork skips it", s6.prompts.length === 0);
	delete process.env.PI_FORCE_SESSION_NAME_REASONS;
}

// 9. git branch as the default name inside a configured work directory
{
	// A repo that looks like a company checkout: <root>/repo/.git/HEAD
	const workRoot = mkdtempSync(join(tmpdir(), "fsn-work-"));
	const repo = join(workRoot, "repo");
	const nested = join(repo, "app", "src");
	mkdirSync(join(repo, ".git"), { recursive: true });
	mkdirSync(nested, { recursive: true });
	const setHead = (contents) =>
		writeFileSync(join(repo, ".git", "HEAD"), contents);
	setHead("ref: refs/heads/feature/ABC-123-payment-arrangement\n");
	const BRANCH_NAME = "feature/ABC-123-payment-arrangement";

	const personalRoot = mkdtempSync(join(tmpdir(), "fsn-personal-"));
	mkdirSync(join(personalRoot, ".git"), { recursive: true });
	writeFileSync(join(personalRoot, ".git", "HEAD"), "ref: refs/heads/main\n");

	process.env.PI_FORCE_SESSION_NAME_BRANCH_DIRS = workRoot;

	// empty submit = accept the offered branch
	const { h, ctx, state } = await setup({ answers: [""], cwd: repo });
	await h.session_before_switch({ type: "session_before_switch", reason: "new" }, ctx);
	await h.session_start({ type: "session_start", reason: "new" }, ctx);
	check(
		"branch: offered as the placeholder default",
		state.prompts[0].placeholder === `${BRANCH_NAME} — press Enter to accept`,
	);
	check("branch: empty submit accepts it", state.name === BRANCH_NAME);

	// typing still wins
	const { h: h2, ctx: c2, state: s2 } = await setup({
		answers: ["Something else"],
		cwd: repo,
	});
	await h2.session_before_switch({ type: "session_before_switch", reason: "new" }, c2);
	await h2.session_start({ type: "session_start", reason: "new" }, c2);
	check("branch: a typed name overrides it", s2.name === "Something else");

	// a subdirectory of the repo resolves the same branch
	const { h: h3, ctx: c3, state: s3 } = await setup({ answers: [""], cwd: nested });
	await h3.session_before_switch({ type: "session_before_switch", reason: "new" }, c3);
	await h3.session_start({ type: "session_start", reason: "new" }, c3);
	check("branch: found from a nested cwd", s3.name === BRANCH_NAME);

	// startup (bare `pi`) gets the same default
	const { h: h4, ctx: c4, state: s4 } = await setup({ answers: [""], cwd: repo });
	await h4.session_start({ type: "session_start", reason: "startup" }, c4);
	check("branch: startup uses it too", s4.name === BRANCH_NAME);

	// detached HEAD is a bare sha — not a session name
	setHead("9f4c1b2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b\n");
	const { h: h5, ctx: c5, state: s5 } = await setup({ answers: ["", "", ""], cwd: repo });
	await h5.session_before_switch({ type: "session_before_switch", reason: "new" }, c5);
	check(
		"branch: detached HEAD offers nothing",
		s5.prompts[0].placeholder === "e.g. Refactor auth module" && s5.name === undefined,
	);
	setHead(`ref: refs/heads/${BRANCH_NAME}\n`);

	// outside the configured roots the branch is ignored, even in a git repo
	const { h: h6, ctx: c6, state: s6 } = await setup({ answers: ["", "Typed"], cwd: personalRoot });
	await h6.session_before_switch({ type: "session_before_switch", reason: "new" }, c6);
	await h6.session_start({ type: "session_start", reason: "new" }, c6);
	check(
		"branch: personal project gets no default",
		s6.prompts[0].placeholder === "e.g. Refactor auth module" && s6.name === "Typed",
	);

	// a work dir that is not a repo at all
	const plainDir = join(workRoot, "not-a-repo");
	mkdirSync(plainDir, { recursive: true });
	const { h: h7, ctx: c7, state: s7 } = await setup({ answers: ["", "Typed"], cwd: plainDir });
	await h7.session_before_switch({ type: "session_before_switch", reason: "new" }, c7);
	check(
		"branch: no repo, no default",
		s7.prompts[0].placeholder === "e.g. Refactor auth module",
	);

	// linked worktree: .git is a file pointing at the real gitdir
	const wtGitDir = join(repo, ".git", "worktrees", "hotfix");
	mkdirSync(wtGitDir, { recursive: true });
	writeFileSync(join(wtGitDir, "HEAD"), "ref: refs/heads/hotfix/CK-9\n");
	const worktree = join(workRoot, "hotfix");
	mkdirSync(worktree, { recursive: true });
	writeFileSync(join(worktree, ".git"), `gitdir: ${wtGitDir}\n`);
	const { h: h8, ctx: c8, state: s8 } = await setup({ answers: [""], cwd: worktree });
	await h8.session_before_switch({ type: "session_before_switch", reason: "new" }, c8);
	await h8.session_start({ type: "session_start", reason: "new" }, c8);
	check("branch: worktree HEAD is used", s8.name === "hotfix/CK-9");

	// fork keeps the parent-derived default: the branch would collide with the
	// session it was forked from
	const { h: h9, ctx: c9, state: s9 } = await setup({
		answers: [""],
		cwd: repo,
		name: "Parent task",
	});
	await h9.session_before_fork(
		{ type: "session_before_fork", entryId: "e1", position: "before" },
		c9,
	);
	await h9.session_start({ type: "session_start", reason: "fork" }, c9);
	check("branch: fork still defaults to the parent name", s9.name === "Parent task (fork)");

	// opt-out
	process.env.PI_FORCE_SESSION_NAME_BRANCH = "off";
	const { h: h10, ctx: c10, state: s10 } = await setup({ answers: ["", "Typed"], cwd: repo });
	await h10.session_before_switch({ type: "session_before_switch", reason: "new" }, c10);
	check(
		"branch: BRANCH=off disables the default",
		s10.prompts[0].placeholder === "e.g. Refactor auth module",
	);
	delete process.env.PI_FORCE_SESSION_NAME_BRANCH;
	delete process.env.PI_FORCE_SESSION_NAME_BRANCH_DIRS;

	// a work root is matched on path boundaries: /proj must not swallow /project
	process.env.PI_FORCE_SESSION_NAME_BRANCH_DIRS = join(workRoot, "rep");
	const { h: h11, ctx: c11, state: s11 } = await setup({ answers: ["", "Typed"], cwd: repo });
	await h11.session_before_switch({ type: "session_before_switch", reason: "new" }, c11);
	check(
		"branch: prefix match respects path boundaries",
		s11.prompts[0].placeholder === "e.g. Refactor auth module",
	);
	delete process.env.PI_FORCE_SESSION_NAME_BRANCH_DIRS;
}

// 8. kill switch
{
	process.env.PI_FORCE_SESSION_NAME = "off";
	const { h, ctx } = await setup({ answers: ["x"] });
	check("disabled: registers no handlers", Object.keys(h).length === 0);
	delete process.env.PI_FORCE_SESSION_NAME;
	void ctx;
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
