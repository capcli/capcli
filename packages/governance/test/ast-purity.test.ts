import { describe, expect, test } from "bun:test";
import { checkCellAstPurityCore } from "../src/ast-purity.core.js";
import { parseTsSource } from "../src/ast-util.core.js";

const msgsOf = (diags: readonly { readonly remedy: string }[]): readonly string[] => diags.map((d) => d.remedy);
const contains = (msgs: readonly string[], needle: string): boolean => msgs.some((m) => m.includes(needle));

describe("ast purity: namespace member bans", () => {
  test("direct Math.random() is flagged", () => {
    const diags = checkCellAstPurityCore(parseTsSource("cells/order.ts", "const x = Math.random();\nexport default x;\n"));
    expect(contains(msgsOf(diags), "Math.random")).toBeTrue();
  });

  test('element access Math["random"]() is flagged', () => {
    const diags = checkCellAstPurityCore(parseTsSource("cells/order.ts", 'const x = Math["random"]();\nexport default x;\n'));
    expect(contains(msgsOf(diags), "Math.random forbidden")).toBeTrue();
  });

  test("aliased namespace (const M = Math; M.random()) is flagged", () => {
    const diags = checkCellAstPurityCore(parseTsSource("cells/order.ts", "const M = Math;\nconst x = M.random();\nexport default x;\n"));
    expect(contains(msgsOf(diags), "Math.random forbidden")).toBeTrue();
  });

  test("multi-hop alias (const A = Math; const B = A; B.random()) is flagged", () => {
    const diags = checkCellAstPurityCore(
      parseTsSource("cells/order.ts", "const A = Math;\nconst B = A;\nconst x = B.random();\nexport default x;\n"),
    );
    expect(contains(msgsOf(diags), "Math.random forbidden")).toBeTrue();
  });

  test("destructured namespace member (const { random } = Math) is flagged", () => {
    const diags = checkCellAstPurityCore(
      parseTsSource("cells/order.ts", "const { random } = Math;\nconst x = random();\nexport default x;\n"),
    );
    expect(contains(msgsOf(diags), "Math.random forbidden")).toBeTrue();
  });

  test('Object["setPrototypeOf"] is flagged', () => {
    const diags = checkCellAstPurityCore(
      parseTsSource("cells/order.ts", 'const f = (a: object, b: object) => Object["setPrototypeOf"](a, b);\nexport default f;\n'),
    );
    expect(contains(msgsOf(diags), "Object.setPrototypeOf forbidden")).toBeTrue();
  });

  test("bans apply to lib/ sources too", () => {
    const diags = checkCellAstPurityCore(parseTsSource("lib/helpers.ts", "export const x = Math.random();\n"));
    expect(contains(msgsOf(diags), "Math.random")).toBeTrue();
  });
});

describe("ast purity: prototype pollution literals", () => {
  test("__proto__ key in object literal is flagged", () => {
    const diags = checkCellAstPurityCore(parseTsSource("cells/order.ts", "const o = { __proto__: 1, a: 2 };\nexport default o;\n"));
    expect(contains(msgsOf(diags), "__proto__ key forbidden")).toBeTrue();
  });

  test('computed ["__proto__"] key is flagged', () => {
    const diags = checkCellAstPurityCore(parseTsSource("cells/order.ts", 'const o = { ["__proto__"]: 1, a: 2 };\nexport default o;\n'));
    expect(contains(msgsOf(diags), '["__proto__"] key forbidden')).toBeTrue();
  });
});

describe("ast purity: top-level mutable containers", () => {
  test("const cache = {} is flagged", () => {
    const diags = checkCellAstPurityCore(parseTsSource("cells/order.ts", "const cache = {};\nexport default cache;\n"));
    expect(contains(msgsOf(diags), "mutable top-level container")).toBeTrue();
  });

  test("new Map() / new Set() / array literals are flagged", () => {
    for (const [label, src] of [
      ["map", "const m = new Map<string, number>();\nexport default m;\n"],
      ["set", "const s = new Set<string>();\nexport default s;\n"],
      ["array", "const arr: number[] = [];\nexport default arr;\n"],
    ] as const) {
      const diags = checkCellAstPurityCore(parseTsSource("cells/order.ts", src));
      expect(contains(msgsOf(diags), "mutable top-level container"), label).toBeTrue();
    }
  });

  test("pure const primitives and frozen objects pass", () => {
    const diags = checkCellAstPurityCore(parseTsSource("cells/order.ts", 'const NAME = "order";\nexport default NAME;\n'));
    expect(diags.length).toBe(0);
  });
});

