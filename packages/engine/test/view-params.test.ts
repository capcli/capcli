import { describe, expect, test } from "bun:test";
import { DiagCode } from "@capcli/protocol";
import { normalizeIoReplyCore } from "../src/io.core.js";
import { bindViewScopeParamsCore, buildViewPaginationCore, convertViewRowTypesCore } from "../src/view.core.js";

const declared = [{ name: "account_id", type: "string" as const, optional: true }];

describe("strict view param binding (11e runtime)", () => {
  test("declared optional param binds; omitted optional defaults null only when declared optional", () => {
    expect(bindViewScopeParamsCore({ account_id: "acct_1" }, "tenant", ["account_id"], declared, "risk")).toEqual({
      account_id: "acct_1",
      scope_key: "tenant",
    });
    expect(bindViewScopeParamsCore({}, "tenant", ["account_id"], declared, "risk")).toEqual({
      account_id: null,
      scope_key: "tenant",
    });
  });

  test("unknown param typo throws instead of silently widening", () => {
    expect(() => bindViewScopeParamsCore({ account_idX: "acct_1" }, "tenant", ["account_id"], declared, "risk")).toThrow(
      "view risk unknown param account_idX",
    );
  });

  test("wrong param type throws", () => {
    expect(() => bindViewScopeParamsCore({ account_id: 7 }, "tenant", ["account_id"], declared, "risk")).toThrow(
      "view risk param account_id must be string",
    );
  });

  test("missing required param throws", () => {
    const required = [{ name: "account_id", type: "string" as const, optional: false }];
    expect(() => bindViewScopeParamsCore({}, "tenant", [], required, "risk")).toThrow("view risk missing required param account_id");
  });

  test("reserved params still allowed", () => {
    expect(bindViewScopeParamsCore({ limit: 10 }, "tenant", ["account_id"], declared, "risk")).toEqual({
      account_id: null,
      limit: 10,
      scope_key: "tenant",
    });
  });
});

describe("view row boolean conversion", () => {
  test("boolean columns convert 0/1, int columns stay numeric", () => {
    const rows = convertViewRowTypesCore(
      [{ blocked: 1, freeze_captures: 0 }],
      [
        { name: "blocked", type: "boolean", field_class: "semantic" },
        { name: "freeze_captures", type: "int", field_class: "semantic" },
      ],
    );
    expect(rows).toEqual([{ blocked: true, freeze_captures: 0 }]);
  });
});

describe("io reply normalization", () => {
  test("failure reply strips data, success strips error_code", () => {
    expect(normalizeIoReplyCore(false, { id: "x" }, DiagCode.E_IO_UPSTREAM)).toEqual({
      ok: false,
      error_code: DiagCode.E_IO_UPSTREAM,
    });
    expect(normalizeIoReplyCore(true, { id: "x" }, DiagCode.E_IO_UPSTREAM)).toEqual({
      ok: true,
      data: { id: "x" },
    });
  });
});

describe("view pagination cursor", () => {
  test("priority views emit composite next_cursor; plain views emit key cursor", () => {
    const rows = [
      { order_id: "ord_a", risk_rank: 2 },
      { order_id: "ord_b", risk_rank: 1 },
    ];
    expect(buildViewPaginationCore(rows, 1, "order_id", "risk_rank").pagination).toEqual({
      has_more: true,
      next_cursor: "2:ord_a",
    });
    expect(buildViewPaginationCore(rows, 1, "order_id").pagination).toEqual({ has_more: true, next_cursor: "ord_a" });
    expect(buildViewPaginationCore(rows, 2, "order_id", "risk_rank").pagination).toEqual({
      has_more: false,
      next_cursor: null,
    });
  });
});
