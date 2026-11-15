/**
 * force-session-name — require a display name for every new/forked session.
 *
 * Why: unnamed sessions all look alike in `/resume` and `pi -r` (they fall back
 * to the first user message, which is usually "fix this" or a pasted stack
 * trace). Forks are worse: they inherit the parent's name, so a tree of
 * experiments ends up with N identical rows.
 *
 * How:
 *  - `/new` and `/fork` prompt from `session_before_switch` /
 *    `session_before_fork`, i.e. *before* the current session is torn down, so
 *    escaping returns `{ cancel: true }` and leaves you where you were instead
 *    of stranding you in an unnamed session.
 *  - The accepted name lives at module scope until `session_start` fires: the
 *    replacement session runtime does not exist yet while the `before` handler
 *    runs. pi caches the extension factory, so module scope survives a switch
 *    while per-session state (`pending`) does not.
 *  - A bare `pi` launch has no `before` event to hook, so `session_start` still
 *    prompts there, and first asks new-vs-resume — but only when there is
 *    actually something to resume. Resuming hands off to the built-in
 *    `/resume`: event handlers only get an `ExtensionContext`, and
 *    `switchSession()` lives on `ExtensionCommandContext`, so the editor is
 *    prefilled instead.
 *  - Escaping *that* prompt does not silently win: the session is marked
 *    pending, a footer warning is shown, and the next interactive message
 *    re-prompts and is blocked until a name exists. Slash commands stay usable
 *    so `/name`, `/resume`, `/quit` etc. still work.
 *  - Forks always prompt even though `getSessionName()` is non-empty, because
 *    that name came from the parent branch.
 *  - Copy-forks (`pi --fork`, or the "Fork" pi offers when a session's folder
 *    is gone) reach `session_start` as `startup` / `resume`, never `fork`. They
 *    are recognised from the file instead — see `isCopyFork()` — and named like
 *    a fork, through the in-session gate since there was no pre-event to cancel.
 *  - Inside a configured work directory the dialog offers the current git
 *    branch as the default: submitting an empty input accepts it. `ctx.ui.input`
 *    only takes a *placeholder* (pi never forwards `initialValue` to the input
 *    component), so "prefilled" has to mean "Enter accepts it".
 *
 * Config (env):
 *   PI_FORCE_SESSION_NAME=off        disable entirely
 *   PI_FORCE_SESSION_NAME_REASONS    default "startup,new,fork" (also: reload, resume)
 *   PI_FORCE_SESSION_NAME_MIN_LEN    default 3
 *   PI_FORCE_SESSION_NAME_MAX_PROMPTS default 3 re-asks per trigger
 *   PI_FORCE_SESSION_NAME_BLOCK=off  warn only: never cancel a switch or block input
 *   PI_FORCE_SESSION_NAME_PICKER=off skip new/resume choice, ask for a name
 *   PI_FORCE_SESSION_NAME_BRANCH=off do not default to the git branch
 *   PI_FORCE_SESSION_NAME_BRANCH_DIRS comma list of roots where it applies
 */

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	SessionManager,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";

type Reason = SessionStartEvent["reason"];
type ForkKind = "fork" | "clone";

const STATUS_KEY = "force-session-name";
const DEFAULT_REASONS: Reason[] = ["startup", "new", "fork"];
const ALL_REASONS: Reason[] = ["startup", "reload", "new", "resume", "fork"];
// Everything except `reload`, which re-enters the *same* session in place.
const SWITCH_REASONS = new Set<Reason>(["startup", "new", "resume", "fork"]);

const OFF = new Set(["0", "off", "false", "no"]);
const isOff = (v: string | undefined): boolean =>
	v !== undefined && OFF.has(v.trim().toLowerCase());
const num = (v: string | undefined, d: number): number =>
	v !== undefined && v.trim() !== "" && !Number.isNaN(Number(v)) ? Number(v) : d;
