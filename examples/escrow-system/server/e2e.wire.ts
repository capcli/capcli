import { createHmac } from "node:crypto";
import { copyFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createE2eHarness, isRecord, makeE2eWork } from "./e2e-harness.wire.js";

const h = createE2eHarness({ label: "escrow", example_dir: import.meta.dir, work_prefix: "capcli-escrow-e2e-" });
const scriptDir = h.script_dir;
const work = h.work;
const seedWork = makeE2eWork("capcli-escrow-seed-");
const stateDir = h.state_dir;
const daemonLog = h.daemon_log;
const daemon2Log = join(work, ".e2e.daemon2.log");

const webhookAddr = async (): Promise<string> => {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const match = readFileSync(daemonLog, "utf8").match(/^rpc="[^"]+" webhook="127\.0\.0\.1:([0-9]+)"$/m);
    const port = match?.[1];
    if (port !== undefined && Number(port) >= 1 && Number(port) <= 65_535) return `127.0.0.1:${port}`;
    if (Date.now() >= deadline) h.fail(`webhook addr not found in daemon ready log:\n${readFileSync(daemonLog, "utf8")}`);
    await h.sleep(100);
  }
};

const webhookPost = async (
  addr: string,
  opts: {
    readonly path?: string;
    readonly secret?: string;
    readonly offset_sec: number;
    readonly content_type?: string;
    readonly event_id?: string;
  },
): Promise<{ readonly status: number; readonly body: string }> => {
  const ts = Math.floor(Date.now() / 1000) + opts.offset_sec;
  const body = JSON.stringify({
    ...(opts.event_id === undefined ? {} : { id: opts.event_id }),
    created: ts,
    data: { object: { id: "pi_sim_100", amount_received: 150_000, metadata: { scope_key: "tenant_acme", order_id: "ord_900" } } },
  });
  const sig = createHmac("sha256", opts.secret ?? "whsec_xxx")
    .update(`${ts}.${body}`)
    .digest("hex");
  const res = await fetch(`http://${addr}${opts.path ?? "/webhooks/stripe"}`, {
    method: "POST",
    headers: { "content-type": opts.content_type ?? "application/json", "stripe-signature": `t=${ts},v1=${sig}` },
    body,
  });
  return { status: res.status, body: await res.text() };
};

const expectWebhookStatus = (got: number, want: number, label: string): void => {
  if (got !== want) h.fail(`webhook_ingress ${label}: want status ${want} got ${got}`);
};

const pollOrderStatus = async (orderId: string, want: string): Promise<void> => {
  const deadline = Date.now() + 30_000;
  let last = "<none>";
  for (;;) {
    const result = h.run(["inspect", `escrow_order:${orderId}`, "--format", "json"]);
    if (result.rc === 0) {
      last = String(h.jget(result.stdout, "items.0.json_state.status"));
      if (last === want) return;
    }
    if (Date.now() >= deadline) h.fail(`order ${orderId} status never became ${want} (last: ${last})`);
    await h.sleep(200);
  }
};

