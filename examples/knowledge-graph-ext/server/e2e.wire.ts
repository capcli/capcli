import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createE2eHarness, isRecord, makeE2eWork } from "../../escrow-system/server/e2e-harness.wire.js";

const h = createE2eHarness({ label: "knowledge-graph", example_dir: import.meta.dir, work_prefix: "capcli-graph-e2e-" });
const scriptDir = h.script_dir;
const work = h.work;
const binWork = makeE2eWork("capcli-graph-bin-");
const stateDir = h.state_dir;
const daemonLog = h.daemon_log;

const main = async (): Promise<void> => {
  h.copyExample(["cells", "contracts", "views", "scenarios"], ["system.manifest", "tsconfig.json", "contracts.d.ts", "SKILL.md"]);

  const graphBin = join(binWork, "graph-server.js");
  const build = spawnSync(
    process.execPath,
    ["build", join(scriptDir, "server", "graph-server.wire.ts"), "--target", "bun", "--outfile", graphBin],
    {
      cwd: work,
      encoding: "utf8",
      env: h.base_env,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (build.status !== 0) h.fail(`graph-server bundle exited ${build.status ?? 1}: ${build.stdout ?? ""} ${build.stderr ?? ""}`);
  const graphSha = createHash("sha256").update(readFileSync(graphBin)).digest("hex");

  h.must(["init", "--env", "sim"]);
  h.copyExample([], ["system.manifest", "contracts.d.ts", "SKILL.md"]);
  const instance = h.parseJson(readFileSync(join(scriptDir, "instance.json"), "utf8"));
  if (!isRecord(instance) || !Array.isArray(instance["servers"]) || !isRecord(instance["servers"][0]))
    h.fail("instance.json servers[0] missing");
  const instanceRec: Readonly<Record<string, unknown>> = isRecord(instance) ? instance : {};
  const servers = Array.isArray(instanceRec["servers"]) ? instanceRec["servers"] : [];
  const server0: Readonly<Record<string, unknown>> = isRecord(servers[0]) ? servers[0] : {};
  const instanceOut = {
    ...instanceRec,
    servers: [{ ...server0, bin: graphBin, bin_sha256: graphSha }],
  };
  writeFileSync(join(stateDir, "private", "instance.json"), `${JSON.stringify(instanceOut, null, 2)}\n`);

  h.rootPermit();
  h.must(["init", "--refresh-surface"]);
  h.assert(statSync(join(work, "SKILL.md")).size <= 2_000, "SKILL.md over 2000 bytes");

  h.must(["verify"]);
  h.must(["apply", "--env", "sim", "--intent", "boot knowledge graph microkernel"]);

  const agentPermit = h.grant({
    principal: "agent",
    scope_key: "tenant_acme",
    turn_budget: 500,
    rights: "emit:schema_def.*,emit:item.upsert,view:item_list,view:graph.impact",
  }).token;
  const extPermit = h.grant({
    principal: "service",
    scope_key: "tenant_acme",
    turn_budget: 500,
    rights: "emit:item.ingest_untrusted,emit:item.ext_patch",
    extra: ["--taint", "untrusted"],
  }).token;

  h.startDaemon(daemonLog, ["up", "--env", "sim"]);
  await h.waitUp(daemonLog);

  h.must(["emit", "schema_def:note.define", '{"kind":"note","fields":[{"name":"priority","type":"number","required":true}]}', "--wait"], {
    permit: agentPermit,
  });
  h.must(["emit", "item:n1.upsert", '{"id":"n1","kind":"note","title":"Root","links":["n2"],"props":{"priority":1}}', "--wait"], {
    permit: agentPermit,
  });
  h.must(
    ["emit", "item:n2.ingest_untrusted", '{"id":"n2","kind":"note","title":"Untrusted","links":["n3"],"props":{"priority":2}}', "--wait"],
    { permit: extPermit },
  );
  h.must(["emit", "item:n3.upsert", '{"id":"n3","kind":"note","title":"Leaf","links":[],"props":{"priority":3}}', "--wait"], {
    permit: agentPermit,
  });

  const impact = h.parseJson(h.must(["query", "graph.impact", '{"root":"n1","max_depth":4}', "--format", "json"], { permit: agentPermit }));
  const impactData = isRecord(impact) && isRecord(impact["data"]) ? impact["data"] : impact;
  const impactItems = isRecord(impactData) ? impactData["items"] : undefined;
  const impactTaint = isRecord(impactData) ? (impactData["taint"] ?? (isRecord(impact) ? impact["taint"] : undefined)) : undefined;
  const impactSha = isRecord(impactData)
    ? (impactData["result_sha256"] ?? (isRecord(impact) ? impact["result_sha256"] : undefined))
    : undefined;
  h.assert(Array.isArray(impactItems) && impactItems.length === 3, `graph.impact expected 3 items: ${JSON.stringify(impact)}`);
  h.assert(impactTaint === "untrusted", `graph.impact expected untrusted taint: ${JSON.stringify(impact)}`);
  h.assert(typeof impactSha === "string" && impactSha.length > 0, `graph.impact missing result_sha256: ${JSON.stringify(impact)}`);

  if (process.platform === "win32") {
    spawnSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        "Get-CimInstance Win32_Process -Filter \"CommandLine like '%graph-server.js%'\" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }",
      ],
      { encoding: "utf8" },
    );
  } else {
    spawnSync("pkill", ["-9", "-f", graphBin], { encoding: "utf8" });
  }
  const outageDeadline = Date.now() + 10_000;
  for (;;) {
    const outage = h.run(["query", "graph.impact", '{"root":"n4"}', "--format", "json"], { permit: agentPermit });
    if (outage.rc === 5 && (outage.stdout.includes("E_IO_UPSTREAM") || outage.stderr.includes("E_IO_UPSTREAM"))) break;
    if (Date.now() >= outageDeadline)
      h.fail(`graph.impact during outage never returned rc=5 E_IO_UPSTREAM (last rc=${outage.rc}): ${outage.stdout} ${outage.stderr}`);
    await h.sleep(50);
  }
  h.must(["emit", "item:n4.upsert", '{"id":"n4","kind":"note","title":"DuringOutage","links":[],"props":{"priority":4}}', "--wait"], {
    permit: agentPermit,
  });

  let repaired = false;
  for (let attempt = 0; attempt < 100 && !repaired; attempt += 1) {
    repaired = h.run(["data", "repair", "graph", "--confirm"]).rc === 0;
    if (!repaired) await h.sleep(200);
  }
  h.assert(repaired, "data repair graph never succeeded");
  const afterRepair = h.parseJson(h.must(["query", "graph.impact", '{"root":"n4"}', "--format", "json"], { permit: agentPermit }));
  const repairData = isRecord(afterRepair) && isRecord(afterRepair["data"]) ? afterRepair["data"] : afterRepair;
  const repairItems = isRecord(repairData) ? repairData["items"] : undefined;
  const repairTaint = isRecord(repairData)
    ? (repairData["taint"] ?? (isRecord(afterRepair) ? afterRepair["taint"] : undefined))
    : undefined;
  const repairFirst = Array.isArray(repairItems) && isRecord(repairItems[0]) ? repairItems[0] : undefined;
  h.assert(
    Array.isArray(repairItems) && repairItems.length === 1 && repairFirst?.["id"] === "n4",
    `graph.impact after repair mismatch: ${JSON.stringify(afterRepair)}`,
  );
  h.assert(repairTaint === "clean", `graph.impact after repair expected clean taint: ${JSON.stringify(afterRepair)}`);

  h.assert(!existsSync(join(stateDir, "private", "servers", "graph", "capcli.db")), "graph server data dir contains capcli.db");
  h.assert(!existsSync(join(stateDir, "private", "servers", "graph", "vault.key")), "graph server data dir contains vault.key");

  h.must(["down"]);
  await h.waitDown();
};

await h.finish(main, [daemonLog], [binWork]);