const csv = (v: string | undefined): string[] =>
	(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

const ENABLED = !isOff(process.env.PI_FORCE_SESSION_NAME);
const PICKER = !isOff(process.env.PI_FORCE_SESSION_NAME_PICKER);
const BLOCK_INPUT = !isOff(process.env.PI_FORCE_SESSION_NAME_BLOCK);
const MIN_LEN = Math.max(1, num(process.env.PI_FORCE_SESSION_NAME_MIN_LEN, 3));
const MAX_PROMPTS = Math.max(1, num(process.env.PI_FORCE_SESSION_NAME_MAX_PROMPTS, 3));
const BRANCH = !isOff(process.env.PI_FORCE_SESSION_NAME_BRANCH);

// Work projects are named after the branch far more often than not; personal
// ones are not, so the default is a path allowlist rather than "any git repo".
const DEFAULT_BRANCH_DIRS = ["/proj", "/project/playbooks", "/project/vm"];
const expandHome = (p: string): string =>
	p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
const configuredBranchDirs = csv(process.env.PI_FORCE_SESSION_NAME_BRANCH_DIRS);
const BRANCH_DIRS = (
	configuredBranchDirs.length > 0 ? configuredBranchDirs : DEFAULT_BRANCH_DIRS
).map((dir) => resolve(expandHome(dir)));

const configuredReasons = csv(process.env.PI_FORCE_SESSION_NAME_REASONS).filter(
	(r): r is Reason => (ALL_REASONS as string[]).includes(r),
);
const REASONS = new Set<Reason>(
	configuredReasons.length > 0 ? configuredReasons : DEFAULT_REASONS,
);

const LABEL: Record<Reason, string> = {
	startup: "new",
	reload: "reloaded",
	new: "new",
	resume: "resumed",
	fork: "forked",
};

// A brand-new session is not entry-free: pi records `model_change` /
// `thinking_level_change` before extensions bind (settings pin defaultModel and
// defaultThinkingLevel). Only conversation entries mean "work already here".
const CONVERSATION_ENTRIES = new Set([
	"message",
	"custom_message",
	"compaction",
	"branch_summary",
]);

/**
 * A session `SessionManager.forkFrom()` has just copied. The header names a
 * parent, and every conversation entry — a rename included — predates the
 * header, because all of them were copied over. Once anything is added after
 * the fork, it is an ordinary session with history again.
 */
const isCopyFork = (ctx: ExtensionContext): boolean => {
	const header = ctx.sessionManager.getHeader();
	if (!header?.parentSession) return false;
	const forkedAt = Date.parse(header.timestamp);
	if (Number.isNaN(forkedAt)) return false;
	let copied = false;
	for (const entry of ctx.sessionManager.getEntries()) {
		const conversation = CONVERSATION_ENTRIES.has(entry.type);
		if (!conversation && entry.type !== "session_info") continue;
		if (!(Date.parse(entry.timestamp) < forkedAt)) return false;
		if (conversation) copied = true;
	}
	return copied;
};

const CHOICE_NEW = "New session";
const CHOICE_RESUME = "Resume a previous session";
const RESUME_COMMAND = "/resume";

const normalize = (raw: string): string =>
	raw.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();

/** `cwd` is inside one of the configured work roots (exact dir or below it). */
const isWorkDir = (cwd: string): boolean => {
	const path = resolve(cwd);
	return BRANCH_DIRS.some((dir) => path === dir || path.startsWith(`${dir}/`));
};

/**
 * The `.git` of the repo containing `cwd`, or undefined. A linked worktree has
 * a `.git` *file* pointing at the real gitdir, whose HEAD is the worktree's.
 */
const findGitDir = (cwd: string): string | undefined => {
	let dir = resolve(cwd);
	for (;;) {
		const dotGit = join(dir, ".git");
		try {
			const stat = statSync(dotGit);
			if (stat.isDirectory()) return dotGit;
			const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
			if (pointer) return resolve(dir, pointer[1].trim());
		} catch {
			// no .git here — keep walking up
		}
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
};

/**
 * Current branch, read straight from `.git/HEAD` — no `git` process, and no
 * dependency on one being installed. Detached HEAD holds a bare sha, which is
 * not a useful session name, so it yields undefined.
 */
const gitBranch = (cwd: string): string | undefined => {
	try {
		const gitDir = findGitDir(cwd);
		if (!gitDir) return undefined;
		const head = readFileSync(join(gitDir, "HEAD"), "utf8");
		const ref = /^ref:\s*refs\/heads\/(.+)$/m.exec(head);
		return ref ? normalize(ref[1]) : undefined;
	} catch {
		return undefined;
	}
};

/** Branch name to offer as the default, when this cwd is a work project. */
const branchSuggestion = (cwd: string): string | undefined => {
	if (!BRANCH || !isWorkDir(cwd)) return undefined;
	const branch = gitBranch(cwd);
	return branch && branch.length >= MIN_LEN ? branch : undefined;
};

// The replacement session runtime (and with it a fresh extension instance) is
// only created after `session_before_*` returns, so the accepted name has to
// outlive this instance. pi caches the extension factory per cwd, so module
// scope is shared across sessions in one process.
let pendingNewName: string | undefined;
let pendingForkName: string | undefined;
// Whether a `before` handler already prompted for the session that is about to
// start. Without this, declining under BLOCK=off (which lets the switch happen
// anyway) would be asked a second time by `session_start`.
let askedBeforeSwitch = false;

const clearPendingNames = (): void => {
	pendingNewName = undefined;
	pendingForkName = undefined;
	askedBeforeSwitch = false;
};

/**
 * `pi.events` channel for a name another extension already decided on for the
 * session about to start (rm-session's reset carries the current name into the
 * replacement session), as `{ name: string | undefined }`. Prompting for it
 * would be asking about something that is not in question, so the handoff is
 * consumed in place of the dialog. Read-once: a switch that nobody set it for
 * must still prompt normally.
 */
const NAME_HANDOFF = "session-name:handoff";

export default function forceSessionName(pi: ExtensionAPI): void {
	if (!ENABLED) return;

	let pending = false;
	let prompting = false;

	// Lives in this instance: the sender emits it right before switching, and
	// `session_before_switch` consumes it while this runtime is still current.
	let handoff: string | undefined;
	pi.events.on(NAME_HANDOFF, (data) => {
		const name = (data as { name?: unknown } | undefined)?.name;
		handoff =
			typeof name === "string" && normalize(name).length > 0 ? normalize(name) : undefined;
	});
	const takeNameHandoff = (): string | undefined => {
		const name = handoff;
		handoff = undefined;
		return name;
	};

	/**
	 * `pi.setSessionName()` appends a `session_info` entry unconditionally:
	 * there is no dedupe against the current name. Another extension can have
	 * applied the same name already: rm-session's reset writes it from the
	 * `newSession({ setup })` callback, which runs when the session is created,
	 * i.e. *before* the `session_start` handler below gets to apply the handoff.
	 * Writing again there would leave two identical `session_info` entries.
	 */
	const applyName = (name: string): boolean => {
		if (pi.getSessionName() === name) return false;
		pi.setSessionName(name);
		return true;
	};

	const setPending = (ctx: ExtensionContext, value: boolean): void => {
		pending = value;
		ctx.ui.setStatus(
			STATUS_KEY,
			value ? "⚠ unnamed session — use /name <name>" : undefined,
		);
	};

	/**
	 * What to name the session if the user just presses Enter: the branch in a
	 * work project, or the parent's name for a fork. Forks keep the inherited
	 * name because a fork of a branch's session is still about that branch —
	 * the branch alone would collide with the session it was forked from.
	 * pi reports `/clone` as a fork too; `kind` keeps the two apart.
	 */
	const defaultName = (
		ctx: ExtensionContext,
		reason: Reason,
		kind: ForkKind = "fork",
	): string | undefined => {
		const inherited = pi.getSessionName();
		if (reason === "fork" && inherited) return `${inherited} (${kind})`;
		return branchSuggestion(ctx.cwd);
	};

	async function askForName(
		ctx: ExtensionContext,
		reason: Reason,
		suggestion: string | undefined,
		kind: ForkKind = "fork",
	): Promise<string | undefined> {
		const what = reason === "fork" && kind === "clone" ? "cloned" : LABEL[reason];
		for (let attempt = 0; attempt < MAX_PROMPTS; attempt++) {
			const title =
				attempt === 0
					? `Name this ${what} session`
					: `Name required (min ${MIN_LEN} characters)`;
			const answer = await ctx.ui.input(
				title,
				suggestion
					? `${suggestion} — press Enter to accept`
					: "e.g. Refactor auth module",
			);
			if (answer === undefined) return undefined; // escaped
			const name = normalize(answer);
			// pi has no way to prefill the input, so an empty submit is how the
			// offered default gets accepted.
			if (name === "" && suggestion) return suggestion;
			if (name.length >= MIN_LEN) return name;
			ctx.ui.notify(
				`Session name must be at least ${MIN_LEN} characters.`,
				"warning",
			);
		}
		return undefined;
	}

	/**
	 * Offering "Resume" with nothing to resume dumps the user in an empty
	 * picker, so check first. On error, assume there is: hiding a real session
	 * is worse than an empty list.
	 */
	async function hasResumableSession(ctx: ExtensionContext): Promise<boolean> {
		try {
			const currentFile = ctx.sessionManager.getSessionFile();
			const currentId = ctx.sessionManager.getSessionId();
			const sessions = await SessionManager.list(
				ctx.cwd,
				ctx.sessionManager.getSessionDir(),
			);
			return sessions.some(
				(session) =>
					session.path !== currentFile &&
					session.id !== currentId &&
					session.messageCount > 0,
			);
		} catch {
			return true;
		}
	}

	/**
	 * Bare `pi` has not committed to a session yet, so offer the choice.
	 * Escaping is not an opt-out — it falls through to the name gate.
	 */
	async function chooseStartupAction(
		ctx: ExtensionContext,
	): Promise<"new" | "resume"> {
		if (!(await hasResumableSession(ctx))) return "new";
		const choice = await ctx.ui.select("Start a session", [
			CHOICE_NEW,
			CHOICE_RESUME,
		]);
		return choice === CHOICE_RESUME ? "resume" : "new";
	}

	/**
	 * Ask before the session actually changes. Returns the name to apply once
	 * the new session starts, or `undefined` to abort the switch/fork.
	 */
	async function askBeforeSwitch(
		ctx: ExtensionContext,
		reason: Reason,
		kind: ForkKind = "fork",
	): Promise<string | undefined> {
		const suggestion = defaultName(ctx, reason, kind);
		prompting = true;
		try {
			return await askForName(ctx, reason, suggestion, kind);
		} finally {
			prompting = false;
		}
	}

	async function ensureNamed(ctx: ExtensionContext, reason: Reason): Promise<void> {
		if (prompting) return;
		prompting = true;
		try {
			const name = await askForName(ctx, reason, defaultName(ctx, reason));
			if (name) {
				applyName(name);
				setPending(ctx, false);
				ctx.ui.notify(`Session named: ${name}`, "info");
				return;
			}
			setPending(ctx, true);
			ctx.ui.notify(
				BLOCK_INPUT
					? "Session name required — you cannot send messages until it is set."
					: "Session left unnamed. Set one with /name <name>.",
				BLOCK_INPUT ? "error" : "warning",
			);
		} finally {
			prompting = false;
		}
	}

	// `/new`: ask while the current session is still alive, so escaping can
	// cancel the switch instead of leaving an unnamed session behind.
	pi.on("session_before_switch", async (event, ctx) => {
		// Any switch attempt starts clean; a name from an abandoned attempt must
		// not leak into this one.
		clearPendingNames();

		// Someone already supplied the name for this switch — take it and skip
		// the prompt. Done before the `hasUI` bail so the handoff is not left
		// dangling for a later, unrelated switch.
		const supplied = takeNameHandoff();
		if (event.reason === "new" && supplied) {
			pendingNewName = supplied;
			askedBeforeSwitch = true;
			return;
		}

		if (!ctx.hasUI) return;
		if (event.reason !== "new" || !REASONS.has("new")) return;

		const name = await askBeforeSwitch(ctx, "new");
		askedBeforeSwitch = true;
		if (name) {
			pendingNewName = name;
			return;
		}

		if (!BLOCK_INPUT) {
			ctx.ui.notify("Session left unnamed. Set one with /name <name>.", "warning");
			return;
		}
		ctx.ui.notify("New session cancelled — a name is required.", "warning");
		return { cancel: true };
	});

	// Same for forks, which have their own pre-event. Cancelling here means the
	// fork is never created, rather than created and then nagged about.
	pi.on("session_before_fork", async (event, ctx) => {
		if (!ctx.hasUI) return;

		clearPendingNames();
		if (!REASONS.has("fork")) return;

		// `/clone` copies the branch *at* the current entry, `/fork` *before* it.
		const kind: ForkKind = event.position === "at" ? "clone" : "fork";
		const name = await askBeforeSwitch(ctx, "fork", kind);
		askedBeforeSwitch = true;
		if (name) {
			pendingForkName = name;
			return;
		}

		if (!BLOCK_INPUT) {
			ctx.ui.notify("Fork left unnamed. Set one with /name <name>.", "warning");
			return;
		}
		ctx.ui.notify("Fork cancelled — a name is required.", "warning");
		return { cancel: true };
	});

	pi.on("session_start", async (event, ctx) => {
		// Dialogs need a UI; print/json modes have none.
		if (!ctx.hasUI) return;

		// `pending` describes the session we are leaving. Escaping the prompt and
		// then `/resume`-ing a named session must not carry the block over, so
		// clear it on any real session switch and let the checks below re-arm it.
		if (pending && SWITCH_REASONS.has(event.reason)) setPending(ctx, false);

		// Apply the name captured before the switch — this is the first moment the
		// target session exists.
		if (event.reason === "new" || event.reason === "fork") {
			const name = event.reason === "new" ? pendingNewName : pendingForkName;
			const asked = askedBeforeSwitch;
			clearPendingNames();
			if (name) {
				applyName(name);
				ctx.ui.notify(`Session named: ${name}`, "info");
				return;
			}
			// Already asked and declined (only reachable with BLOCK off, which lets
			// the switch through) — do not ask again.
			if (asked) return;
			// Otherwise the pre-switch prompt never ran (headless switch, or a host
			// that skipped the event): fall through to the in-session gate.
		} else {
			clearPendingNames();
			if (
				(event.reason === "startup" || event.reason === "resume") &&
				REASONS.has("fork") &&
				isCopyFork(ctx)
			) {
				await ensureNamed(ctx, "fork");
				return;
			}
		}

		if (!REASONS.has(event.reason)) return;

		// `startup` also covers `pi -c` / `--session`; only treat an empty
		// session as genuinely new so continuing work is not interrupted.
		if (event.reason === "startup" || event.reason === "reload") {
			const hasHistory = ctx.sessionManager
				.getEntries()
				.some((entry) => CONVERSATION_ENTRIES.has(entry.type));
			if (hasHistory) return;
		}

		// A fork inherits the parent's name, so an existing name proves nothing.
		if (event.reason !== "fork" && pi.getSessionName()) return;

		// `/new` and `/fork` already state the intent; only a bare launch asks.
		if (PICKER && event.reason === "startup") {
			if (prompting) return;
			prompting = true;
			let action: "new" | "resume";
			try {
				action = await chooseStartupAction(ctx);
			} finally {
				prompting = false;
			}
			if (action === "resume") {
				// Only command handlers get ctx.switchSession(), so defer to the
				// built-in picker instead of reimplementing session switching.
				ctx.ui.setEditorText(RESUME_COMMAND);
				ctx.ui.notify(
					`Press Enter to run ${RESUME_COMMAND} and pick a session.`,
					"info",
				);
				// Arm the gate anyway: if the resume is abandoned and a message is
				// typed instead, this session still needs a name. Actually resuming
				// clears it via the session switch.
				setPending(ctx, true);
				return;
			}
		}

		await ensureNamed(ctx, event.reason);
	});

	// Named some other way (/name, RPC, another extension) — clear the block.
	pi.on("session_info_changed", (event, ctx) => {
		if (event.name && normalize(event.name).length >= MIN_LEN) {
			setPending(ctx, false);
		}
	});

	pi.on("input", async (event, ctx) => {
		if (!pending || !BLOCK_INPUT || !ctx.hasUI) return;
		if (event.source !== "interactive") return;
		// Let slash commands through so /name, /resume, /quit still work.
		if (event.text.trimStart().startsWith("/")) return;

		await ensureNamed(ctx, "new");
		if (pending) {
			ctx.ui.notify("Name the session first: /name <name>", "error");
			return { action: "handled" };
		}
	});
}
