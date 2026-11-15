#!/usr/bin/env bash
# Mechanical half of the pi extension audit.
#
# Emits a compact report on stdout. Everything here is deterministic — no LLM
# judgment. The SKILL.md workflow layers changelog reading on top.
#
# Usage: audit.sh [--json-state <path>] [--no-net] [--self-check]
set -uo pipefail

DOTFILES="${DOTFILES:-$HOME/.dotfiles}"
STATE="${DOTFILES}/pi/.pi/agent/extension-audit.json"
EXT_SRC="${DOTFILES}/pi/.pi/agent/extensions"
NO_NET=0
SELF_ONLY=0

while [ $# -gt 0 ]; do
	case "$1" in
		--json-state) STATE="$2"; shift 2 ;;
		--no-net) NO_NET=1; shift ;;
		--self-check) SELF_ONLY=1; shift ;;
		*) echo "unknown arg: $1" >&2; exit 2 ;;
	esac
done

say() { printf '%s\n' "$*"; }
hr()  { printf '\n== %s ==\n' "$*"; }

# ---------- documentation drift self-check ----------
# SKILL.md describes this script; pi-audit.md delegates to SKILL.md. Code
# breaking is loud, prose drifting away from it is silent. This makes it loud.
# Deterministic like the rest of the file — no LLM judgment.
SELF="$(readlink -f "$0")"
SELF_DIR="$(dirname "$SELF")"
SKILL_MD="$SELF_DIR/SKILL.md"
CMD_MD="$SELF_DIR/../../commands/pi-audit.md"
DRIFT=0

