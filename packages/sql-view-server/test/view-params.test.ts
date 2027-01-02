import { describe, expect, test } from "bun:test";
import { bindViewScopeParamsCore, buildViewPaginationCore, convertViewRowTypesCore, positionalizeViewSqlCore } from "../src/view.wire.js";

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

describe("scope_key isolation and positional binds", () => {
  test("caller scope_key param is unconditionally overwritten", () => {
    expect(bindViewScopeParamsCore({ scope_key: "other", account_id: "acct_1" }, "tenant", [], declared, "risk")).toEqual({
      scope_key: "tenant",
      account_id: "acct_1",
    });
  });

  test("limit binds limit + 1, params lowercased, literals and comments untouched", () => {
    const positional = positionalizeViewSqlCore(
      "SELECT ':scope_key' AS lit, id FROM cells WHERE scope_key = :SCOPE_KEY AND id > :cursor -- :limit\nLIMIT :limit",
      { scope_key: "tenant" },
      10,
      "ord_1",
    );
    expect(positional.sql).toBe("SELECT ':scope_key' AS lit, id FROM cells WHERE scope_key = ? AND id > ? -- :limit\nLIMIT ?");
    expect(positional.binds).toEqual(["tenant", "ord_1", 11]);
  });
});
