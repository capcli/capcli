#!/usr/bin/env sh
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)
BIN=${CAPCLI_BIN:-$REPO_ROOT/dist/capcli}
test -x "$BIN"
WORK=$(mktemp -d)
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
expect_rc() {
  WANT_RC=$1
  WANT_CODE=$2
  shift 2
  set +e
  OUT=$("$@" 2>&1)
  GOT_RC=$?
  set -e
  test "$GOT_RC" -eq "$WANT_RC"
  bun -e 'const e=JSON.parse(process.argv[1]); if(e.diagnostic?.code!==process.argv[2]) process.exit(1);' "$OUT" "$WANT_CODE"
}
wait_up() {
  I=0
  until "$BIN" status --json 2>/dev/null | bun -e 'const s=JSON.parse(await Bun.stdin.text()); if(!s.data?.can_invoke_now) process.exit(1);'; do
    I=$((I + 1))
    test "$I" -lt 50
    sleep 0.1
  done
}
(cd "$SEED_WORK" && "$BIN" init --seed >/dev/null && "$BIN" verify >/dev/null)
cp -R "$SCRIPT_DIR/lib" "$SCRIPT_DIR/resources" "$SCRIPT_DIR/views" "$SCRIPT_DIR/cells" "$SCRIPT_DIR/scenarios" "$WORK/"
cp "$SCRIPT_DIR/system.manifest" "$SCRIPT_DIR/tsconfig.json" "$WORK/"
cd "$WORK"
STATE_DIR=${CAPCLI_STATE_DIR:-$WORK/.capcli}
printf '%%PDF-1.4\n%%mock\n' > invoice_900.pdf
"$BIN" init --env sim >/dev/null
cp "$SCRIPT_DIR/instance.json" "$STATE_DIR/private/instance.json"
"$BIN" init --refresh-surface >/dev/null
"$BIN" init worktree --slice escrow_order >/dev/null
expect_rc 6 E_NEEDS_INPUT "$BIN" permit secret set vault://stripe_sk --json
printf 'sk_live_xxx' | "$BIN" permit secret set vault://stripe_sk >/dev/null
export CAPCLI_VAULT_STRIPE_WHSEC="whsec_xxx"
export CAPCLI_VAULT_SLACK_BOT_TOKEN="xoxb_xxx"
"$BIN" permit secret reload >/dev/null
GRANT_JSON=$("$BIN" permit grant --principal agent --scope-key tenant_acme --budget 500 --rights "send:escrow_order.*,send:buyer_profile.*,send:ledger.commit,io:stripe.create_intent,view:overview,view:subsequences,view:buyer_risk_profile,view:escrow_queue,view:diagnostic_trace,view:primitive_failures,view:primitive_cost" --json)
AGT_PERMIT=$(bun -e 'console.log(JSON.parse(process.argv[1]).data.permit_id)' "$GRANT_JSON")
AGT_TOKEN=$(bun -e 'console.log(JSON.parse(process.argv[1]).data.token)' "$GRANT_JSON")
"$BIN" permit grant --principal service --taint untrusted --scope-key '*' --webhook stripe --rights "send:escrow_order.stripe_webhook_captured" --json >/dev/null
"$BIN" permit list --json >/dev/null
"$BIN" permit inspect "$AGT_PERMIT" --json >/dev/null
"$BIN" up --env sim --webhook-addr 127.0.0.1:0 --rpc-addr 127.0.0.1:0 >/tmp/capcli-e2e-up.log 2>&1 &
DAEMON_PID=$!
wait_up
expect_rc 3 E_ENV_MISMATCH "$BIN" status --env prod --json
export CAPCLI_PERMIT="$AGT_TOKEN"
"$BIN" status --json | bun -e 'const b=await Bun.stdin.bytes(); if(b.byteLength>16384) process.exit(1); const e=JSON.parse(new TextDecoder().decode(b)); if(!e.data?.can_invoke_now) process.exit(1);'
test "$("$BIN" status | wc -c)" -le 800
test "$("$BIN" status --caps | wc -c)" -le 600
"$BIN" status --drift --json >/dev/null
"$BIN" emit io.stripe.create_intent '{"amount":150000,"currency":"USD"}' --corr corr_probe_1 --intent "probe stripe intent" >/dev/null
"$BIN" query subsequences --json >/dev/null
"$BIN" verify --contracts-only >/dev/null
"$BIN" verify --fast --slice escrow_order >/dev/null
"$BIN" verify --slice escrow_order >/dev/null
"$BIN" verify --bundle-out "$WORK/dist-bundle" >/dev/null
"$BIN" init scaffold --from-corr corr_probe_1 --to-mock >/dev/null
"$BIN" init scaffold --from-corr corr_probe_1 --to-fixture >/dev/null
expect_rc 6 E_APPROVAL_REQUIRED "$BIN" apply --env sim --intent "cutover v2 escrow saga" --json
PEND_ID=$(bun -e 'console.log(JSON.parse(process.argv[1]).data.pending_id)' "$OUT")
unset CAPCLI_PERMIT
"$BIN" status --attention >/dev/null
"$BIN" apply --stage --intent "stage v2 escrow saga" --json >/dev/null
"$BIN" apply --approve "$PEND_ID" --json >/dev/null
export CAPCLI_PERMIT="$AGT_TOKEN"
BLOB_JSON=$("$BIN" data blob put ./invoice_900.pdf --mime application/pdf --json)
BLOB_SHA=$(bun -e 'console.log(JSON.parse(process.argv[1]).data.sha256)' "$BLOB_JSON")
"$BIN" emit buyer_profile:acct_1.upsert '{"account_id":"acct_1","blocked":false,"manual_review":false,"tier":"vip"}' --wait >/dev/null
"$BIN" emit escrow_order:ord_900.checkout_submitted '{"order_id":"ord_900","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-900","gross_cents":150000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":"@blob:./invoice_900.pdf"}' --dedup-key ck_900 --corr corr_900 --wait >/dev/null
DEDUP_JSON=$("$BIN" emit escrow_order:ord_900.checkout_submitted '{"order_id":"ord_900","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-900","gross_cents":150000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":null}' --dedup-key ck_900 --json)
bun -e 'const e=JSON.parse(process.argv[1]); if(e.exit_code!==0||e.state_modified!==false) process.exit(1);' "$DEDUP_JSON"
"$BIN" inspect corr_900 --json >/dev/null
"$BIN" inspect pending_applies --json >/dev/null
"$BIN" inspect resource:stripe --json >/dev/null
"$BIN" inspect view:buyer_risk_profile --json >/dev/null
"$BIN" query overview --json >/dev/null
"$BIN" query diagnostic_trace '{"corr_id":"corr_900"}' --json >/dev/null
"$BIN" query primitive_failures --json >/dev/null
"$BIN" query primitive_cost --json >/dev/null
"$BIN" emit ledger:ord_dlq.commit '{"order_id":"ord_dlq","settled_cents":100}' --wait >/dev/null || true
DLQ_SIG=$("$BIN" inspect dlq --json | bun -e 'const e=JSON.parse(await Bun.stdin.text()); console.log(e.data.items[0].id);')
"$BIN" emit --replay-dlq "$DLQ_SIG" --dry-run >/dev/null
"$BIN" emit --replay-dlq "$DLQ_SIG" --confirm >/dev/null
GATE_ID=$("$BIN" inspect escrow_order:ord_900 --json | bun -e 'const e=JSON.parse(await Bun.stdin.text()); console.log(e.data.state.approval_gate.gate_id);')
EPOCH_PRE=$("$BIN" inspect escrow_order:ord_900 --json | bun -e 'const e=JSON.parse(await Bun.stdin.text()); console.log(e.data.state_epoch);')
(unset CAPCLI_PERMIT && "$BIN" permit approve "$GATE_ID" --note "verified wire" --scope-key tenant_acme --wait >/dev/null)
"$BIN" status --receipt >/dev/null
expect_rc 2 E_STALE_FENCE "$BIN" emit escrow_order:ord_900.steward_approved "{\"gate_id\":\"$GATE_ID\",\"decision\":\"approve\"}" --expected-epoch "$EPOCH_PRE" --json
"$BIN" query escrow_queue '{"limit":10}' --json >/dev/null
COMPACT_VIEW=$("$BIN" query buyer_risk_profile '{"account_id":"*"}' --fields blocked,tier --budget 60)
SYNC_TOKEN=$(bun -e 'console.log(process.argv[1].split("\n")[0].slice(1))' "$COMPACT_VIEW")
POLL_OUT=$("$BIN" query buyer_risk_profile '{"account_id":"*"}' --since "$SYNC_TOKEN" --fields blocked,tier --budget 60)
printf '%s\n' "$POLL_OUT" | grep -q '^='
expect_rc 2 E_HIDDEN_TARGET "$BIN" emit escrow_order:ord_999.checkout_submitted '{"order_id":"ord_999","buyer_account_id":"acct_9","buyer_email":"nine@acme.io","buyer_tax_ref":"TX-909","gross_cents":5000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":null}' --if-state "$SYNC_TOKEN" --json
expect_rc 2 E_SCOPE_DENIED "$BIN" query overview --scope-key tenant_other --json
printf '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"query","arguments":{"view":"buyer_risk_profile","params":{"account_id":"*"},"_sync":{"since":"%s","fields":["blocked","tier"],"budget":60}}}}\n' "$SYNC_TOKEN" | "$BIN" mcp | bun -e 'const line=(await Bun.stdin.text()).trim().split("\n").pop(); const r=JSON.parse(line); if(r.result?._meta?.exit_code!==0) process.exit(1);'
expect_rc 3 E_BANNED_FLAG "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --force --json
for N in 1 2 3 4; do expect_rc 2 E_CONTRACT_VIOLATION "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --json; done
expect_rc 2 E_THRASH_COOLDOWN "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --json
unset CAPCLI_PERMIT
"$BIN" data blob get "$BLOB_SHA" --out "$WORK/restored.pdf" >/dev/null
cmp -s "$WORK/invoice_900.pdf" "$WORK/restored.pdf"
"$BIN" data backup "$WORK/backups" >/dev/null
"$BIN" down >/dev/null
DAEMON_PID=""
SNAP_ID=$(bun -e 'const fs=require("node:fs"); const files=fs.readdirSync(process.argv[1]).filter(f=>f.endsWith(".db")).sort(); console.log(files[0].replace(/\.db$/,""));' "$STATE_DIR/private/snapshots")
"$BIN" data restore "$SNAP_ID" >/dev/null
"$BIN" up --env sim --webhook-addr 127.0.0.1:0 --rpc-addr 127.0.0.1:0 >/tmp/capcli-e2e-up2.log 2>&1 &
DAEMON_PID=$!
wait_up
"$BIN" permit revoke "$AGT_PERMIT" --dry-run >/dev/null
"$BIN" permit revoke "$AGT_PERMIT" --confirm >/dev/null
"$BIN" down >/dev/null
DAEMON_PID=""
