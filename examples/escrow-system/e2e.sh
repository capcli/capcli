#!/usr/bin/env sh
set -eu
exec </dev/null
unset CAPCLI_ENDPOINT CAPCLI_PERMIT
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)
BIN=${CAPCLI_BIN:-$REPO_ROOT/dist/capcli}
test -x "$BIN"
WORK=$(mktemp -d)
SEED_WORK=$(mktemp -d)
TMP_OUT="$WORK/.e2e.out"
TMP_ERR="$WORK/.e2e.err"
STEP_LOG="$WORK/.e2e.steps"
DAEMON_LOG="$WORK/.e2e.daemon.log"
DAEMON2_LOG="$WORK/.e2e.daemon2.log"
LAST_STEP="boot"
DAEMON_PID=""
: >"$STEP_LOG"
: >"$TMP_OUT"
: >"$TMP_ERR"
step() {
  LAST_STEP=$1
  printf '%s\n' "$1" >>"$STEP_LOG"
}
pid_alive() {
  [ -n "$1" ] || return 1
  kill -0 "$1" 2>/dev/null || return 1
  if [ -r "/proc/$1/stat" ]; then
    PROC_STATE=$(bun -e 'const s=require("node:fs").readFileSync(process.argv[1],"utf8"); console.log(s.slice(s.lastIndexOf(")") + 2).split(" ")[0]);' "/proc/$1/stat" 2>/dev/null || printf 'Z')
    [ "$PROC_STATE" != "Z" ] || return 1
  fi
  return 0
}
dump_file() {
  if [ -f "$1" ]; then
    printf '%s\n' "--- $1 (tail) ---" >&2
    tail -n 200 "$1" >&2 || true
    printf '\n' >&2
  fi
}
dump_failure() {
  printf '%s\n' "e2e failed at step: $LAST_STEP" >&2
  dump_file "$STEP_LOG"
  dump_file "$TMP_OUT"
  dump_file "$TMP_ERR"
  dump_file "$DAEMON_LOG"
  dump_file "$DAEMON2_LOG"
}
wait_down() {
  [ -n "$DAEMON_PID" ] || return 0
  DOWN_DEADLINE=$(($(date +%s) + 30))
  while pid_alive "$DAEMON_PID"; do
    if [ "$(date +%s)" -ge "$DOWN_DEADLINE" ]; then
      kill "$DAEMON_PID" 2>/dev/null || true
      sleep 1
      kill -9 "$DAEMON_PID" 2>/dev/null || true
      break
    fi
    sleep 0.1
  done
  wait "$DAEMON_PID" 2>/dev/null || true
  DAEMON_PID=""
}
cleanup() {
  CLEANUP_RC=$?
  trap - EXIT INT TERM
  if [ "$CLEANUP_RC" -ne 0 ]; then
    dump_failure
  fi
  if [ -n "$DAEMON_PID" ] && pid_alive "$DAEMON_PID"; then
    "$BIN" down >/dev/null 2>&1 || kill "$DAEMON_PID" 2>/dev/null || true
  fi
  wait_down
  rm -rf "$WORK" "$SEED_WORK"
  exit "$CLEANUP_RC"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
jget() {
  bun -e 'const root=JSON.parse(process.argv[1]); const v=process.argv[2].split(".").reduce((x,k)=>x?.[k],root); if(v===undefined) process.exit(1); console.log(v);' "$1" "$2"
}
assert_json_contains() {
  bun -e 'const root=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); const v=String(root[process.argv[2]]??""); if(!v.includes(process.argv[3])){console.error(process.argv[2]+" missing "+process.argv[3]+": "+v); process.exit(1);}' "$1" "$2" "$3"
}
file_bytes() {
  bun -e 'console.log(require("node:fs").statSync(process.argv[1]).size);' "$1"
}
error_code_of() {
  bun -e 'try{const e=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); console.log(typeof e.code==="string"?e.code:"");}catch{console.log("");}' "$1"
}
expect_rc() {
  WANT_RC=$1
  WANT_CODE=$2
  shift 2
  JSON_MODE=0
  PREV_ARG=""
  for ARG in "$@"; do
    if { [ "$PREV_ARG" = "--format" ] && [ "$ARG" = "json" ]; } || [ "$ARG" = "--format=json" ]; then
      JSON_MODE=1
    fi
    PREV_ARG=$ARG
  done
  set +e
  "$@" >"$TMP_OUT" 2>"$TMP_ERR"
  GOT_RC=$?
  set -e
  if [ "$JSON_MODE" -eq 1 ]; then
    GOT_CODE=$(error_code_of "$TMP_OUT")
  else
    GOT_CODE=$(error_code_of "$TMP_ERR")
    if [ -z "$GOT_CODE" ]; then
      GOT_CODE=$(error_code_of "$TMP_OUT")
    fi
  fi
  if [ "$GOT_RC" -ne "$WANT_RC" ] || [ "$GOT_CODE" != "$WANT_CODE" ] || { [ "$JSON_MODE" -eq 1 ] && [ -s "$TMP_ERR" ]; }; then
    printf '%s\n' "expect_rc mismatch at step $LAST_STEP: want rc=$WANT_RC code=$WANT_CODE got rc=$GOT_RC code=${GOT_CODE:-<none>}" >&2
    dump_file "$TMP_OUT"
    dump_file "$TMP_ERR"
    return 1
  fi
}
expect_reject() {
  set +e
  "$@" >"$TMP_OUT" 2>"$TMP_ERR"
  GOT_RC=$?
  set -e
  GOT_CODE=$(error_code_of "$TMP_OUT")
  if [ "$GOT_RC" -eq 0 ] || [ -z "$GOT_CODE" ] || [ -s "$TMP_ERR" ]; then
    printf '%s\n' "expect_reject mismatch at step $LAST_STEP: got rc=$GOT_RC code=${GOT_CODE:-<none>}" >&2
    dump_file "$TMP_OUT"
    dump_file "$TMP_ERR"
    return 1
  fi
}
assert_field() {
  if ! GOT_FIELD=$(jget "$1" "$2"); then
    printf '%s\n' "assert_field missing at step $LAST_STEP: $2 want=$3 payload=$1" >&2
    return 1
  fi
  if [ "$GOT_FIELD" != "$3" ]; then
    printf '%s\n' "assert_field mismatch at step $LAST_STEP: $2 want=$3 got=$GOT_FIELD payload=$1" >&2
    return 1
  fi
}
assert_parked() {
  bun -e 'const root=JSON.parse(process.argv[1]); const ws=root.wait_status??""; if(!String(ws).startsWith("parked_")&&ws!=="timeout"){console.error("wait_status not parked: "+ws+" payload="+process.argv[1]); process.exit(1);}' "$1"
}
wait_up() {
  UP_DEADLINE=$(($(date +%s) + 30))
  while :; do
    if [ -n "$DAEMON_PID" ] && ! pid_alive "$DAEMON_PID"; then
      printf '%s\n' "daemon died during wait_up at step $LAST_STEP" >&2
      dump_file "$DAEMON_LOG"
      dump_file "$DAEMON2_LOG"
      return 1
    fi
    if "$BIN" status --format json >"$TMP_OUT" 2>"$TMP_ERR" && [ "$(jget "$(cat "$TMP_OUT")" can_invoke_now)" = "true" ]; then
      return 0
    fi
    if [ "$(date +%s)" -ge "$UP_DEADLINE" ]; then
      printf '%s\n' "wait_up timed out after 30s at step $LAST_STEP" >&2
      dump_file "$TMP_OUT"
      dump_file "$TMP_ERR"
      dump_file "$DAEMON_LOG"
      dump_file "$DAEMON2_LOG"
      return 1
    fi
    sleep 0.1
  done
}
webhook_addr() {
  ADDR_DEADLINE=$(($(date +%s) + 30))
  while :; do
    if WEBHOOK_ADDR=$(bun -e 'const s=require("node:fs").readFileSync(process.argv[1],"utf8"); const m=s.match(/^rpc="[^"]+" webhook="127\.0\.0\.1:([0-9]+)"$/m); if(!m||Number(m[1])<1||Number(m[1])>65535) process.exit(1); console.log("127.0.0.1:"+m[1]);' "$DAEMON_LOG"); then
      printf '%s\n' "$WEBHOOK_ADDR"
      return 0
    fi
    if [ "$(date +%s)" -ge "$ADDR_DEADLINE" ]; then
      printf '%s\n' "webhook addr not found in daemon ready log at step $LAST_STEP" >&2
      dump_file "$DAEMON_LOG"
      return 1
    fi
    sleep 0.1
  done
}
webhook_post() {
  bun -e 'const crypto=require("node:crypto"); const addr=process.argv[1]; const path=process.argv[2]; const secret=process.argv[3]; const ts=Math.floor(Date.now()/1000)+Number(process.argv[4]); const body=JSON.stringify({created:ts,data:{object:{id:"pi_sim_100",amount_received:150000,metadata:{scope_key:"tenant_acme",order_id:"ord_900"}}}}); const sig=crypto.createHmac("sha256",secret).update(ts+"."+body).digest("hex"); const res=await fetch("http://"+addr+path,{method:"POST",headers:{"content-type":"application/json","stripe-signature":"t="+ts+",v1="+sig},body}); console.log(res.status);' "$WEBHOOK_ADDR" "$1" "$2" "$3"
}
webhook_post_full() {
  bun -e 'const crypto=require("node:crypto"); const addr=process.argv[1]; const ts=Math.floor(Date.now()/1000)+Number(process.argv[2]); const body=JSON.stringify({id:process.argv[4],created:ts,data:{object:{id:"pi_sim_100",amount_received:150000,metadata:{scope_key:"tenant_acme",order_id:"ord_900"}}}}); const sig=crypto.createHmac("sha256","whsec_xxx").update(ts+"."+body).digest("hex"); const res=await fetch("http://"+addr+"/webhooks/stripe",{method:"POST",headers:{"content-type":process.argv[3],"stripe-signature":"t="+ts+",v1="+sig},body}); console.log(res.status+" "+(await res.text()));' "$WEBHOOK_ADDR" "$1" "$2" "$3"
}
poll_order_status() {
  POLL_DEADLINE=$(($(date +%s) + 30))
  while :; do
    if ORDER_JSON=$("$BIN" inspect "escrow_order:$1" --format json 2>"$TMP_ERR"); then
      ORDER_STATUS=$(bun -e 'const d=JSON.parse(process.argv[1]); const r=d.items[0]; if(!r) process.exit(1); console.log(r.json_state.status);' "$ORDER_JSON")
      if [ "$ORDER_STATUS" = "$2" ]; then
        return 0
      fi
    fi
    if [ "$(date +%s)" -ge "$POLL_DEADLINE" ]; then
      printf '%s\n' "order $1 status never became $2 at step $LAST_STEP (last: ${ORDER_STATUS:-<none>})" >&2
      dump_file "$TMP_ERR"
      return 1
    fi
    sleep 0.2
  done
}
step seed_verify
(cd "$SEED_WORK" && CAPCLI_STATE_DIR="$SEED_WORK/.capcli" "$BIN" init --seed >/dev/null && CAPCLI_STATE_DIR="$SEED_WORK/.capcli" CAPCLI_PERMIT="$(cat "$SEED_WORK/.capcli/private/keys/root.key")" "$BIN" verify >/dev/null)
step copy_workspace
cp -R "$SCRIPT_DIR/lib" "$SCRIPT_DIR/resources" "$SCRIPT_DIR/views" "$SCRIPT_DIR/cells" "$SCRIPT_DIR/scenarios" "$WORK/"
cp "$SCRIPT_DIR/system.manifest" "$SCRIPT_DIR/tsconfig.json" "$WORK/"
cd "$WORK"
STATE_DIR="$WORK/.capcli"
export CAPCLI_STATE_DIR="$STATE_DIR"
printf '%%PDF-1.4\n%%mock\n' > invoice_900.pdf
step init_workspace
"$BIN" init --env sim >/dev/null
cp "$SCRIPT_DIR/instance.json" "$STATE_DIR/private/instance.json"
ROOT_TOKEN=$(cat "$STATE_DIR/private/keys/root.key")
export CAPCLI_PERMIT="$ROOT_TOKEN"
"$BIN" init --refresh-surface >/dev/null
"$BIN" init worktree --slice escrow_order >/dev/null
step cli_surface
VERSION_OUT=$("$BIN" --version)
case "$VERSION_OUT" in
  "capcli "[0-9]*.[0-9]*.[0-9]*) ;;
  *) printf '%s\n' "bad --version output: $VERSION_OUT" >&2; exit 1 ;;
