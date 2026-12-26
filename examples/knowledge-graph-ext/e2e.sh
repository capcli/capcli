#!/usr/bin/env sh
set -eu
exec </dev/null
unset CAPCLI_ENDPOINT CAPCLI_PERMIT
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)
BIN=${CAPCLI_BIN:-$REPO_ROOT/dist/capcli}
test -x "$BIN"
WORK=$(mktemp -d)
TMP_OUT="$WORK/.e2e.out"
TMP_ERR="$WORK/.e2e.err"
DAEMON_LOG="$WORK/.e2e.daemon.log"
DAEMON_PID=""

wait_down() {
  [ -n "$DAEMON_PID" ] || return 0
  kill "$DAEMON_PID" 2>/dev/null || true
  sleep 0.5
  kill -9 "$DAEMON_PID" 2>/dev/null || true
  wait "$DAEMON_PID" 2>/dev/null || true
  DAEMON_PID=""
}
cleanup() {
  RC=$?
  trap - EXIT INT TERM
  [ "$RC" -eq 0 ] || { tail -n 100 "$DAEMON_LOG" >&2 || true; cat "$TMP_OUT" "$TMP_ERR" >&2 || true; }
  "$BIN" down >/dev/null 2>&1 || true
  wait_down
  rm -rf "$WORK"
  exit "$RC"
}
trap cleanup EXIT

jget() {
  bun -e 'const root=JSON.parse(process.argv[1]); const v=process.argv[2].split(".").reduce((x,k)=>x?.[k],root); if(v===undefined) process.exit(1); console.log(v);' "$1" "$2"
}

cp -R "$SCRIPT_DIR/cells" "$SCRIPT_DIR/contracts" "$SCRIPT_DIR/views" "$SCRIPT_DIR/scenarios" "$WORK/"
cp "$SCRIPT_DIR/system.manifest" "$SCRIPT_DIR/tsconfig.json" "$SCRIPT_DIR/contracts.d.ts" "$SCRIPT_DIR/SKILL.md" "$WORK/"
mkdir -p "$WORK/dist" "$WORK/node_modules/@capcli"
for pkg in protocol runtime wire; do ln -s "$REPO_ROOT/packages/$pkg" "$WORK/node_modules/@capcli/$pkg"; done
# Bundle (not --compile): a compiled Bun binary exceeds the worktree archive cap.
bun build "$SCRIPT_DIR/server/graph-server.ts" --target bun --outfile "$WORK/dist/graph-server.bundle.js" >/dev/null
printf '#!/usr/bin/env bun\n' > "$WORK/dist/graph-server"
cat "$WORK/dist/graph-server.bundle.js" >> "$WORK/dist/graph-server"
chmod +x "$WORK/dist/graph-server"
GRAPH_SHA=$(bun -e 'const c=require("node:crypto"),f=require("node:fs"); console.log(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"));' "$WORK/dist/graph-server")

cd "$WORK"
export CAPCLI_STATE_DIR="$WORK/.capcli"
"$BIN" init --env sim >/dev/null
cp "$SCRIPT_DIR/system.manifest" "$WORK/system.manifest"
cp "$SCRIPT_DIR/contracts.d.ts" "$SCRIPT_DIR/SKILL.md" "$WORK/"
bun -e 'const f=require("node:fs"); const c=JSON.parse(f.readFileSync(process.argv[1],"utf8")); c.servers[0].bin=process.argv[2]; c.servers[0].bin_sha256=process.argv[3]; f.writeFileSync(process.argv[4],JSON.stringify(c,null,2));' \
  "$SCRIPT_DIR/instance.json" "$WORK/dist/graph-server" "$GRAPH_SHA" "$CAPCLI_STATE_DIR/private/instance.json"

ROOT_TOKEN=$(cat "$CAPCLI_STATE_DIR/private/keys/root.key")
export CAPCLI_PERMIT="$ROOT_TOKEN"
"$BIN" init --refresh-surface >/dev/null
test "$(bun -e 'console.log(require("node:fs").statSync("SKILL.md").size)')" -le 2000

"$BIN" verify >/dev/null
"$BIN" apply --env sim --intent "boot knowledge graph microkernel" >/dev/null