self_check() {
	hr "SELF-CHECK"

	if [ ! -f "$SKILL_MD" ]; then
		say "  DRIFT: no SKILL.md at $SKILL_MD"
		DRIFT=1
		return
	fi

	# 1. Report sections emitted here vs rows in the SKILL.md Step 1 table.
	#    Labels are truncated at " (" so interpolated suffixes do not count.
	local emitted documented missing phantom
	emitted="$(grep -oE 'hr "[A-Z][^"]*"' "$SELF" \
		| sed 's/^hr "//; s/"$//; s/ (.*$//' | sort -u)"
	documented="$(sed -n 's/^| `\([A-Z][A-Z -]*\)`.*/\1/p' "$SKILL_MD" | sort -u)"

	missing="$(comm -23 <(printf '%s\n' "$emitted") <(printf '%s\n' "$documented"))"
	phantom="$(comm -13 <(printf '%s\n' "$emitted") <(printf '%s\n' "$documented"))"

	if [ -n "$missing" ]; then
		DRIFT=1
		say "  DRIFT: emitted but absent from the SKILL.md section table:"
		printf '     - %s\n' $missing
	fi
	if [ -n "$phantom" ]; then
		DRIFT=1
		say "  DRIFT: documented in SKILL.md but no longer emitted:"
		printf '     - %s\n' $phantom
	fi

	# 2. CLI flags accepted here vs flags mentioned in SKILL.md.
	local f
	for f in $(grep -oE '^[[:space:]]+--[a-z-]+\)' "$SELF" | tr -d ' \t)'); do
		grep -qF -- "$f" "$SKILL_MD" || {
			DRIFT=1
			say "  DRIFT: flag $f is accepted but undocumented in SKILL.md"
		}
	done

	# 3. State-file keys written here vs the JSON example in SKILL.md.
	local k
	for k in $(grep -o 'JSON.stringify({[^}]*}' "$SELF" \
		| grep -oE '[a-zA-Z_][a-zA-Z0-9_]*:' | tr -d ':' | sort -u); do
		grep -qF "\"$k\"" "$SKILL_MD" || {
			DRIFT=1
			say "  DRIFT: state key '$k' is written but missing from the SKILL.md example"
		}
	done

	# 4. The command layer must still resolve to this skill.
	if [ -f "$CMD_MD" ]; then
		grep -qF 'pi-extension-audit/SKILL.md' "$CMD_MD" || {
			DRIFT=1
			say "  DRIFT: $(basename "$CMD_MD") no longer points at pi-extension-audit/SKILL.md"
		}
	else
		DRIFT=1
		say "  DRIFT: no command file at $CMD_MD"
	fi

	[ "$DRIFT" -eq 0 ] && say "  clean — docs match this script"
}

if [ "$SELF_ONLY" -eq 1 ]; then
	self_check
	exit "$DRIFT"
fi

# ---------- locate pi ----------
PI_BIN="$(command -v pi || true)"
[ -n "$PI_BIN" ] || { say "FATAL: pi not on PATH"; exit 1; }
PI_REAL="$(readlink -f "$PI_BIN")"
# Managed installs put a sh launcher on PATH that execs
# <agent>/install/releases/<current-version>/node_modules/.bin/pi.
PI_INSTALL="$(dirname "$(dirname "$PI_REAL")")/install"
if [ -f "$PI_INSTALL/current-version" ]; then
	PI_REAL="$(readlink -f "$PI_INSTALL/releases/$(cat "$PI_INSTALL/current-version")/node_modules/.bin/pi")"
fi
# cli.js depth varies (dist/cli.js, dist/bundle/cli.js) — walk up to package.json.
PI_PKG="$(dirname "$PI_REAL")"
while [ "$PI_PKG" != / ] && [ ! -f "$PI_PKG/package.json" ]; do PI_PKG="$(dirname "$PI_PKG")"; done
[ -f "$PI_PKG/package.json" ] || { say "FATAL: cannot locate pi package from $PI_BIN"; exit 1; }

CUR_VER="$(node -p "require('$PI_PKG/package.json').version")"
PREV_VER="null"
[ -f "$STATE" ] && PREV_VER="$(node -p "try{require('$STATE').lastAuditedVersion||'null'}catch(e){'null'}")"

say "pi package:      $PI_PKG"
say "current version: $CUR_VER"
say "last audited:    $PREV_VER"
say "extensions dir:  $EXT_SRC"

[ -d "$EXT_SRC" ] || { say "FATAL: no extensions dir at $EXT_SRC"; exit 1; }

if [ "$PREV_VER" = "$CUR_VER" ]; then
	say "NOTE: already audited at $CUR_VER — re-running anyway."
fi

# ---------- build typecheck harness ----------
HARNESS="$(mktemp -d)"
trap 'rm -rf "$HARNESS"' EXIT
mkdir -p "$HARNESS/node_modules/@earendil-works"
cp -r "$EXT_SRC"/* "$HARNESS"/ 2>/dev/null || true

# Dependencies are nested under the package (npm -g) or hoisted beside it (managed).
HOISTED="$(dirname "$(dirname "$PI_PKG")")"
ln -sfn "$PI_PKG"                     "$HARNESS/node_modules/@earendil-works/pi-coding-agent"
for p in pi-tui pi-ai; do
	for v in "$PI_PKG/node_modules/@earendil-works/$p" "$HOISTED/@earendil-works/$p"; do
		[ -d "$v" ] && { ln -sfn "$v" "$HARNESS/node_modules/@earendil-works/$p"; break; }
	done
done
for t in "$PI_PKG/node_modules/@types" "$HOISTED/@types"; do
	[ -d "$t" ] && { ln -sfn "$t" "$HARNESS/node_modules/@types"; break; }
done

TSC=""
for c in "$(dirname "$PI_PKG")/../typescript/bin/tsc" "$PI_PKG/node_modules/typescript/bin/tsc"; do
	[ -f "$c" ] && TSC="$c" && break
done
[ -n "$TSC" ] || TSC="$(command -v tsc || true)"

# pi loads extensions as ESM (jiti), so the harness must be ESM too — otherwise
# "module": "nodenext" treats every file as CommonJS and rejects import.meta.
printf '{ "type": "module" }\n' > "$HARNESS/package.json"

cat > "$HARNESS/tsconfig.json" <<'JSON'
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "allowImportingTsExtensions": true,
    "noEmit": true,
    "strict": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["*/*.ts", "*.ts"]
}
JSON

