#!/usr/bin/env bash
# Runnable example: run the actor locally against a public URL and print
# the same deterministic JSON the Apify actor returns.
#
# Usage: ./example/run-check.sh [URL]
#   URL defaults to https://www.redhat.com/en
#
# Requires Node.js 18+ (uses global fetch). No third-party dependencies.
set -euo pipefail

URL="${1:-https://www.redhat.com/en}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# Build a minimal input JSON with one critical page.
INPUT=$(mktemp /tmp/srnrc-input.XXXXXX.json)
cat > "$INPUT" <<JSON
{"criticalPages":["$URL"],"timeoutMs":20000}
JSON

# Run the actor in local mode; it prints stable JSON to stdout.
RAW=$(node "$ROOT/src/actor.js" "$INPUT")
rm -f "$INPUT"

# Reshape the actor output into the documented top-level contract:
#   { url, checks, pass_count, fail_count, evidence }
# The actor emits { rows: [...], summary: {...} }; for a single-page
# input we surface that page's row plus pass/fail counts.
echo "$RAW" | node -e '
  let s = "";
  process.stdin.on("data", d => s += d);
  process.stdin.on("end", () => {
    const out = JSON.parse(s);
    const row = out.rows && out.rows[0];
    if (!row) { console.error("actor returned no rows"); process.exit(1); }
    const checks = row.checks || {};
    const vals = Object.values(checks);
    const pass = vals.filter(v => v === "ok").length;
    const fail = vals.filter(v => v === "fail").length;
    const result = {
      url: row.url,
      checks: checks,
      pass_count: pass,
      fail_count: fail,
      evidence: row.evidence || ""
    };
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  });
'
