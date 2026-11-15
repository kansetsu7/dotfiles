---
name: pi-extension-audit
disable-model-invocation: true
description: Audit the local pi extensions in `pi/.pi/agent/extensions/` after a pi coding agent upgrade. Runs typecheck, tests, an export-surface diff against the last audited version, and a self-check for drift between this skill and its script, then reviews the CHANGELOG range for behavioural changes. Records the audited version in `pi/.pi/agent/extension-audit.json`.
---

# pi Extension Audit

Run after upgrading the pi coding agent to check whether the local extensions in
`pi/.pi/agent/extensions/` still hold.

## Why it is split in two

The mechanical checks and the changelog reading catch **different** classes of
breakage, and neither is sufficient alone:

- **Typecheck / export diff** catch signature-level breaks. These are often
  *undocumented* — the `TextContent` export gap fixed in `f23716e` never
  appeared in any changelog entry.
- **The changelog** catches behavioural breaks that typecheck perfectly clean:
  an event that now fires at a different point, a widget placement whose
  semantics changed, a lifecycle guarantee that was tightened.

Do not skip step 3 because step 1 was green. A green typecheck only proves the
extensions still *compile*.

## Step 1: Run the mechanical checks

```bash
bash ~/.claude/skills/pi-extension-audit/audit.sh
```

Flags:

- `--no-net` — never fall back to the npm tarball. The export diff still runs
  when the baseline release is installed locally (see below), and is skipped
  otherwise.
- `--json-state <path>` — use a different state file than the default.
- `--self-check` — run **only** the drift check below, then exit non-zero if
  it drifted. Needs neither pi nor network, so other audits can call it cheaply.

Override the repo root with `DOTFILES=/path/to/dotfiles` if it is not
`~/.dotfiles`.

The script reports:

| Section | Meaning |
|---|---|
| `TYPECHECK` | All extensions compiled against the newly installed `.d.ts` files. Any error is real. |
| `TESTS` | Each extension's `test.mjs`. `NO TESTS` is a coverage gap worth flagging. |
| `EXPORT SURFACE DIFF` | Exports present in the last audited version but gone now, intersected with what the extensions actually import. The `baseline:` line says where the old types came from: the managed installer keeps earlier releases under `~/.pi/agent/install/releases/<ver>/`, so that copy is used first and npm only as a fallback. |
| `imported ... NOT in its current surface` | An import that resolves to nothing today. Flagged even when `removed` is 0, which means it is **pre-existing**, not upgrade fallout. |
| `CHANGELOG RANGE` | The exact line range and version list to read in step 3. |
| `SELF-CHECK` | Drift between this file and `audit.sh`: section labels, flags, state keys, and the `pi-audit.md` → skill reference. See below. |
| `SUMMARY` | One-line pass/fail for typecheck, tests, and doc drift, plus the record command for step 5. |

### What the self-check covers, and what it does not

It is a **consistency** check, not a quality one. It proves this file still
describes the script; it cannot tell you the workflow is still the right one.
That judgment belongs to `/audit-instructions`, which reads the prose.

A `DRIFT` line is never fixed by editing the script to match the docs. Decide
which side is correct first — usually the script, since it is the side that
runs.

## Step 2: Triage the mechanical findings

For every finding, establish whether it is a **regression** or **pre-existing**
before reporting it. The two demand different urgency and different commit
messages.

The export diff already distinguishes them: a name under `REMOVED AND USED BY
YOUR EXTENSIONS` regressed in this window; a name under `NOT in its current
surface` with `removed: 0` was always broken.

To confirm a suspected pre-existing issue, check the published types of older
versions directly rather than assuming. A release that is still installed is
the cheapest source:

```bash
grep -c '<SymbolName>' ~/.pi/agent/install/releases/<ver>/node_modules/@earendil-works/pi-coding-agent/dist/index.d.ts
```

Otherwise fetch it:

```bash
npm view @earendil-works/pi-coding-agent@<ver> dist.tarball
curl -sL <tarball-url> -o p.tgz && tar xzf p.tgz package/dist/index.d.ts
grep -c '<SymbolName>' package/dist/index.d.ts
```

A type-only import that vanished is **not** a runtime break — pi erases those
during transpilation, so tests pass and the extension loads fine. Say so
explicitly instead of implying an outage.

## Step 3: Read the changelog range

The script prints the exact line range. Read it and look specifically for:

- **Breaking Changes** sections — cross-check every renamed/removed symbol
  against what the extensions use.
- Changed semantics of APIs the extensions rely on. Get the actual usage with:
  ```bash
  rg -n 'pi\.on\(|pi\.register|ctx\.ui\.|ctx\.' pi/.pi/agent/extensions/*/index.ts
  ```
- New events/APIs that would let an extension drop a workaround. Report these
  as **optional**, clearly separated from breakage. Do not implement them
  unprompted.

## Step 4: Verify against a live run

Typecheck and unit tests both use mocks. Confirm the extensions genuinely load
under the new version — the cheapest signal is observing an extension's own
side effects in a real session (e.g. the `session_info` entry
`force-session-name` writes, checked below).

Also check anything that mutates session state on startup actually behaved.
`force-session-name` is the usable probe — it names the session before the first
message, so the entry is there even in a session that did nothing else:

```bash
jq -c 'select(.type=="session_info")' "$PI_SESSION_FILE"
```

Exactly one entry per naming action. A **duplicate** `session_info` with the
same name means `setSessionName()` ran twice — that call appends
unconditionally, with no dedupe — which is worth a finding even though the
resolved name stays correct.

## Step 5: Report, then record

Report as a table — one row per extension, with typecheck/tests/status — then
detail each finding. Separate three buckets explicitly:

1. **Broken by the upgrade** — needs a fix now.
2. **Pre-existing latent issues** — surfaced by the audit, not caused by it.
3. **Optional adoption opportunities** — new APIs, no action taken.

Only after the audit concludes, record the version. The script prints the exact
command; it writes `pi/.pi/agent/extension-audit.json`:

```json
{ "lastAuditedVersion": "0.84.4", "auditedAt": "2026-08-31" }
```

**Record it even when findings remain**, as long as they have been triaged and
reported — the field means "audited at", not "clean at". Leaving it stale makes
the next run re-diff a window that was already reviewed. If findings were left
unfixed, say so in the report so they are not silently lost.

Do not commit anything unless asked. When asked, follow the commit style in
`CLAUDE.md` — and stage only the audit's own changes, since this repo commonly
has unrelated dirty files.
