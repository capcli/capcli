import { describe, expect, test } from "bun:test";
import { checkCellAstPurityCore } from "../src/ast-purity.core.js";

const msgsOf = (diags: readonly { readonly remedy: string }[]): readonly string[] => diags.map((d) => d.remedy);
const contains = (msgs: readonly string[], needle: string): boolean => msgs.some((m) => m.includes(needle));

describe("ast purity: namespace member bans", () => {
  test("direct Math.random() is flagged", () => {
    const diags = checkCellAstPurityCore("cells/order.ts", "const x = Math.random();\nexport default x;\n");
    expect(contains(msgsOf(diags), "Math.random")).toBeTrue();
  });

  test('element access Math["random"]() is flagged', () => {
    const diags = checkCellAstPurityCore("cells/order.ts", 'const x = Math["random"]();\nexport default x;\n');
    expect(contains(msgsOf(diags), "Math.random forbidden")).toBeTrue();
  });

  test("aliased namespace (const M = Math; M.random()) is flagged", () => {
    const diags = checkCellAstPurityCore("cells/order.ts", "const M = Math;\nconst x = M.random();\nexport default x;\n");
    expect(contains(msgsOf(diags), "Math.random forbidden")).toBeTrue();
  });

  test("multi-hop alias (const A = Math; const B = A; B.random()) is flagged", () => {
    const diags = checkCellAstPurityCore("cells/order.ts", "const A = Math;\nconst B = A;\nconst x = B.random();\nexport default x;\n");
    expect(contains(msgsOf(diags), "Math.random forbidden")).toBeTrue();
  });

  test("destructured namespace member (const { random } = Math) is flagged", () => {
    const diags = checkCellAstPurityCore("cells/order.ts", "const { random } = Math;\nconst x = random();\nexport default x;\n");
    expect(contains(msgsOf(diags), "Math.random forbidden")).toBeTrue();
  });

  test('Object["setPrototypeOf"] is flagged', () => {
    const diags = checkCellAstPurityCore(
      "cells/order.ts",
      'const f = (a: object, b: object) => Object["setPrototypeOf"](a, b);\nexport default f;\n',
    );
    expect(contains(msgsOf(diags), "Object.setPrototypeOf forbidden")).toBeTrue();
  });

  test("bans apply to lib/ sources too", () => {
    const diags = checkCellAstPurityCore("lib/helpers.ts", "export const x = Math.random();\n");
    expect(contains(msgsOf(diags), "Math.random")).toBeTrue();
  });
});

describe("ast purity: prototype pollution literals", () => {
  test("__proto__ key in object literal is flagged", () => {
    const diags = checkCellAstPurityCore("cells/order.ts", "const o = { __proto__: 1, a: 2 };\nexport default o;\n");
    expect(contains(msgsOf(diags), "__proto__ key forbidden")).toBeTrue();
  });

  test('computed ["__proto__"] key is flagged', () => {
    const diags = checkCellAstPurityCore("cells/order.ts", 'const o = { ["__proto__"]: 1, a: 2 };\nexport default o;\n');
    expect(contains(msgsOf(diags), '["__proto__"] key forbidden')).toBeTrue();
  });
});

describe("ast purity: top-level mutable containers", () => {
  test("const cache = {} is flagged", () => {
    const diags = checkCellAstPurityCore("cells/order.ts", "const cache = {};\nexport default cache;\n");
    expect(contains(msgsOf(diags), "mutable top-level container")).toBeTrue();
  });

  test("new Map() / new Set() / array literals are flagged", () => {
    for (const [label, src] of [
      ["map", "const m = new Map<string, number>();\nexport default m;\n"],
      ["set", "const s = new Set<string>();\nexport default s;\n"],
      ["array", "const arr: number[] = [];\nexport default arr;\n"],
    ] as const) {
      const diags = checkCellAstPurityCore("cells/order.ts", src);
      expect(contains(msgsOf(diags), "mutable top-level container"), label).toBeTrue();
    }
  });

  test("pure const primitives and frozen objects pass", () => {
    const diags = checkCellAstPurityCore("cells/order.ts", 'const NAME = "order";\nexport default NAME;\n');
    expect(diags.length).toBe(0);
  });
});