const main = async (): Promise<void> => {
  h.step("seed_verify");
  const seedState = join(seedWork, ".capcli");
  h.must(["init", "--seed"], { cwd: seedWork, state_dir: seedState, permit: "" });
  const seedPermit = readFileSync(join(seedState, "private", "keys", "root.key"), "utf8").trim();
  h.must(["verify"], { cwd: seedWork, state_dir: seedState, permit: seedPermit });

  h.step("copy_workspace");
  h.copyExample(["lib", "resources", "views", "cells", "scenarios"], ["system.manifest", "tsconfig.json"]);
  writeFileSync(join(work, "invoice_900.pdf"), "%PDF-1.4\n%mock\n");

  h.step("init_workspace");
  h.must(["init", "--env", "sim"]);
  copyFileSync(join(scriptDir, "instance.json"), join(stateDir, "private", "instance.json"));
  const rootPermit = h.rootPermit();
  h.must(["init", "--refresh-surface"]);
  h.must(["init", "worktree", "--slice", "escrow_order"]);

  h.step("cli_surface");
  const versionOut = h.must(["--version"]).trim();
  h.assert(/^capcli [0-9]+\.[0-9]+\.[0-9]+/.test(versionOut), `bad --version output: ${versionOut}`);
  h.expectRc(1, "E_CONTRACT_VIOLATION", ["frobnicate", "--format", "json"]);
  h.expectRc(1, "E_CONTRACT_VIOLATION", ["status", "--frobnicate", "--format", "json"]);
  h.expectRc(6, "E_NEEDS_INPUT", ["emit", "--format", "json"]);
  const human = h.run(["frobnicate", "--format", "human"]);
  h.assert(human.rc === 1, `human frobnicate rc=${human.rc}`);
  h.assert((human.stdout.split("\n")[0] ?? "").startsWith("! err=E_CONTRACT_VIOLATION"), "human error first line mismatch");
  h.assert(h.errorCodeOf(human.stderr) === "E_CONTRACT_VIOLATION", "human error stderr code mismatch");

  h.step("secrets");
  h.expectRc(6, "E_NEEDS_INPUT", ["permit", "secret", "set", "vault://stripe_sk", "--format", "json"]);
  h.must(["permit", "secret", "set", "vault://stripe_sk"], { input: "sk_live_xxx" });
  h.base_env["CAPCLI_SECRET_V2_7374726970655F7768736563"] = "whsec_xxx";
  h.base_env["CAPCLI_SECRET_V2_7374726970655F77687365635F6E657874"] = "whsec_next_xxx";
  h.base_env["CAPCLI_SECRET_V2_736C61636B5F626F745F746F6B656E"] = "xoxb_xxx";
  h.expectRc(5, "E_IO_UPSTREAM", ["permit", "secret", "reload", "--format", "json"]);

  const grantReject = (rights: string): void => {
    h.expectRc(1, "E_CONTRACT_VIOLATION", h.grantArgs({ principal: "agent", scope_key: "tenant_acme", turn_budget: 10, rights }));
  };
  h.step("grants_pre_apply_unknown_right");
  grantReject("emit:nosuch.msg");
  grantReject("emit:escrow_order.*");

  h.step("verify_before_grants");
  h.must(["verify"]);

  h.step("grants");
  grantReject("emit:nosuch.msg");
  const agentGrant = h.grant({
    principal: "agent",
    scope_key: "tenant_acme",
    turn_budget: 500,
    rights:
      "verify,apply,blob:put,emit:escrow_order.*,emit:buyer_profile.*,emit:ledger.commit,io:stripe.create_intent,view:drift,view:resource:stripe,view:escrow_order,view:subsequences,view:buyer_risk_profile,view:escrow_queue,view:risk_policy_current,view:inbox,view:dlq,view:quarantined,view:ambiguous,view:cell_state,view:turns",
  });
  const agentPermitId = agentGrant.permit_id;
  const agentPermit = agentGrant.token;
  h.grant({
    principal: "service",
    scope_key: "*",
    rights: "emit:escrow_order.stripe_webhook_captured",
    extra: ["--taint", "untrusted", "--webhook", "stripe"],
  });
  h.must(["permit", "list", "--format", "json"]);
  h.must(["permit", "inspect", agentPermitId, "--format", "json"]);
  h.expectRc(1, "E_CONTRACT_VIOLATION", h.grantArgs({ principal: "agent", scope_key: "tenant_acme", turn_budget: 10, rights: "*" }));
  h.expectRc(1, "E_CONTRACT_VIOLATION", h.grantArgs({ principal: "agent", scope_key: "tenant_acme", turn_budget: 10, rights: "" }));

  h.step("daemon_up");
  h.startDaemon(daemonLog, ["up", "--env", "sim", "--webhook-addr", "127.0.0.1:0"]);
  await h.waitUp(daemonLog);
  const addr = await webhookAddr();
  h.expectRc(1, "E_ENV_MISMATCH", ["status", "--env", "prod", "--format", "json"]);
  h.state.permit = agentPermit;

  h.step("status_checks");
  const statusJson = h.must(["status", "--format", "json"]);
  h.assert(Buffer.byteLength(statusJson) <= 16_384, "status json over 16384 bytes");
  h.assertField(statusJson, "can_invoke_now", "true");
  h.assert(Buffer.byteLength(h.must(["status"])) <= 800, "status over 800 bytes");
  h.assert(Buffer.byteLength(h.must(["status", "--caps"])) <= 600, "status --caps over 600 bytes");
  h.assert(statSync(join(work, "SKILL.md")).size <= 2_000, "SKILL.md over 2000 bytes");
  h.must(["status", "--drift", "--format", "json"]);
  h.must(["query", "subsequences", "--format", "json"]);

  h.step("limit_validation");
  h.expectReject(["query", "escrow_queue", '{"limit":201}', "--format", "json"]);
  h.expectReject(["query", "escrow_queue", '{"limit":0}', "--format", "json"]);
  h.expectReject(["inspect", "escrow_order", "--turns", "--limit", "201", "--format", "json"]);

  h.step("verify_bundle");
  h.must(["verify", "--contracts-only"]);
  h.must(["verify", "--fast", "--slice", "escrow_order"]);
  h.must(["verify", "--slice", "escrow_order"]);
  h.must(["verify", "--bundle-out", join(work, "dist-bundle")]);

  h.step("apply_gate");
  const applyGate = h.expectRc(6, "E_APPROVAL_REQUIRED", [
    "apply",
    "--env",
    "sim",
    "--intent",
    "cutover v2 escrow saga",
    "--format",
    "json",
  ]);
  const pendingId = h.jstr(applyGate.stdout, "op_id");
  h.state.permit = rootPermit;
  h.must(["status", "--attention"]);
  h.must(["inspect", "pending_applies", "--format", "json"]);
  h.must(["apply", "--stage", "--intent", "stage v2 escrow saga", "--format", "json"]);
  h.must(["apply", "--approve", pendingId, "--format", "json"]);
  h.state.permit = agentPermit;

  h.step("io_probe_blob");
  h.must([
    "emit",
    "io.stripe.create_intent",
    '{"amount":150000,"currency":"USD"}',
    "--corr",
    "corr_probe_1",
    "--intent",
    "probe stripe intent",
  ]);
  const blobJson = h.must(["data", "blob", "put", "./invoice_900.pdf", "--mime", "application/pdf", "--format", "json"]);
  const blobSha = h.jstr(blobJson, "sha256");

  h.step("buyer_upsert_wait_settled");
  const buyerJson = h.must([
    "emit",
    "buyer_profile:acct_1.upsert",
    '{"account_id":"acct_1","blocked":false,"manual_review":false,"tier":"vip"}',
    "--wait",
    "--format",
    "json",
  ]);
  h.assertField(buyerJson, "wait_status", "settled");
  h.assertField(buyerJson, "deduplicated", "false");
  h.must(["inspect", "escrow_order", "--format", "json"]);
  h.must(["emit", "escrow_order:ord_900", "--fixture", "high_value_parks_at_approval_gate", "--dry-run", "--format", "json"]);

  h.step("checkout_wait_parked");
  const checkoutPayload =
    '{"order_id":"ord_900","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-900","gross_cents":150000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":"@blob:./invoice_900.pdf"}';
  const checkout = h.expectRc(6, "E_WAIT_PARKED", [
    "emit",
    "escrow_order:ord_900.checkout_submitted",
    checkoutPayload,
    "--dedup-key",
    "ck_900",
    "--corr",
    "corr_900",
    "--wait",
    "--format",
    "json",
  ]);
  h.assertParked(checkout.stdout);
  h.assertField(checkout.stdout, "deduplicated", "false");
  h.must(["init", "scaffold", "--from-corr", "corr_900", "--to-mock"]);
  h.must(["init", "scaffold", "--from-corr", "corr_900", "--to-fixture"]);

  h.step("checkout_dedup");
  const dedupJson = h.must([
    "emit",
    "escrow_order:ord_900.checkout_submitted",
    checkoutPayload,
    "--dedup-key",
    "ck_900",
    "--format",
    "json",
  ]);
  h.assertField(dedupJson, "state_modified", "false");
  h.assertField(dedupJson, "deduplicated", "true");
  h.must(["inspect", "corr_900", "--format", "json"]);
  h.must(["inspect", "resource:stripe", "--format", "json"]);
  h.must(["inspect", "view:buyer_risk_profile", "--format", "json"]);
  h.must(["inspect", "escrow_order", "--turns", "--within", "1h", "--format", "json"]);
  h.must(["inspect", "quarantined", "--format", "json"]);
  h.must(["inspect", "ambiguous", "--format", "json"]);

  h.step("ledger_dlq_wait_dead_lettered");
  const dlqEmit = h.expectRc(1, "E_CONTRACT_VIOLATION", [
    "emit",
    "ledger:ord_dlq.commit",
    '{"order_id":"ord_dlq","settled_cents":100}',
    "--wait",
    "--format",
    "json",
  ]);
  h.assertField(dlqEmit.stdout, "wait_status", "dead_lettered");
  h.assertJsonContains(dlqEmit.stdout, "reason", "ledger_not_reserved");
  const dlqSig = h.jstr(h.must(["inspect", "dlq", "--format", "json"]), "items.0.id");
  h.state.permit = rootPermit;

  h.step("dlq_replay");
  h.must(["emit", "--replay-dlq", dlqSig, "--dry-run"]);
  h.must(["emit", "--replay-dlq", dlqSig, "--confirm"]);
  h.state.permit = agentPermit;

  h.step("webhook_ingress");
  expectWebhookStatus((await webhookPost(addr, { offset_sec: 0 })).status, 202, "valid");
  expectWebhookStatus((await webhookPost(addr, { secret: "whsec_wrong", offset_sec: 0 })).status, 401, "wrong_secret");
  expectWebhookStatus((await webhookPost(addr, { offset_sec: -3_600 })).status, 401, "stale_hour");
  expectWebhookStatus((await webhookPost(addr, { path: "/webhook/stripe", offset_sec: 0 })).status, 404, "wrong_path");
  const whFirst = await webhookPost(addr, { offset_sec: 0, content_type: "application/json", event_id: "evt_e2e_dedup" });
  const whSecond = await webhookPost(addr, { offset_sec: 0, content_type: "application/json", event_id: "evt_e2e_dedup" });
  expectWebhookStatus(whFirst.status, 202, "dedup_first");
  expectWebhookStatus(whSecond.status, 202, "dedup_second");
  h.assert(h.jstr(whFirst.body, "signal_id") === h.jstr(whSecond.body, "signal_id"), "webhook dedup signal_id mismatch");
  h.assertField(whFirst.body, "deduplicated", "false");
  h.assertField(whSecond.body, "deduplicated", "true");
  expectWebhookStatus(
    (await webhookPost(addr, { offset_sec: 0, content_type: "text/plain", event_id: "evt_e2e_ctype" })).status,
    415,
    "content_type",
  );
  expectWebhookStatus(
    (await webhookPost(addr, { offset_sec: -298, content_type: "application/json", event_id: "evt_e2e_ts_past" })).status,
    202,
    "ts_past_inside_tolerance",
  );
  expectWebhookStatus(
    (await webhookPost(addr, { offset_sec: 299, content_type: "application/json", event_id: "evt_e2e_ts_future" })).status,
    202,
    "ts_future_inside_tolerance",
  );
  expectWebhookStatus(
    (await webhookPost(addr, { offset_sec: -301, content_type: "application/json", event_id: "evt_e2e_ts_stale" })).status,
    401,
    "ts_past_outside_tolerance",
  );
  expectWebhookStatus(
    (await webhookPost(addr, { offset_sec: 302, content_type: "application/json", event_id: "evt_e2e_ts_ahead" })).status,
    401,
    "ts_future_outside_tolerance",
  );

  h.step("approval_gate_poll");
  const gateDeadline = Date.now() + 30_000;
  let gateId = "";
  let epochPre = "";
  while (gateId === "") {
    const orderJson = h.must(["inspect", "escrow_order:ord_900", "--format", "json"]);
    const gate = h.jget(orderJson, "items.0.json_state.approval_gate");
    if (isRecord(gate) && typeof gate["gate_id"] === "string") {
      gateId = gate["gate_id"];
      epochPre = String(h.jget(orderJson, "items.0.state_epoch"));
    } else if (Date.now() >= gateDeadline) {
      h.fail("approval_gate never appeared for ord_900");
    } else {
      await h.sleep(200);
    }
  }

  h.step("approve_wait_settled");
  const approveJson = h.must(
    ["permit", "approve", gateId, "--note", "verified wire", "--scope-key", "tenant_acme", "--wait", "--format", "json"],
    { permit: rootPermit },
  );
  h.assertField(approveJson, "wait_status", "settled");
  await pollOrderStatus("ord_900", "captured");
  h.must(["status", "--receipt"]);
  h.expectRc(
    4,
    "E_STALE_FENCE",
    [
      "emit",
      "escrow_order:ord_900.steward_approved",
      `{"gate_id":"${gateId}","decision":"approve"}`,
      "--expected-epoch",
      epochPre,
      "--format",
      "json",
    ],
    { permit: rootPermit },
  );

  h.step("risk_policy");
  h.state.permit = rootPermit;
  const policyAgentPermit = h.grant({
    principal: "agent",
    scope_key: "tenant_acme",
    turn_budget: 50,
    rights: "emit:risk_policy.*,view:risk_policy_current",
  }).token;
  const stewardPermit = h.grant({
    principal: "human",
    scope_key: "tenant_acme",
    turn_budget: 50,
    rights: "approve:escrow.policy,view:risk_policy_current",
  }).token;
  const policyDenied = h.expectRc(
    1,
    "E_PERMISSION_DENIED",
    ["emit", "risk_policy.configure", '{"high_value_cents":50000,"freeze_captures":false}', "--format", "json"],
    { permit: policyAgentPermit },
  );
  h.assertJsonContains(policyDenied.stdout, "message", "approve:escrow.policy");
  const policyJson = h.must(
    ["emit", "risk_policy.configure", '{"high_value_cents":50000,"freeze_captures":false}', "--wait", "--format", "json"],
    {
      permit: stewardPermit,
    },
  );
  h.assertField(policyJson, "wait_status", "settled");
  let policyView = h.must(["query", "risk_policy_current", '{"limit":10}', "--format", "json"], { permit: stewardPermit });
  h.assertField(policyView, "items.0.high_value_cents", "50000");
  h.assertField(policyView, "items.0.freeze_captures", "0");
  const policyResetJson = h.must(["emit", "risk_policy.reset", "{}", "--wait", "--format", "json"], { permit: stewardPermit });
  h.assertField(policyResetJson, "wait_status", "settled");
  policyView = h.must(["query", "risk_policy_current", '{"limit":10}', "--format", "json"], { permit: stewardPermit });
  const policyItems = h.jget(policyView, "items");
  h.assert(Array.isArray(policyItems) && policyItems.length === 0, `risk_policy_current not empty after reset: ${policyView}`);

  const fraudArgs = (orderId: string): readonly string[] => [
    "emit",
    `escrow_order:${orderId}.fraud_flagged`,
    JSON.stringify({ order_id: orderId, reason: "chargeback" }),
    "--scope-key",
    "tenant_acme",
    "--wait",
    "--format",
    "json",
  ];
  const fraudEmit = (orderId: string): string => h.must(fraudArgs(orderId), { permit: rootPermit });
  const fraudEmitReject = (orderId: string) => h.expectRc(1, "E_CONTRACT_VIOLATION", fraudArgs(orderId), { permit: rootPermit });
  h.step("fraud_direct_message");
  h.state.permit = agentPermit;
  const fraudCheckoutJson = h.must([
    "emit",
    "escrow_order:ord_fraud_900.checkout_submitted",
    '{"order_id":"ord_fraud_900","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-901","gross_cents":25000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":null}',
    "--dedup-key",
    "ck_fraud_900",
    "--corr",
    "corr_fraud_900",
    "--wait",
    "--format",
    "json",
  ]);
  h.assertField(fraudCheckoutJson, "wait_status", "settled");
  await pollOrderStatus("ord_fraud_900", "captured");
  const fraudJson = fraudEmit("ord_fraud_900");
  h.assertField(fraudJson, "wait_status", "settled");
  await pollOrderStatus("ord_fraud_900", "disputed");
  const ledgerJson = h.must(["inspect", "ledger:ord_fraud_900", "--format", "json"]);
  h.assert(String(h.jget(ledgerJson, "items.0.json_state.status")) === "refunded", "ledger ord_fraud_900 not refunded");
  const topicFraud = h.expectRc(
    1,
    "E_CONTRACT_VIOLATION",
    ["emit", "topic.fraud_flagged", '{"order_id":"ord_fraud_900","reason":"chargeback"}', "--format", "json"],
    { permit: rootPermit },
  );
  h.assert(String(h.jget(topicFraud.stdout, "message")).toLowerCase().includes("internal"), "topic.fraud_flagged message missing internal");
  const ghostFraud = fraudEmitReject("ord_ghost_404");
  h.assertField(ghostFraud.stdout, "wait_status", "dead_lettered");
  h.assertJsonContains(ghostFraud.stdout, "reason", "unknown_order");
  const doubleFraud = fraudEmitReject("ord_fraud_900");
  h.assertField(doubleFraud.stdout, "wait_status", "dead_lettered");
  h.assertJsonContains(doubleFraud.stdout, "reason", "already_disputed");

  h.step("budget_and_input_law");
  h.state.permit = rootPermit;
  const budgetPermit = h.grant({ principal: "agent", scope_key: "tenant_acme", turn_budget: 1, rights: "emit:escrow_order.*" }).token;
  const budgetCheckoutJson = h.must(
    [
      "emit",
      "escrow_order:ord_budget_1.checkout_submitted",
      '{"order_id":"ord_budget_1","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-B1","gross_cents":25000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":null}',
      "--wait",
      "--format",
      "json",
    ],
    { permit: budgetPermit },
  );
  h.assertField(budgetCheckoutJson, "wait_status", "settled");
  h.state.permit = agentPermit;
  await pollOrderStatus("ord_budget_1", "captured");
  const badMerchant = h.expectRc(1, "E_CONTRACT_VIOLATION", [
    "emit",
    "escrow_order:ord_bad_merchant.checkout_submitted",
    '{"order_id":"ord_bad_merchant","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-B2","gross_cents":25000,"merchants":[{"merchant_id":"","bps":10000}],"invoice_pdf_blob":null}',
    "--wait",
    "--format",
    "json",
  ]);
  h.assertJsonContains(badMerchant.stdout, "reason", "invalid_checkout_amounts");
  const dupMerchant = h.expectRc(1, "E_CONTRACT_VIOLATION", [
    "emit",
    "escrow_order:ord_dup_merchant.checkout_submitted",
    '{"order_id":"ord_dup_merchant","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-B3","gross_cents":25000,"merchants":[{"merchant_id":"m_1","bps":5000},{"merchant_id":"m_1","bps":5000}],"invoice_pdf_blob":null}',
    "--wait",
    "--format",
    "json",
  ]);
  h.assertJsonContains(dupMerchant.stdout, "reason", "invalid_checkout_amounts");
  const zeroBps = h.expectRc(1, "E_CONTRACT_VIOLATION", [
    "emit",
    "escrow_order:ord_zero_bps.checkout_submitted",
    '{"order_id":"ord_zero_bps","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-B4","gross_cents":25000,"merchants":[{"merchant_id":"m_1","bps":10000},{"merchant_id":"m_2","bps":0}],"invoice_pdf_blob":null}',
    "--wait",
    "--format",
    "json",
  ]);
  h.assertJsonContains(zeroBps.stdout, "reason", "invalid_checkout_amounts");
  h.expectRc(1, "E_CONTRACT_VIOLATION", [
    "emit",
    "escrow_order:ord_nul_email.checkout_submitted",
    '{"order_id":"ord_nul_email","buyer_account_id":"acct_1","buyer_email":"alice\\u0000@acme.io","buyer_tax_ref":"TX-B5","gross_cents":25000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":null}',
    "--wait",
    "--format",
    "json",
  ]);
  h.expectRc(1, "E_CONTRACT_VIOLATION", [
    "emit",
    "escrow_order:ord/bad.checkout_submitted",
    '{"order_id":"ord/bad","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-B6","gross_cents":25000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":null}',
    "--wait",
    "--format",
    "json",
  ]);

  h.step("query_sync_poll");
  h.must(["query", "escrow_queue", '{"limit":10}', "--format", "json"]);
  let syncOk = false;
  let syncTok = "";
  for (let attempt = 0; attempt < 5 && !syncOk; attempt += 1) {
    const compact = h.run(["query", "buyer_risk_profile", '{"account_id":"*"}', "--fields", "blocked,tier", "--budget", "60"]);
    if (compact.rc === 0) {
      const header = compact.stdout.trim().split(/\s+/)[0] ?? "";
      for (const candidate of [header, header.replace(/^@/, "")]) {
        const poll = h.run([
          "query",
          "buyer_risk_profile",
          '{"account_id":"*"}',
          "--since",
          candidate,
          "--fields",
          "blocked,tier",
          "--budget",
          "60",
        ]);
        if (poll.rc === 0 && poll.stdout.startsWith("=")) {
          syncTok = candidate;
          syncOk = true;
          break;
        }
      }
    }
    if (!syncOk) await h.sleep(200);
  }
  h.assert(syncOk, "query sync poll never returned unchanged marker");
  h.expectRc(4, "E_HIDDEN_TARGET", [
    "emit",
    "escrow_order:ord_999.checkout_submitted",
    '{"order_id":"ord_999","buyer_account_id":"acct_9","buyer_email":"nine@acme.io","buyer_tax_ref":"TX-909","gross_cents":5000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":null}',
    "--if-state",
    syncTok,
    "--format",
    "json",
  ]);
  h.expectRc(1, "E_SCOPE_DENIED", ["query", "buyer_risk_profile", '{"account_id":"*"}', "--scope-key", "tenant_other", "--format", "json"]);
  const mcpInput = `${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "query",
      arguments: {
        view: "buyer_risk_profile",
        params: '{"account_id":"*"}',
        _sync: { since: syncTok, fields: ["blocked", "tier"], budget: 60 },
      },
    },
  })}\n`;
  const mcpOut = h.must(["mcp"], { input: mcpInput });
  const mcpLine = mcpOut.trim().split("\n").pop() ?? "";
  const mcpParsed = h.parseJson(mcpLine);
  h.assert(isRecord(mcpParsed) && mcpParsed["error"] === undefined, `mcp query error: ${mcpLine}`);
  const mcpResult = isRecord(mcpParsed) ? mcpParsed["result"] : undefined;
  const mcpMeta = isRecord(mcpResult) ? mcpResult["_meta"] : undefined;
  const mcpOutcome = isRecord(mcpMeta) ? String(mcpMeta["outcome"] ?? "") : "";
  h.assert(mcpOutcome.toLowerCase() === "ok", `mcp outcome not ok: ${mcpLine}`);

  h.step("thrash_cooldown");
  const stewardApproveArgs = ["emit", "escrow_order:ord_900.steward_approved", '{"gate_id":"x","decision":"approve"}', "--format", "json"];
  h.expectRc(1, "E_BANNED_FLAG", [
    "emit",
    "escrow_order:ord_900.steward_approved",
    '{"gate_id":"x","decision":"approve"}',
    "--force",
    "--format",
    "json",
  ]);
  h.state.permit = rootPermit;
  const grantThrash = (): string =>
    h.grant({ principal: "agent", scope_key: "tenant_acme", turn_budget: 50, rights: "emit:escrow_order.*" }).token;
  h.state.permit = grantThrash();
  const thrashStart = Date.now();
  for (let n = 0; n < 4; n += 1) h.expectRc(1, "E_PERMISSION_DENIED", stewardApproveArgs);
  if (Date.now() - thrashStart > 50_000) {
    h.state.permit = rootPermit;
    h.state.permit = grantThrash();
    for (let n = 0; n < 4; n += 1)
      h.expectRc(1, "E_PERMISSION_DENIED", [
        "emit",
        "escrow_order:ord_900.steward_approved",
        '{"gate_id":"x","decision":"approve"}',
        "--format",
        "json",
      ]);
  }
  h.expectRc(1, "E_THRASH_COOLDOWN", stewardApproveArgs);

  h.step("backup_restore");
  h.state.permit = rootPermit;
  h.must(["data", "blob", "get", blobSha, "--out", join(work, "restored.pdf")]);
  h.assert(readFileSync(join(work, "invoice_900.pdf")).equals(readFileSync(join(work, "restored.pdf"))), "restored blob bytes differ");
  const backupJson = h.must(["data", "backup", join(work, "backups"), "--format", "json"]);
  const snapshotId = h.jstr(backupJson, "snapshot_id");
  const backupPath = resolve(work, h.jstr(backupJson, "file_path"));
  h.must(["down"]);
  await h.waitDown();
  copyFileSync(backupPath, join(stateDir, "private", "snapshots", `${snapshotId}.db`));
  h.must(["data", "restore", snapshotId, "--confirm"]);

  h.step("daemon_reup_revoke");
  h.startDaemon(daemon2Log, ["up", "--env", "sim", "--webhook-addr", "127.0.0.1:0"]);
  await h.waitUp(daemon2Log);
  h.must(["permit", "revoke", agentPermitId, "--dry-run"]);
  h.must(["permit", "revoke", agentPermitId, "--confirm"]);
  h.must(["down"]);
  await h.waitDown();

  h.step("done");
};

await h.finish(main, [daemonLog, daemon2Log], [seedWork]);