describe("ast purity: computed member access escapes", () => {
  const flagged = (src: string): boolean => checkCellAstPurityCore(parseTsSource("cells/order.ts", src)).length > 0;
  test("string-concat constructor chain is flagged", () => {
    expect(flagged('const f = ({})["con" + "structor"]["con" + "structor"]("return process")();\nexport default f;\n')).toBeTrue();
  });
  test("template constructor chain is flagged", () => {
    expect(flagged('const f = ({})[`con${"structor"}`][`construct${"or"}`]("return process")();\nexport default f;\n')).toBeTrue();
  });
  test("dynamic computed access is flagged on any object", () => {
    expect(flagged("const f = (o: Record<string, unknown>, k: string) => o[k];\nexport default f;\n")).toBeTrue();
    expect(flagged('const k = "con" + "structor";\nconst f = (o: object) => o[k as never];\nexport default f;\n')).toBeTrue();
  });
  test("folded __proto__ and prototype access are flagged", () => {
    expect(flagged('const f = (o: object) => o["__pro" + "to__" as never];\nexport default f;\n')).toBeTrue();
    expect(flagged('const f = (o: object) => o[`proto${"type"}` as never];\nexport default f;\n')).toBeTrue();
  });
  test("destructured constructor and dynamic destructuring are flagged", () => {
    expect(flagged("const f = (o: object) => { const { constructor: c } = o as never; return c; };\nexport default f;\n")).toBeTrue();
    expect(flagged("const f = (o: object, k: string) => { const { [k]: v } = o as never; return v; };\nexport default f;\n")).toBeTrue();
  });
  test("Object.assign proto pollution pattern is flagged", () => {
    expect(flagged("const f = (p: object) => Object.assign({}, p);\nexport default f;\n")).toBeTrue();
    expect(flagged('const f = (p: object) => Object["ass" + "ign"]({}, p);\nexport default f;\n')).toBeTrue();
    expect(flagged("const { assign } = Object;\nconst f = (p: object) => assign({}, p);\nexport default f;\n")).toBeTrue();
  });
  test("computed forbidden object-literal key is flagged", () => {
    expect(flagged('const o = { ["__pro" + "to__"]: 1 };\nexport default o;\n')).toBeTrue();
  });
  test("literal string and numeric index access pass", () => {
    const src = 'const f = (row: Record<string, unknown>, items: readonly number[]) => [row["account_id"], items[0]];\nexport default f;\n';
    expect(checkCellAstPurityCore(parseTsSource("cells/order.ts", src)).length).toBe(0);
  });
});

describe("ast purity: computed member extraction and console", () => {
  test("Object getPrototypeOf extraction without a call is flagged", () => {
    expect(
      contains(
        msgsOf(checkCellAstPurityCore(parseTsSource("cells/order.ts", 'const g = Object["getPrototypeOf"];\nexport default g;\n'))),
        "Object.getPrototypeOf forbidden",
      ),
    ).toBeTrue();
    expect(
      contains(
        msgsOf(checkCellAstPurityCore(parseTsSource("cells/order.ts", "const g = Object.getPrototypeOf;\nexport default g;\n"))),
        "Object.getPrototypeOf forbidden",
      ),
    ).toBeTrue();
  });
  test("__defineGetter__ family access is flagged in every form", () => {
    expect(
      contains(
        msgsOf(
          checkCellAstPurityCore(parseTsSource("cells/order.ts", 'const f = (o: object) => o["__defineGetter__"];\nexport default f;\n')),
        ),
        "__defineGetter__",
      ),
    ).toBeTrue();
    expect(
      contains(
        msgsOf(
          checkCellAstPurityCore(parseTsSource("cells/order.ts", "const f = (o: object) => o.__defineSetter__;\nexport default f;\n")),
        ),
        "__defineSetter__",
      ),
    ).toBeTrue();
    expect(
      contains(
        msgsOf(
          checkCellAstPurityCore(
            parseTsSource("cells/order.ts", 'const f = (o: object) => o["__lookup" + "Getter__"];\nexport default f;\n'),
          ),
        ),
        "__lookupGetter__",
      ),
    ).toBeTrue();
  });
  test("console in a cell handler is flagged", () => {
    expect(
      contains(
        msgsOf(checkCellAstPurityCore(parseTsSource("cells/order.ts", 'const f = () => console.log("hi");\nexport default f;\n'))),
        "console",
      ),
    ).toBeTrue();
    expect(
      contains(
        msgsOf(checkCellAstPurityCore(parseTsSource("cells/order.ts", 'const f = () => console["log"]("hi");\nexport default f;\n'))),
        "console",
      ),
    ).toBeTrue();
  });
});