esac
expect_rc 1 E_CONTRACT_VIOLATION "$BIN" frobnicate --format json
expect_rc 1 E_CONTRACT_VIOLATION "$BIN" status --frobnicate --format json
expect_rc 6 E_NEEDS_INPUT "$BIN" emit --format json
set +e
"$BIN" frobnicate --format human >"$TMP_OUT" 2>"$TMP_ERR"
HUMAN_RC=$?
set -e
test "$HUMAN_RC" -eq 1
case "$(head -n 1 "$TMP_OUT")" in
  "! err=E_CONTRACT_VIOLATION"*) ;;
  *) printf '%s\n' "human error first line mismatch" >&2; dump_file "$TMP_OUT"; exit 1 ;;
esac
test "$(error_code_of "$TMP_ERR")" = "E_CONTRACT_VIOLATION"
step secrets
expect_rc 6 E_NEEDS_INPUT "$BIN" permit secret set vault://stripe_sk --format json
printf 'sk_live_xxx' >"$WORK/.secret.in"
"$BIN" permit secret set vault://stripe_sk <"$WORK/.secret.in" >/dev/null
# Env secret names are CAPCLI_SECRET_V2_<hex of vault path>: stripe_whsec, stripe_whsec_next, slack_bot_token.
export CAPCLI_SECRET_V2_7374726970655F7768736563="whsec_xxx"
export CAPCLI_SECRET_V2_7374726970655F77687365635F6E657874="whsec_next_xxx"
export CAPCLI_SECRET_V2_736C61636B5F626F745F746F6B656E="xoxb_xxx"
"$BIN" permit secret reload >/dev/null
step grants_pre_apply_unknown_right
expect_rc 1 E_CONTRACT_VIOLATION "$BIN" permit grant --principal agent --scope-key tenant_acme --turn-budget 10 --rights "emit:nosuch.msg" --format json
expect_rc 1 E_CONTRACT_VIOLATION "$BIN" permit grant --principal agent --scope-key tenant_acme --turn-budget 10 --rights "emit:escrow_order.*" --format json
step verify_before_grants
"$BIN" verify >/dev/null
step grants
expect_rc 1 E_CONTRACT_VIOLATION "$BIN" permit grant --principal agent --scope-key tenant_acme --turn-budget 10 --rights "emit:nosuch.msg" --format json
GRANT_JSON=$("$BIN" permit grant --principal agent --scope-key tenant_acme --turn-budget 500 --rights "verify,apply,blob:put,emit:escrow_order.*,emit:buyer_profile.*,emit:ledger.commit,io:stripe.create_intent,view:drift,view:resource:stripe,view:escrow_order,view:subsequences,view:buyer_risk_profile,view:escrow_queue,view:risk_policy_current,view:inbox,view:dlq,view:quarantined,view:ambiguous,view:cell_state,view:turns" --format json)
AGT_PERMIT=$(jget "$GRANT_JSON" permit_id)
AGT_TOKEN=$(jget "$GRANT_JSON" token)
"$BIN" permit grant --principal service --taint untrusted --scope-key '*' --webhook stripe --rights "emit:escrow_order.stripe_webhook_captured" --format json >/dev/null
"$BIN" permit list --format json >/dev/null
"$BIN" permit inspect "$AGT_PERMIT" --format json >/dev/null
expect_rc 1 E_CONTRACT_VIOLATION "$BIN" permit grant --principal agent --scope-key tenant_acme --turn-budget 10 --rights "*" --format json
expect_rc 1 E_CONTRACT_VIOLATION "$BIN" permit grant --principal agent --scope-key tenant_acme --turn-budget 10 --rights "" --format json
step daemon_up
"$BIN" up --env sim --webhook-addr 127.0.0.1:0 >"$DAEMON_LOG" 2>&1 &
DAEMON_PID=$!
wait_up
WEBHOOK_ADDR=$(webhook_addr)
expect_rc 1 E_ENV_MISMATCH "$BIN" status --env prod --format json
export CAPCLI_PERMIT="$AGT_TOKEN"
step status_checks
"$BIN" status --format json >"$TMP_OUT"
test "$(file_bytes "$TMP_OUT")" -le 16384
test "$(jget "$(cat "$TMP_OUT")" can_invoke_now)" = "true"
"$BIN" status >"$TMP_OUT"
test "$(file_bytes "$TMP_OUT")" -le 800
"$BIN" status --caps >"$TMP_OUT"
test "$(file_bytes "$TMP_OUT")" -le 600
test "$(file_bytes "$WORK/SKILL.md")" -le 2000
"$BIN" status --drift --format json >/dev/null
"$BIN" query subsequences --format json >/dev/null
step limit_validation
expect_reject "$BIN" query escrow_queue '{"limit":201}' --format json
expect_reject "$BIN" query escrow_queue '{"limit":0}' --format json
expect_reject "$BIN" inspect escrow_order --turns --limit 201 --format json
step verify_bundle
"$BIN" verify --contracts-only >/dev/null
"$BIN" verify --fast --slice escrow_order >/dev/null
"$BIN" verify --slice escrow_order >/dev/null
"$BIN" verify --bundle-out "$WORK/dist-bundle" >/dev/null
step apply_gate
expect_rc 6 E_APPROVAL_REQUIRED "$BIN" apply --env sim --intent "cutover v2 escrow saga" --format json
PEND_ID=$(jget "$(cat "$TMP_OUT")" op_id)
export CAPCLI_PERMIT="$ROOT_TOKEN"
"$BIN" status --attention >/dev/null
"$BIN" inspect pending_applies --format json >/dev/null
"$BIN" apply --stage --intent "stage v2 escrow saga" --format json >/dev/null
"$BIN" apply --approve "$PEND_ID" --format json >/dev/null
export CAPCLI_PERMIT="$AGT_TOKEN"
step io_probe_blob
"$BIN" emit io.stripe.create_intent '{"amount":150000,"currency":"USD"}' --corr corr_probe_1 --intent "probe stripe intent" >/dev/null
BLOB_JSON=$("$BIN" data blob put ./invoice_900.pdf --mime application/pdf --format json)
BLOB_SHA=$(jget "$BLOB_JSON" sha256)
step buyer_upsert_wait_settled
BUYER_JSON=$("$BIN" emit buyer_profile:acct_1.upsert '{"account_id":"acct_1","blocked":false,"manual_review":false,"tier":"vip"}' --wait --format json)
assert_field "$BUYER_JSON" wait_status settled
assert_field "$BUYER_JSON" deduplicated false
"$BIN" inspect escrow_order --format json >/dev/null
"$BIN" emit escrow_order:ord_900 --fixture high_value_parks_at_approval_gate --dry-run --format json >/dev/null
step checkout_wait_parked
CHECKOUT_PAYLOAD='{"order_id":"ord_900","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-900","gross_cents":150000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":"@blob:./invoice_900.pdf"}'
expect_rc 6 E_WAIT_PARKED "$BIN" emit escrow_order:ord_900.checkout_submitted "$CHECKOUT_PAYLOAD" --dedup-key ck_900 --corr corr_900 --wait --format json
assert_parked "$(cat "$TMP_OUT")"
assert_field "$(cat "$TMP_OUT")" deduplicated false
"$BIN" init scaffold --from-corr corr_900 --to-mock >/dev/null
"$BIN" init scaffold --from-corr corr_900 --to-fixture >/dev/null
step checkout_dedup
DEDUP_JSON=$("$BIN" emit escrow_order:ord_900.checkout_submitted "$CHECKOUT_PAYLOAD" --dedup-key ck_900 --format json)
assert_field "$DEDUP_JSON" state_modified false
assert_field "$DEDUP_JSON" deduplicated true
"$BIN" inspect corr_900 --format json >/dev/null
"$BIN" inspect resource:stripe --format json >/dev/null
"$BIN" inspect view:buyer_risk_profile --format json >/dev/null
"$BIN" inspect escrow_order --turns --within 1h --format json >/dev/null
"$BIN" inspect quarantined --format json >/dev/null
"$BIN" inspect ambiguous --format json >/dev/null
step ledger_dlq_wait_dead_lettered
expect_rc 1 E_CONTRACT_VIOLATION "$BIN" emit ledger:ord_dlq.commit '{"order_id":"ord_dlq","settled_cents":100}' --wait --format json
assert_field "$(cat "$TMP_OUT")" wait_status dead_lettered
assert_json_contains "$TMP_OUT" reason ledger_not_reserved
DLQ_SIG=$(jget "$("$BIN" inspect dlq --format json)" items.0.id)
export CAPCLI_PERMIT="$ROOT_TOKEN"
step dlq_replay
"$BIN" emit --replay-dlq "$DLQ_SIG" --dry-run >/dev/null
"$BIN" emit --replay-dlq "$DLQ_SIG" --confirm >/dev/null
export CAPCLI_PERMIT="$AGT_TOKEN"
step webhook_ingress
expect_webhook_status() {
  if [ "$1" != "$2" ]; then
    printf '%s\n' "webhook_ingress $3: want status $2 got $1" >&2
    return 1
  fi
}
expect_webhook_status "$(webhook_post /webhooks/stripe whsec_xxx 0)" 202 valid
expect_webhook_status "$(webhook_post /webhooks/stripe whsec_wrong 0)" 401 wrong_secret
expect_webhook_status "$(webhook_post /webhooks/stripe whsec_xxx -3600)" 401 stale_hour
expect_webhook_status "$(webhook_post /webhook/stripe whsec_xxx 0)" 404 wrong_path
WH_FIRST=$(webhook_post_full 0 application/json evt_e2e_dedup)
WH_SECOND=$(webhook_post_full 0 application/json evt_e2e_dedup)
expect_webhook_status "$(printf '%s' "$WH_FIRST" | cut -d' ' -f1)" 202 dedup_first
expect_webhook_status "$(printf '%s' "$WH_SECOND" | cut -d' ' -f1)" 202 dedup_second
test "$(jget "$(printf '%s' "$WH_FIRST" | cut -d' ' -f2-)" signal_id)" = "$(jget "$(printf '%s' "$WH_SECOND" | cut -d' ' -f2-)" signal_id)"
assert_field "$(printf '%s' "$WH_FIRST" | cut -d' ' -f2-)" deduplicated false
assert_field "$(printf '%s' "$WH_SECOND" | cut -d' ' -f2-)" deduplicated true
expect_webhook_status "$(webhook_post_full 0 text/plain evt_e2e_ctype | cut -d' ' -f1)" 415 content_type
expect_webhook_status "$(webhook_post_full -298 application/json evt_e2e_ts_past | cut -d' ' -f1)" 202 ts_past_inside_tolerance
expect_webhook_status "$(webhook_post_full 299 application/json evt_e2e_ts_future | cut -d' ' -f1)" 202 ts_future_inside_tolerance
expect_webhook_status "$(webhook_post_full -301 application/json evt_e2e_ts_stale | cut -d' ' -f1)" 401 ts_past_outside_tolerance
expect_webhook_status "$(webhook_post_full 302 application/json evt_e2e_ts_ahead | cut -d' ' -f1)" 401 ts_future_outside_tolerance
step approval_gate_poll
GATE_DEADLINE=$(($(date +%s) + 30))
GATE_ID=""
while [ -z "$GATE_ID" ]; do
  ORDER_JSON=$("$BIN" inspect escrow_order:ord_900 --format json)
  GATE_ID=$(bun -e 'const d=JSON.parse(process.argv[1]); const r=d.items[0]; const gate=r?r.json_state.approval_gate:null; console.log(gate?.gate_id??"");' "$ORDER_JSON")
  if [ -z "$GATE_ID" ]; then
    if [ "$(date +%s)" -ge "$GATE_DEADLINE" ]; then
      printf '%s\n' "approval_gate never appeared for ord_900" >&2
      exit 1
    fi
    sleep 0.2
  fi