AGT_JSON=$("$BIN" permit grant --principal agent --scope-key tenant_acme --turn-budget 500 --rights "emit:schema_def.*,emit:item.upsert,view:item_list,view:graph.impact" --format json)
AGT_TOKEN=$(jget "$AGT_JSON" token)
EXT_JSON=$("$BIN" permit grant --principal service --taint untrusted --scope-key tenant_acme --turn-budget 500 --rights "emit:item.ingest_untrusted,emit:item.ext_patch" --format json)
EXT_TOKEN=$(jget "$EXT_JSON" token)

"$BIN" up --env sim >"$DAEMON_LOG" 2>&1 &
DAEMON_PID=$!
for _ in $(seq 1 150); do "$BIN" status --format json >"$TMP_OUT" 2>"$TMP_ERR" && grep -q '"can_invoke_now":true' "$TMP_OUT" && break; sleep 0.1; done

# Clean root -> untrusted hop -> clean leaf
CAPCLI_PERMIT="$AGT_TOKEN" "$BIN" emit schema_def:note.define '{"kind":"note","fields":[{"name":"priority","type":"number","required":true}]}' --wait >/dev/null
CAPCLI_PERMIT="$AGT_TOKEN" "$BIN" emit item:n1.upsert '{"id":"n1","kind":"note","title":"Root","links":["n2"],"props":{"priority":1}}' --wait >/dev/null
CAPCLI_PERMIT="$EXT_TOKEN" "$BIN" emit item:n2.ingest_untrusted '{"id":"n2","kind":"note","title":"Untrusted","links":["n3"],"props":{"priority":2}}' --wait >/dev/null
CAPCLI_PERMIT="$AGT_TOKEN" "$BIN" emit item:n3.upsert '{"id":"n3","kind":"note","title":"Leaf","links":[],"props":{"priority":3}}' --wait >/dev/null

# 1. Read-after-write + aggregate taint propagation (A_clean -> B_untrusted -> C_clean => untrusted!)
CAPCLI_PERMIT="$AGT_TOKEN" "$BIN" query graph.impact '{"root":"n1","max_depth":4}' --format json >"$TMP_OUT"
bun -e 'const r=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); const d=r.data??r; const items=d.items??r.items; if(items.length!==3||(d.taint??r.taint)!=="untrusted"||!(d.result_sha256??r.result_sha256)) process.exit(1);' "$TMP_OUT"

# 2. SIGKILL graph-server: kernel writes still exit 0; provider reads fail exit 5 E_IO_UPSTREAM
pkill -9 -f "$WORK/dist/graph-server" || true
CAPCLI_PERMIT="$AGT_TOKEN" "$BIN" emit item:n4.upsert '{"id":"n4","kind":"note","title":"DuringOutage","links":[],"props":{"priority":4}}' --wait >/dev/null
set +e
CAPCLI_PERMIT="$AGT_TOKEN" "$BIN" query graph.impact '{"root":"n4"}' --format json >"$TMP_OUT" 2>"$TMP_ERR"
KILL_RC=$?
set -e
test "$KILL_RC" -eq 5
grep -q 'E_IO_UPSTREAM' "$TMP_OUT" || grep -q 'E_IO_UPSTREAM' "$TMP_ERR"

# 3. Auto-restart + explicit rebuild via `data repair graph`
for _ in $(seq 1 100); do "$BIN" data repair graph --confirm >/dev/null 2>&1 && break; sleep 0.2; done
CAPCLI_PERMIT="$AGT_TOKEN" "$BIN" query graph.impact '{"root":"n4"}' --format json >"$TMP_OUT"
bun -e 'const r=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); const d=r.data??r; const items=d.items??r.items; if(items.length!==1||items[0].id!=="n4"||(d.taint??r.taint)!=="clean") process.exit(1);' "$TMP_OUT"

# 4. Private server dir containment (no capcli.db / vault.key inside)
test ! -e "$CAPCLI_STATE_DIR/private/servers/graph/capcli.db"
test ! -e "$CAPCLI_STATE_DIR/private/servers/graph/vault.key"

"$BIN" down >/dev/null
wait_down