hr "TYPECHECK (against $CUR_VER .d.ts)"
if [ -z "$TSC" ]; then
	say "SKIP: no tsc found"
	TC_RC=99
else
	( cd "$HARNESS" && node "$TSC" -p tsconfig.json 2>&1 ) | sed 's/^/  /'
	TC_RC=${PIPESTATUS[0]}
	[ "$TC_RC" -eq 0 ] && say "  clean — no type errors"
fi

# ---------- tests ----------
hr "TESTS"
TEST_FAIL=0
for d in "$EXT_SRC"/*/; do
	name="$(basename "$d")"
	if [ -f "$d/test.mjs" ]; then
		out="$(cd "$d" && PI_PKG_ROOT="$PI_PKG" timeout 180 node test.mjs 2>&1 | tail -1)"
		printf '  %-24s %s\n' "$name" "$out"
		case "$out" in *"0 failed"*) ;; *) TEST_FAIL=1 ;; esac
	else
		printf '  %-24s NO TESTS\n' "$name"
	fi
done

# ---------- export surface diff ----------
hr "EXPORT SURFACE DIFF ($PREV_VER -> $CUR_VER)"
OLD_DTS=""
if [ "$PREV_VER" = "null" ]; then
	say "  no recorded baseline — skipping (this run will set one)"
elif [ "$PREV_VER" = "$CUR_VER" ]; then
	say "  same version — nothing to diff"
else
	# The managed installer keeps earlier releases side by side, so the baseline
	# is usually already on disk; npm is only the fallback.
	LOCAL_PREV="$PI_INSTALL/releases/$PREV_VER/node_modules/@earendil-works/pi-coding-agent"
	if [ -f "$LOCAL_PREV/dist/index.d.ts" ]; then
		OLD_DTS="$LOCAL_PREV"
		say "  baseline: $PREV_VER from the local install ($LOCAL_PREV)"
	elif [ "$NO_NET" -eq 1 ]; then
		say "  --no-net and $PREV_VER is not installed locally — skipped"
	else
		TARBALL_DIR="$(mktemp -d)"
		URL="$(timeout 60 npm view "@earendil-works/pi-coding-agent@$PREV_VER" dist.tarball 2>/dev/null | tail -1)"
		if [ -n "$URL" ] && timeout 180 curl -sL "$URL" -o "$TARBALL_DIR/p.tgz" 2>/dev/null; then
			( cd "$TARBALL_DIR" && tar xzf p.tgz package/dist/index.d.ts package/dist/core/extensions/types.d.ts 2>/dev/null )
			[ -f "$TARBALL_DIR/package/dist/index.d.ts" ] && OLD_DTS="$TARBALL_DIR/package"
		fi
		if [ -n "$OLD_DTS" ]; then
			say "  baseline: $PREV_VER from the npm tarball"
		else
			say "  $PREV_VER not installed locally and could not be fetched from npm (offline?) — skipped"
		fi
	fi
fi

if [ -n "$OLD_DTS" ]; then
	node - "$OLD_DTS" "$PI_PKG" "$EXT_SRC" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const [, , oldRoot, newRoot, extSrc] = process.argv;

// Names exported from a barrel .d.ts: everything inside `export { ... }` /
// `export type { ... }` braces, plus `export declare X` / `export interface X`.
function surface(root) {
	const names = new Set();
	for (const rel of ["dist/index.d.ts", "dist/core/extensions/types.d.ts"]) {
		const f = path.join(root, rel);
		if (!fs.existsSync(f)) continue;
		const src = fs.readFileSync(f, "utf8");
		for (const m of src.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)) {
			for (let n of m[1].split(",")) {
				n = n.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop().trim();
				if (/^[A-Za-z_$][\w$]*$/.test(n)) names.add(n);
			}
		}
		for (const m of src.matchAll(/export\s+(?:declare\s+)?(?:interface|type|class|function|const)\s+([A-Za-z_$][\w$]*)/g)) {
			names.add(m[1]);
		}
	}
	return names;
}

// What our extensions actually import from @earendil-works/*
function imported(dir) {
	const used = new Map();
	const walk = (d) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const p = path.join(d, e.name);
			if (e.isDirectory()) walk(p);
			else if (/\.(ts|mts|mjs)$/.test(e.name)) {
				const src = fs.readFileSync(p, "utf8");
				for (const m of src.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["'](@earendil-works\/[^"']+)["']/g)) {
					for (let n of m[1].split(",")) {
						n = n.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
						if (n) used.set(n, { file: path.relative(extSrc, p), mod: m[2] });
					}
				}
			}
		}
	};
	walk(dir);
	return used;
}

const oldS = surface(oldRoot), newS = surface(newRoot), used = imported(extSrc);
const removed = [...oldS].filter((n) => !newS.has(n)).sort();
const added = [...newS].filter((n) => !oldS.has(n)).sort();

const CORE = "@earendil-works/pi-coding-agent";
const fromCore = (n) => used.has(n) && used.get(n).mod === CORE;
const where = (n) => `${used.get(n).file}`;

const impacting = removed.filter(fromCore);
console.log(`  removed/renamed exports: ${removed.length}   new exports: ${added.length}`);
if (impacting.length) {
	console.log("  !! REMOVED AND USED BY YOUR EXTENSIONS:");
	for (const n of impacting) console.log(`     - ${n}   (${where(n)})`);
} else {
	console.log("  none of the removed exports are imported by your extensions");
}
if (removed.length) console.log(`  (all removed: ${removed.slice(0, 40).join(", ")}${removed.length > 40 ? " ..." : ""})`);

// Imports from pi-coding-agent that resolve to nothing in the current surface.
// Only core imports are checked — pi-tui/pi-ai have their own surfaces.
const dangling = [...used.keys()].filter((n) => fromCore(n) && !newS.has(n));
if (dangling.length) {
	console.log("\n  !! imported from pi-coding-agent but NOT in its current surface:");
	for (const n of dangling) console.log(`     - ${n}   (${where(n)})`);
	console.log("     ^ latent even if pre-existing: type-only imports are erased at runtime");
}
NODE
fi

# ---------- changelog slice ----------
hr "CHANGELOG RANGE"
if [ "$PREV_VER" = "null" ] || [ "$PREV_VER" = "$CUR_VER" ]; then
	say "  nothing to slice"
else
	CL="$PI_PKG/CHANGELOG.md"
	if [ -f "$CL" ]; then
		END_LINE="$(grep -n "^## \[$PREV_VER\]" "$CL" | head -1 | cut -d: -f1)"
		if [ -n "$END_LINE" ]; then
			say "  $CL lines 1..$((END_LINE - 1)) cover $PREV_VER -> $CUR_VER"
			say "  versions in range:"
			sed -n "1,$((END_LINE - 1))p" "$CL" | grep '^## \[' | sed 's/^/    /'
		else
			say "  $PREV_VER not found in CHANGELOG.md — read from the top"
		fi
	fi
fi

self_check

hr "SUMMARY"
say "  typecheck: $([ "${TC_RC:-1}" -eq 0 ] && echo PASS || echo "FAIL/SKIP (rc=${TC_RC:-?})")"
say "  tests:     $([ "$TEST_FAIL" -eq 0 ] && echo PASS || echo FAIL)"
say "  doc drift: $([ "$DRIFT" -eq 0 ] && echo CLEAN || echo DRIFTED)"
say "  state file: $STATE"
say ""
say "If the audit concludes clean, record it:"
say "  node -e 'const f=\"$STATE\";const s=require(\"node:fs\");s.mkdirSync(require(\"node:path\").dirname(f),{recursive:true});s.writeFileSync(f,JSON.stringify({lastAuditedVersion:\"$CUR_VER\",auditedAt:new Date().toISOString().slice(0,10)},null,2)+\"\\n\")'"