done
EPOCH_PRE=$(bun -e 'const d=JSON.parse(process.argv[1]); const r=d.items[0]; console.log(r.state_epoch);' "$ORDER_JSON")
step approve_wait_settled
set +e
APPROVE_JSON=$(CAPCLI_PERMIT="$ROOT_TOKEN" "$BIN" permit approve "$GATE_ID" --note "verified wire" --scope-key tenant_acme --wait --format json)
APPROVE_RC=$?
set -e
printf '%s\n' "$APPROVE_JSON" >"$TMP_OUT"
test "$APPROVE_RC" -eq 0
assert_field "$APPROVE_JSON" wait_status settled
poll_order_status ord_900 captured
"$BIN" status --receipt >/dev/null
expect_rc 4 E_STALE_FENCE env CAPCLI_PERMIT="$ROOT_TOKEN" "$BIN" emit escrow_order:ord_900.steward_approved "{\"gate_id\":\"$GATE_ID\",\"decision\":\"approve\"}" --expected-epoch "$EPOCH_PRE" --format json
step risk_policy
export CAPCLI_PERMIT="$ROOT_TOKEN"
POLICY_AGENT_JSON=$("$BIN" permit grant --principal agent --scope-key tenant_acme --turn-budget 50 --rights "emit:risk_policy.*,view:risk_policy_current" --format json)
POLICY_AGENT_TOKEN=$(jget "$POLICY_AGENT_JSON" token)
STEWARD_JSON=$("$BIN" permit grant --principal human --scope-key tenant_acme --turn-budget 50 --rights "approve:escrow.policy,view:risk_policy_current" --format json)
STEWARD_TOKEN=$(jget "$STEWARD_JSON" token)
expect_rc 1 E_PERMISSION_DENIED env CAPCLI_PERMIT="$POLICY_AGENT_TOKEN" "$BIN" emit risk_policy.configure '{"high_value_cents":50000,"freeze_captures":false}' --format json
assert_json_contains "$TMP_OUT" hint approve:escrow.policy
POLICY_JSON=$(CAPCLI_PERMIT="$STEWARD_TOKEN" "$BIN" emit risk_policy.configure '{"high_value_cents":50000,"freeze_captures":false}' --wait --format json)
assert_field "$POLICY_JSON" wait_status settled
POLICY_VIEW=$(CAPCLI_PERMIT="$STEWARD_TOKEN" "$BIN" query risk_policy_current '{"limit":10}' --format json)
assert_field "$POLICY_VIEW" items.0.high_value_cents 50000
assert_field "$POLICY_VIEW" items.0.freeze_captures 0
POLICY_RESET_JSON=$(CAPCLI_PERMIT="$STEWARD_TOKEN" "$BIN" emit risk_policy.reset '{}' --wait --format json)
assert_field "$POLICY_RESET_JSON" wait_status settled
POLICY_VIEW=$(CAPCLI_PERMIT="$STEWARD_TOKEN" "$BIN" query risk_policy_current '{"limit":10}' --format json)
bun -e 'const d=JSON.parse(process.argv[1]); const items=d.items; if(items.length!==0){console.error("risk_policy_current not empty after reset: "+process.argv[1]); process.exit(1);}' "$POLICY_VIEW"
step fraud_direct_message
export CAPCLI_PERMIT="$AGT_TOKEN"
FRAUD_CHECKOUT_JSON=$("$BIN" emit escrow_order:ord_fraud_900.checkout_submitted '{"order_id":"ord_fraud_900","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-901","gross_cents":25000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":null}' --dedup-key ck_fraud_900 --corr corr_fraud_900 --wait --format json)
assert_field "$FRAUD_CHECKOUT_JSON" wait_status settled
poll_order_status ord_fraud_900 captured
FRAUD_JSON=$(CAPCLI_PERMIT="$ROOT_TOKEN" "$BIN" emit escrow_order:ord_fraud_900.fraud_flagged '{"order_id":"ord_fraud_900","reason":"chargeback"}' --scope-key tenant_acme --wait --format json)
assert_field "$FRAUD_JSON" wait_status settled
poll_order_status ord_fraud_900 disputed
LEDGER_JSON=$("$BIN" inspect ledger:ord_fraud_900 --format json)
LEDGER_STATUS=$(bun -e 'const d=JSON.parse(process.argv[1]); const r=d.items[0]; console.log(r?r.json_state.status:"");' "$LEDGER_JSON")
test "$LEDGER_STATUS" = "refunded"
expect_rc 1 E_CONTRACT_VIOLATION env CAPCLI_PERMIT="$ROOT_TOKEN" "$BIN" emit topic.fraud_flagged '{"order_id":"ord_fraud_900","reason":"chargeback"}' --format json
bun -e 'const e=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); if(!String(e.hint??"").toLowerCase().includes("internal")) process.exit(1);' "$TMP_OUT"
expect_rc 1 E_CONTRACT_VIOLATION env CAPCLI_PERMIT="$ROOT_TOKEN" "$BIN" emit escrow_order:ord_ghost_404.fraud_flagged '{"order_id":"ord_ghost_404","reason":"chargeback"}' --scope-key tenant_acme --wait --format json
assert_field "$(cat "$TMP_OUT")" wait_status dead_lettered
assert_json_contains "$TMP_OUT" reason unknown_order
expect_rc 1 E_CONTRACT_VIOLATION env CAPCLI_PERMIT="$ROOT_TOKEN" "$BIN" emit escrow_order:ord_fraud_900.fraud_flagged '{"order_id":"ord_fraud_900","reason":"chargeback"}' --scope-key tenant_acme --wait --format json
assert_field "$(cat "$TMP_OUT")" wait_status dead_lettered
assert_json_contains "$TMP_OUT" reason already_disputed
step budget_and_input_law
export CAPCLI_PERMIT="$ROOT_TOKEN"
BUDGET_JSON=$("$BIN" permit grant --principal agent --scope-key tenant_acme --turn-budget 1 --rights "emit:escrow_order.*" --format json)
BUDGET_TOKEN=$(jget "$BUDGET_JSON" token)
BUDGET_CHECKOUT_JSON=$(CAPCLI_PERMIT="$BUDGET_TOKEN" "$BIN" emit escrow_order:ord_budget_1.checkout_submitted '{"order_id":"ord_budget_1","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-B1","gross_cents":25000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":null}' --wait --format json)
assert_field "$BUDGET_CHECKOUT_JSON" wait_status settled
export CAPCLI_PERMIT="$AGT_TOKEN"
poll_order_status ord_budget_1 captured
expect_rc 1 E_CONTRACT_VIOLATION "$BIN" emit escrow_order:ord_bad_merchant.checkout_submitted '{"order_id":"ord_bad_merchant","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-B2","gross_cents":25000,"merchants":[{"merchant_id":"","bps":10000}],"invoice_pdf_blob":null}' --wait --format json
assert_json_contains "$TMP_OUT" reason invalid_checkout_amounts
expect_rc 1 E_CONTRACT_VIOLATION "$BIN" emit escrow_order:ord_dup_merchant.checkout_submitted '{"order_id":"ord_dup_merchant","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-B3","gross_cents":25000,"merchants":[{"merchant_id":"m_1","bps":5000},{"merchant_id":"m_1","bps":5000}],"invoice_pdf_blob":null}' --wait --format json
assert_json_contains "$TMP_OUT" reason invalid_checkout_amounts
expect_rc 1 E_CONTRACT_VIOLATION "$BIN" emit escrow_order:ord_zero_bps.checkout_submitted '{"order_id":"ord_zero_bps","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-B4","gross_cents":25000,"merchants":[{"merchant_id":"m_1","bps":10000},{"merchant_id":"m_2","bps":0}],"invoice_pdf_blob":null}' --wait --format json
assert_json_contains "$TMP_OUT" reason invalid_checkout_amounts
expect_rc 1 E_CONTRACT_VIOLATION "$BIN" emit escrow_order:ord_nul_email.checkout_submitted '{"order_id":"ord_nul_email","buyer_account_id":"acct_1","buyer_email":"alice\u0000@acme.io","buyer_tax_ref":"TX-B5","gross_cents":25000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":null}' --wait --format json
expect_rc 1 E_CONTRACT_VIOLATION "$BIN" emit 'escrow_order:ord/bad.checkout_submitted' '{"order_id":"ord/bad","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-B6","gross_cents":25000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":null}' --wait --format json
step query_sync_poll
"$BIN" query escrow_queue '{"limit":10}' --format json >/dev/null
SYNC_OK=0
SYNC_TRY=0
SYNC_TOKEN=""
while [ "$SYNC_TRY" -lt 5 ]; do
  SYNC_TRY=$((SYNC_TRY + 1))
  if COMPACT_VIEW=$("$BIN" query buyer_risk_profile '{"account_id":"*"}' --fields blocked,tier --budget 60 2>"$TMP_ERR"); then
    SYNC_TOKEN=$(bun -e 'console.log(process.argv[1].split("\n")[0].slice(1))' "$COMPACT_VIEW")
    if POLL_OUT=$("$BIN" query buyer_risk_profile '{"account_id":"*"}' --since "$SYNC_TOKEN" --fields blocked,tier --budget 60 2>"$TMP_ERR") && case "$POLL_OUT" in "="*) true ;; *) false ;; esac; then
      SYNC_OK=1
      break
    fi
  fi
  sleep 0.2
