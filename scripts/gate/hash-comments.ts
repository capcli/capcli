interface HashCommentHit {
  line: number;
  col: number;
  commentStart: number;
}

interface LineSpan {
  triple: "" | "'''" | '"""';
  quote: "" | "'" | '"';
  escaped: boolean;
}

function matchTriple(line: string, i: number): "" | "'''" | '"""' {
  if (line.startsWith('"""', i)) return '"""';
  if (line.startsWith("'''", i)) return "'''";
  return "";
}

function advanceQuotedChar(line: string, i: number, span: LineSpan): number {
  const ch = line[i] ?? "";
  if (span.triple !== "") {
    if (line.startsWith(span.triple, i) && !(span.triple === '"""' && span.escaped)) {
      span.triple = "";
      span.escaped = false;
      return 2;
    }
    span.escaped = ch === "\\" && !span.escaped;
    return 0;
  }
  if (ch === span.quote && !(span.quote === '"' && span.escaped)) span.quote = "";
  span.escaped = span.quote === '"' && ch === "\\" && !span.escaped;
  return 0;
}

function findHashCommentInLine(line: string, state: { triple: "" | "'''" | '"""' }): number | null {
  const span: LineSpan = { triple: state.triple, quote: "", escaped: false };
  for (let i = 0; i < line.length; i++) {
    if (span.triple !== "" || span.quote !== "") {
      i += advanceQuotedChar(line, i, span);
      continue;
    }
    const triple = matchTriple(line, i);
    if (triple !== "") {
      span.triple = triple;
      i += 2;
      continue;
    }
    const ch = line[i] ?? "";
    if (ch === '"' || ch === "'") span.quote = ch;
    else if (ch === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
      state.triple = span.triple;
      return i;
    }
  }
  state.triple = span.triple;
  return null;
}

export function findHashComments(content: string): HashCommentHit[] {
  const lines = content.split("\n");
  const hits: HashCommentHit[] = [];
  const state: { triple: "" | "'''" | '"""' } = { triple: "" };
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line === undefined) continue;
    const colIdx = findHashCommentInLine(line.endsWith("\r") ? line.slice(0, -1) : line, state);
    if (colIdx !== null) hits.push({ line: idx + 1, col: colIdx + 1, commentStart: colIdx });
  }
  return hits;
}

export function stripHashComments(content: string, preserveShebang: boolean): string {
  const lines = content.split("\n");
  const state: { triple: "" | "'''" | '"""' } = { triple: "" };
  const out: string[] = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (line === undefined) continue;
    if (preserveShebang && idx === 0 && line.startsWith("#!")) {
      out.push(line);
      continue;
    }
    const hasCr = line.endsWith("\r");
    const body = hasCr ? line.slice(0, -1) : line;
    const colIdx = findHashCommentInLine(body, state);
    if (colIdx === null) {
      out.push(line);
      continue;
    }
    const before = body.slice(0, colIdx).replace(/[ \t]+$/, "");
    if (before !== "") out.push(hasCr ? `${before}\r` : before);
  }
  return out.join("\n");
}

export function filterNonShebang(hits: readonly HashCommentHit[], content: string): HashCommentHit[] {
  const hasShebang = (content.split("\n")[0] ?? "").startsWith("#!");
  return hits.filter((hit) => !(hasShebang && hit.line === 1 && hit.commentStart === 0));
}
