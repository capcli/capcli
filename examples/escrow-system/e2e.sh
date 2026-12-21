#!/usr/bin/env sh
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)
BIN=${CAPCLI_BIN:-$REPO_ROOT/dist/capcli}
test -x "$BIN"
WORK=$(mktemp -d)
TMP_OUT="$WORK/.e2e.out"
TMP_ERR="$WORK/.e2e.err"
SEED_WORK=$(mktemp -d)
DAEMON_PID=""
cleanup() {
  if [ -n "$DAEMON_PID" ] && kill -0 "$DAEMON_PID" 2>/dev/null; then
    "$BIN" down >/dev/null 2>&1 || kill "$DAEMON_PID" >/dev/null 2>&1 || true
    wait "$DAEMON_PID" 2>/dev/null || true
  fi
  rm -rf "$WORK" "$SEED_WORK"
}
trap cleanup EXIT INT TERM
jget() {
  bun -e 'const v=process.argv[2].split(".").reduce((o,k)=>o?.[k],JSON.parse(process.argv[1])); if(v===undefined) process.exit(1); console.log(v);' "$1" "$2"
}
expect_rc() {
  WANT_RC=$1
  WANT_CODE=$2
  shift 2
  set +e
  "$@" >"$TMP_OUT" 2>"$TMP_ERR"
  GOT_RC=$?
  set -e
  test "$GOT_RC" -eq "$WANT_RC"
  bun -e 'const e=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); if(e.code!==process.argv[2]) process.exit(1);' "$TMP_ERR" "$WANT_CODE"
}
wait_up() {
  I=0
  until "$BIN" status --format json 2>/dev/null | bun -e 'const s=JSON.parse(await Bun.stdin.text()); if(!s.can_invoke_now) process.exit(1);'; do
    I=$((I + 1))
    test "$I" -lt 50
    sleep 0.1
  done
}
(cd "$SEED_WORK" && CAPCLI_STATE_DIR="$SEED_WORK/.capcli" "$BIN" init --seed >/dev/null && CAPCLI_STATE_DIR="$SEED_WORK/.capcli" CAPCLI_PERMIT="$(cat "$SEED_WORK/.capcli/private/keys/root.key")" "$BIN" verify >/dev/null)
cp -R "$SCRIPT_DIR/lib" "$SCRIPT_DIR/resources" "$SCRIPT_DIR/views" "$SCRIPT_DIR/cells" "$SCRIPT_DIR/scenarios" "$WORK/"
cp "$SCRIPT_DIR/system.manifest" "$SCRIPT_DIR/tsconfig.json" "$WORK/"
cd "$WORK"
STATE_DIR=${CAPCLI_STATE_DIR:-$WORK/.capcli}
printf '%%PDF-1.4\n%%mock\n' > invoice_900.pdf
"$BIN" init --env sim >/dev/null
cp "$SCRIPT_DIR/instance.json" "$STATE_DIR/private/instance.json"
ROOT_TOKEN=$(cat "$STATE_DIR/private/keys/root.key")
export CAPCLI_PERMIT="$ROOT_TOKEN"
"$BIN" init --refresh-surface >/dev/null
"$BIN" init worktree --slice escrow_order >/dev/null
expect_rc 6 E_NEEDS_INPUT "$BIN" permit secret set vault://stripe_sk --format json
printf 'sk_live_xxx' | "$BIN" permit secret set vault://stripe_sk >/dev/null
export CAPCLI_SECRET_STRIPE_WHSEC="whsec_xxx"
export CAPCLI_SECRET_STRIPE_WHSEC_NEXT="whsec_next_xxx"
export CAPCLI_SECRET_SLACK_BOT_TOKEN="xoxb_xxx"
"$BIN" permit secret reload >/dev/null
GRANT_JSON=$("$BIN" permit grant --principal agent --scope-key tenant_acme --turn-budget 500 --rights "verify,apply,blob:put,emit:escrow_order.*,emit:buyer_profile.*,emit:ledger.commit,io:stripe.create_intent,view:drift,view:resource:stripe,view:escrow_order,view:subsequences,view:buyer_risk_profile,view:escrow_queue,view:risk_policy_current,view:inbox,view:dlq,view:quarantined,view:ambiguous,view:cell_state,view:turns" --format json)
AGT_PERMIT=$(jget "$GRANT_JSON" permit_id)
AGT_TOKEN=$(jget "$GRANT_JSON" token)
"$BIN" permit grant --principal service --taint untrusted --scope-key '*' --webhook stripe --rights "emit:escrow_order.stripe_webhook_captured" --format json >/dev/null
"$BIN" permit list --format json >/dev/null
"$BIN" permit inspect "$AGT_PERMIT" --format json >/dev/null
"$BIN" up --env sim --webhook-addr 127.0.0.1:0 >/tmp/capcli-e2e-up.log 2>&1 &
DAEMON_PID=$!
wait_up
expect_rc 1 E_ENV_MISMATCH "$BIN" status --env prod --format json
export CAPCLI_PERMIT="$AGT_TOKEN"
"$BIN" status --format json | bun -e 'const b=await Bun.stdin.bytes(); if(b.byteLength>16384) process.exit(1); const e=JSON.parse(new TextDecoder().decode(b)); if(!e.can_invoke_now) process.exit(1);'
test "$("$BIN" status | wc -c)" -le 800
test "$("$BIN" status --caps | wc -c)" -le 600
"$BIN" status --drift --format json >/dev/null
"$BIN" query subsequences --format json >/dev/null
"$BIN" verify --contracts-only >/dev/null
"$BIN" verify --fast --slice escrow_order >/dev/null
"$BIN" verify --slice escrow_order >/dev/null
"$BIN" verify --bundle-out "$WORK/dist-bundle" >/dev/null
expect_rc 6 E_APPROVAL_REQUIRED "$BIN" apply --env sim --intent "cutover v2 escrow saga" --format json
PEND_ID=$(jget "$(cat "$TMP_ERR")" op_id)
export CAPCLI_PERMIT="$ROOT_TOKEN"
"$BIN" status --attention >/dev/null
"$BIN" inspect pending_applies --format json >/dev/null
"$BIN" apply --stage --intent "stage v2 escrow saga" --format json >/dev/null
"$BIN" apply --approve "$PEND_ID" --format json >/dev/null
export CAPCLI_PERMIT="$AGT_TOKEN"
"$BIN" emit io.stripe.create_intent '{"amount":150000,"currency":"USD"}' --corr corr_probe_1 --intent "probe stripe intent" >/dev/null
BLOB_JSON=$("$BIN" data blob put ./invoice_900.pdf --mime application/pdf --format json)
BLOB_SHA=$(jget "$BLOB_JSON" sha256)
"$BIN" emit buyer_profile:acct_1.upsert '{"account_id":"acct_1","blocked":false,"manual_review":false,"tier":"vip"}' --wait >/dev/null
"$BIN" inspect escrow_order --format json >/dev/null
"$BIN" emit escrow_order:ord_900 --fixture high_value_parks_at_approval_gate --dry-run --format json >/dev/null
CHECKOUT_PAYLOAD='{"order_id":"ord_900","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-900","gross_cents":150000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":"@blob:./invoice_900.pdf"}'
"$BIN" emit escrow_order:ord_900.checkout_submitted "$CHECKOUT_PAYLOAD" --dedup-key ck_900 --corr corr_900 --wait >/dev/null
"$BIN" init scaffold --from-corr corr_900 --to-mock >/dev/null
"$BIN" init scaffold --from-corr corr_900 --to-fixture >/dev/null
DEDUP_JSON=$("$BIN" emit escrow_order:ord_900.checkout_submitted "$CHECKOUT_PAYLOAD" --dedup-key ck_900 --format json)
test "$(jget "$DEDUP_JSON" state_modified)" = "false"
"$BIN" inspect corr_900 --format json >/dev/null
"$BIN" inspect resource:stripe --format json >/dev/null
"$BIN" inspect view:buyer_risk_profile --format json >/dev/null
"$BIN" inspect escrow_order --turns --within 1h --format json >/dev/null
"$BIN" inspect quarantined --format json >/dev/null
"$BIN" inspect ambiguous --format json >/dev/null
"$BIN" emit ledger:ord_dlq.commit '{"order_id":"ord_dlq","settled_cents":100}' --wait >/dev/null || true
DLQ_SIG=$(jget "$("$BIN" inspect dlq --format json)" items.0.id)
export CAPCLI_PERMIT="$ROOT_TOKEN"
"$BIN" emit --replay-dlq "$DLQ_SIG" --dry-run >/dev/null
"$BIN" emit --replay-dlq "$DLQ_SIG" --confirm >/dev/null
export CAPCLI_PERMIT="$AGT_TOKEN"
ORDER_JSON=$("$BIN" inspect escrow_order:ord_900 --format json)
GATE_ID=$(bun -e 'const d=JSON.parse(process.argv[1]); const r=(d.items??d.entities)[0]; console.log(JSON.parse(r.json_state).approval_gate.gate_id);' "$ORDER_JSON")
EPOCH_PRE=$(bun -e 'const d=JSON.parse(process.argv[1]); const r=(d.items??d.entities)[0]; console.log(r.state_epoch);' "$ORDER_JSON")
(CAPCLI_PERMIT="$ROOT_TOKEN" "$BIN" permit approve "$GATE_ID" --note "verified wire" --scope-key tenant_acme --wait >/dev/null)
"$BIN" status --receipt >/dev/null
expect_rc 4 E_STALE_FENCE env CAPCLI_PERMIT="$ROOT_TOKEN" "$BIN" emit escrow_order:ord_900.steward_approved "{\"gate_id\":\"$GATE_ID\",\"decision\":\"approve\"}" --expected-epoch "$EPOCH_PRE" --format json
"$BIN" query escrow_queue '{"limit":10}' --format json >/dev/null
COMPACT_VIEW=$("$BIN" query buyer_risk_profile '{"account_id":"*"}' --fields blocked,tier --budget 60)
SYNC_TOKEN=$(bun -e 'console.log(process.argv[1].split("\n")[0].slice(1))' "$COMPACT_VIEW")
POLL_OUT=$("$BIN" query buyer_risk_profile '{"account_id":"*"}' --since "$SYNC_TOKEN" --fields blocked,tier --budget 60)
printf '%s\n' "$POLL_OUT" | grep -q '^='
expect_rc 4 E_HIDDEN_TARGET "$BIN" emit escrow_order:ord_999.checkout_submitted '{"order_id":"ord_999","buyer_account_id":"acct_9","buyer_email":"nine@acme.io","buyer_tax_ref":"TX-909","gross_cents":5000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":null}' --if-state "$SYNC_TOKEN" --format json
expect_rc 4 E_SCOPE_DENIED "$BIN" query buyer_risk_profile '{"account_id":"*"}' --scope-key tenant_other --format json
printf '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"query","arguments":{"view":"buyer_risk_profile","params":{"account_id":"*"},"_sync":{"since":"%s","fields":["blocked","tier"],"budget":60}}}}\n' "$SYNC_TOKEN" | "$BIN" mcp | bun -e 'const line=(await Bun.stdin.text()).trim().split("\n").pop(); const r=JSON.parse(line); if(r.error||String(r.result?._meta?.outcome??"").toLowerCase()!=="ok") process.exit(1);'
expect_rc 1 E_BANNED_FLAG "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --force --format json
for N in 1 2 3 4; do expect_rc 1 E_PERMISSION_DENIED "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --format json; done
expect_rc 1 E_THRASH_COOLDOWN "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --format json
export CAPCLI_PERMIT="$ROOT_TOKEN"
"$BIN" data blob get "$BLOB_SHA" --out "$WORK/restored.pdf" >/dev/null
cmp -s "$WORK/invoice_900.pdf" "$WORK/restored.pdf"
"$BIN" data backup "$WORK/backups" >/dev/null
"$BIN" down >/dev/null
DAEMON_PID=""
BACKUP_FILE=$(bun -e 'const fs=require("node:fs"); const files=fs.readdirSync(process.argv[1]).filter(f=>f.endsWith(".db")).sort(); if(!files[0]) process.exit(1); console.log(files[0]);' "$WORK/backups")
cp "$WORK/backups/$BACKUP_FILE" "$STATE_DIR/private/snapshots/$BACKUP_FILE"
SNAP_ID=${BACKUP_FILE%.db}
"$BIN" data restore "$SNAP_ID" >/dev/null
"$BIN" up --env sim --webhook-addr 127.0.0.1:0 >/tmp/capcli-e2e-up2.log 2>&1 &
DAEMON_PID=$!
wait_up
"$BIN" permit revoke "$AGT_PERMIT" --dry-run >/dev/null
"$BIN" permit revoke "$AGT_PERMIT" --confirm >/dev/null
"$BIN" down >/dev/null
DAEMON_PID=""