done
test "$SYNC_OK" -eq 1
expect_rc 4 E_HIDDEN_TARGET "$BIN" emit escrow_order:ord_999.checkout_submitted '{"order_id":"ord_999","buyer_account_id":"acct_9","buyer_email":"nine@acme.io","buyer_tax_ref":"TX-909","gross_cents":5000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":null}' --if-state "$SYNC_TOKEN" --format json
expect_rc 1 E_SCOPE_DENIED "$BIN" query buyer_risk_profile '{"account_id":"*"}' --scope-key tenant_other --format json
printf '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"query","arguments":{"view":"buyer_risk_profile","params":"{\"account_id\":\"*\"}","_sync":{"since":"%s","fields":["blocked","tier"],"budget":60}}}}\n' "$SYNC_TOKEN" >"$WORK/.mcp.in"
"$BIN" mcp <"$WORK/.mcp.in" >"$TMP_OUT"
bun -e 'const line=require("node:fs").readFileSync(process.argv[1],"utf8").trim().split("\n").pop(); const r=JSON.parse(line); if(r.error||String(r.result?._meta?.outcome??"").toLowerCase()!=="ok") process.exit(1);' "$TMP_OUT"
step thrash_cooldown
expect_rc 1 E_BANNED_FLAG "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --force --format json
export CAPCLI_PERMIT="$ROOT_TOKEN"
THRASH_JSON=$("$BIN" permit grant --principal agent --scope-key tenant_acme --turn-budget 50 --rights "emit:escrow_order.*" --format json)
THRASH_TOKEN=$(jget "$THRASH_JSON" token)
export CAPCLI_PERMIT="$THRASH_TOKEN"
THRASH_START=$(date +%s)
for N in 1 2 3 4; do expect_rc 1 E_PERMISSION_DENIED "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --format json; done
THRASH_ELAPSED=$(($(date +%s) - THRASH_START))
if [ "$THRASH_ELAPSED" -gt 50 ]; then
  export CAPCLI_PERMIT="$ROOT_TOKEN"
  THRASH_JSON=$("$BIN" permit grant --principal agent --scope-key tenant_acme --turn-budget 50 --rights "emit:escrow_order.*" --format json)
  THRASH_TOKEN=$(jget "$THRASH_JSON" token)
  export CAPCLI_PERMIT="$THRASH_TOKEN"
  for N in 1 2 3 4; do expect_rc 1 E_PERMISSION_DENIED "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --format json; done
fi
expect_rc 1 E_THRASH_COOLDOWN "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --format json
step backup_restore
export CAPCLI_PERMIT="$ROOT_TOKEN"
"$BIN" data blob get "$BLOB_SHA" --out "$WORK/restored.pdf" >/dev/null
cmp -s "$WORK/invoice_900.pdf" "$WORK/restored.pdf"
BACKUP_JSON=$("$BIN" data backup "$WORK/backups" --format json)
SNAP_ID=$(jget "$BACKUP_JSON" snapshot_id)
BACKUP_PATH=$(jget "$BACKUP_JSON" file_path)
"$BIN" down >/dev/null
wait_down
cp "$BACKUP_PATH" "$STATE_DIR/private/snapshots/$SNAP_ID.db"
"$BIN" data restore "$SNAP_ID" --confirm >/dev/null
step daemon_reup_revoke
"$BIN" up --env sim --webhook-addr 127.0.0.1:0 >"$DAEMON2_LOG" 2>&1 &
DAEMON_PID=$!
wait_up
"$BIN" permit revoke "$AGT_PERMIT" --dry-run >/dev/null
"$BIN" permit revoke "$AGT_PERMIT" --confirm >/dev/null
"$BIN" down >/dev/null
wait_down
step done
