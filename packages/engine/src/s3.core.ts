import {
  DiagCode,
  type HashFn,
  assertSafeEgressUrl,
  cmpLex,
  failCore,
  floorDivCore,
  objectEntries,
  parseUrl,
  utf8Bytes,
} from "@capcli/protocol";
import type { S3Credentials } from "./engine.types.js";

export interface S3SigningCreds extends S3Credentials {
  readonly amz_date: string;
}

const pad2 = (value: number): string => String(value).padStart(2, "0");

export function formatAmzDateCore(nowMs: number): string {
  const totalSeconds = floorDivCore(nowMs, 1_000);
  const days = floorDivCore(totalSeconds, 86_400);
  const secsOfDay = totalSeconds - days * 86_400;
  const z = days + 719_468;
  const era = floorDivCore(z, 146_097);
  const doe = z - era * 146_097;
  const yoe = floorDivCore(doe - floorDivCore(doe, 1_460) + floorDivCore(doe, 36_524) - floorDivCore(doe, 146_096), 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + floorDivCore(yoe, 4) - floorDivCore(yoe, 100));
  const mp = floorDivCore(5 * doy + 2, 153);
  const day = doy - floorDivCore(153 * mp + 2, 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  const year = month <= 2 ? y + 1 : y;
  const hour = floorDivCore(secsOfDay, 3_600);
  const minute = floorDivCore(secsOfDay - hour * 3_600, 60);
  const second = secsOfDay - hour * 3_600 - minute * 60;
  return `${String(year).padStart(4, "0")}${pad2(month)}${pad2(day)}T${pad2(hour)}${pad2(minute)}${pad2(second)}Z`;
}

export const S3_TIMEOUT_MS = 15_000;
export const S3_SMALL_RESPONSE_BYTES = 1_048_576;
export const S3_LIST_RESPONSE_BYTES = 16_777_216;
export const S3_GET_RESPONSE_BYTES = 268_435_456;
export const S3_MAX_LIST_PAGES = 10_000;

const XML_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXmlTextCore(raw: string): string {
  let out = "";
  let rest = raw;
  for (;;) {
    const amp = rest.indexOf("&");
    if (amp === -1) return out + rest;
    out += rest.slice(0, amp);
    const semi = rest.indexOf(";", amp);
    if (semi === -1) failCore(DiagCode.E_MIRROR_IO, "s3 LIST XML contains unterminated entity reference", "engine");
    const body = rest.slice(amp + 1, semi);
    const named = XML_ENTITIES[body];
    if (named !== undefined) {
      out += named;
    } else if (/^#[0-9]+$/.test(body) || /^#[xX][0-9a-fA-F]+$/.test(body)) {
      const codePoint = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      const valid =
        Number.isSafeInteger(codePoint) &&
        ((codePoint >= 0x20 && codePoint <= 0xd7ff) ||
          codePoint === 0x9 ||
          codePoint === 0xa ||
          codePoint === 0xd ||
          (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
          (codePoint >= 0x10000 && codePoint <= 0x10ffff));
      if (!valid) failCore(DiagCode.E_MIRROR_IO, `s3 LIST XML contains invalid numeric entity &${body};`, "engine");
      out += String.fromCodePoint(codePoint);
    } else {
      failCore(DiagCode.E_MIRROR_IO, `s3 LIST XML contains unknown entity &${body};`, "engine");
    }
    rest = rest.slice(semi + 1);
  }
}

const xmlFail = (remedy: string): never => failCore(DiagCode.E_MIRROR_IO, `s3 LIST XML ${remedy}`, "engine");

const XML_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]*(?::[A-Za-z_][A-Za-z0-9_.-]*)?/;

interface XmlFrame {
  readonly qname: string;
  readonly local: string;
  readonly namespaces: ReadonlyMap<string, string>;
  text: string;
  has_child: boolean;
}

interface XmlListFacts {
  readonly keys: string[];
  readonly truncated_values: string[];
  readonly tokens: string[];
}

const localNameOf = (qname: string): string => qname.slice(qname.indexOf(":") + 1);

const assertPrefixDeclared = (qname: string, namespaces: ReadonlyMap<string, string>): void => {
  const colon = qname.indexOf(":");
  if (colon === -1) return;
  const prefix = qname.slice(0, colon);
  if (prefix !== "xml" && !namespaces.has(prefix)) xmlFail(`uses undeclared namespace prefix ${prefix}`);
};

const parseXmlTag = (
  xml: string,
  at: number,
): { readonly qname: string; readonly attrs: ReadonlyMap<string, string>; readonly self_closing: boolean; readonly next: number } => {
  const nameMatch = XML_NAME_RE.exec(xml.slice(at));
  if (nameMatch === null) return xmlFail("contains malformed element tag");
  const qname = nameMatch[0];
  let i = at + qname.length;
  const attrs = new Map<string, string>();
  for (;;) {
    let sawSpace = false;
    while (i < xml.length && " \t\r\n".includes(xml[i] ?? "")) {
      sawSpace = true;
      i += 1;
    }
    if (xml.startsWith("/>", i)) return { qname, attrs, self_closing: true, next: i + 2 };
    if (xml[i] === ">") return { qname, attrs, self_closing: false, next: i + 1 };
    if (!sawSpace || i >= xml.length) return xmlFail(`contains malformed <${qname}> tag`);
    const attrMatch = XML_NAME_RE.exec(xml.slice(i));
    if (attrMatch === null) return xmlFail(`contains malformed attribute on <${qname}>`);
    const attrName = attrMatch[0];
    i += attrName.length;
    while (i < xml.length && " \t\r\n".includes(xml[i] ?? "")) i += 1;
    if (xml[i] !== "=") return xmlFail(`attribute ${attrName} on <${qname}> has no value`);
    i += 1;
    while (i < xml.length && " \t\r\n".includes(xml[i] ?? "")) i += 1;
    const quote = xml[i];
    if (quote !== '"' && quote !== "'") return xmlFail(`attribute ${attrName} on <${qname}> is not quoted`);
    const valueEnd = xml.indexOf(quote, i + 1);
    if (valueEnd === -1) return xmlFail(`attribute ${attrName} on <${qname}> is unterminated`);
    const rawValue = xml.slice(i + 1, valueEnd);
    if (rawValue.includes("<")) return xmlFail(`attribute ${attrName} on <${qname}> contains <`);
    if (attrs.has(attrName)) return xmlFail(`<${qname}> repeats attribute ${attrName}`);
    attrs.set(attrName, decodeXmlTextCore(rawValue));
    i = valueEnd + 1;
  }
};

const namespacesFor = (parent: ReadonlyMap<string, string>, attrs: ReadonlyMap<string, string>): ReadonlyMap<string, string> => {
  const declared = [...attrs].filter(([name]) => name === "xmlns" || name.startsWith("xmlns:"));
  if (declared.length === 0) return parent;
  const next = new Map(parent);
  for (const [name, value] of declared) {
    const prefix = name === "xmlns" ? "" : name.slice("xmlns:".length);
    if (prefix === "xmlns" || (prefix === "xml" && value !== "http://www.w3.org/XML/1998/namespace"))
      xmlFail(`redeclares reserved namespace prefix ${prefix}`);
    if (prefix !== "" && value.length === 0) xmlFail(`binds namespace prefix ${prefix} to an empty URI`);
    next.set(prefix, value);
  }
  return next;
};

const recordXmlFact = (frame: XmlFrame, facts: XmlListFacts): void => {
  if (frame.local === "Error") xmlFail("contains Error element");
  if (frame.local !== "Key" && frame.local !== "IsTruncated" && frame.local !== "NextContinuationToken") return;
  if (frame.has_child) xmlFail(`contains nested elements inside <${frame.local}>`);
  if (frame.local === "Key") facts.keys.push(frame.text);
  else if (frame.local === "IsTruncated") facts.truncated_values.push(frame.text.trim());
  else facts.tokens.push(frame.text);
};

const parseS3ListXmlFacts = (xml: string): XmlListFacts => {
  const facts: XmlListFacts = { keys: [], truncated_values: [], tokens: [] };
  const stack: XmlFrame[] = [];
  let rootSeen = false;
  let rootClosed = false;
  let i = 0;
  const appendText = (raw: string): void => {
    if (raw.includes("]]>")) xmlFail("contains ]]> in character data");
    const text = decodeXmlTextCore(raw);
    const top = stack[stack.length - 1];
    if (top === undefined) {
      if (text.trim().length > 0) xmlFail("contains character data outside the root element");
      return;
    }
    top.text += text;
  };
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) {
      appendText(xml.slice(i));
      break;
    }
    if (lt > i) appendText(xml.slice(i, lt));
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      if (end === -1 || xml.slice(lt + 4, end).includes("--")) xmlFail("contains malformed comment");
      i = end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) xmlFail("contains CDATA section");
    if (xml.startsWith("<!", lt)) xmlFail("contains DOCTYPE or ENTITY declaration");
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      if (end === -1) xmlFail("contains unterminated processing instruction");
      i = end + 2;
      continue;
    }
    if (xml.startsWith("</", lt)) {
      const nameMatch = XML_NAME_RE.exec(xml.slice(lt + 2));
      if (nameMatch === null) return xmlFail("contains malformed end tag");
      const qname = nameMatch[0];
      let j = lt + 2 + qname.length;
      while (j < xml.length && " \t\r\n".includes(xml[j] ?? "")) j += 1;
      if (xml[j] !== ">") return xmlFail(`contains malformed end tag </${qname}>`);
      const frame = stack.pop();
      if (frame === undefined || frame.qname !== qname) return xmlFail(`contains mismatched end tag </${qname}>`);
      recordXmlFact(frame, facts);
      if (stack.length === 0) rootClosed = true;
      i = j + 1;
      continue;
    }
    const tag = parseXmlTag(xml, lt + 1);
    const parent = stack[stack.length - 1];
    if (parent === undefined) {
      if (rootSeen) xmlFail("contains multiple root elements");
      rootSeen = true;
      if (localNameOf(tag.qname) === "Error") xmlFail("contains Error element");
      if (localNameOf(tag.qname) !== "ListBucketResult") xmlFail(`root element is <${tag.qname}>, expected ListBucketResult`);
    } else {
      parent.has_child = true;
    }
    const namespaces = namespacesFor(parent?.namespaces ?? new Map(), tag.attrs);
    assertPrefixDeclared(tag.qname, namespaces);
    for (const attrName of tag.attrs.keys())
      if (attrName !== "xmlns" && !attrName.startsWith("xmlns:")) assertPrefixDeclared(attrName, namespaces);
    const frame: XmlFrame = { qname: tag.qname, local: localNameOf(tag.qname), namespaces, text: "", has_child: false };
    if (tag.self_closing) {
      recordXmlFact(frame, facts);
      if (parent === undefined) rootClosed = true;
    } else {
      stack.push(frame);
    }
    i = tag.next;
  }
  if (!rootSeen || !rootClosed || stack.length > 0) xmlFail("is not a complete ListBucketResult document");
  return facts;
};

const enc3986 = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encS3Path = (pathname: string): string => pathname.split("/").map(enc3986).join("/");

export function signS3RequestCore(input: {
  readonly method: string;
  readonly urlStr: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly payloadSha256: string;
  readonly creds: S3SigningCreds;
  readonly crypto: { readonly sha256Hex: HashFn; readonly hmacSha256Bytes: (keyBytes: Uint8Array, message: string) => Uint8Array };
}): Readonly<Record<string, string>> {
  const { method, urlStr, headers, payloadSha256, creds, crypto } = input;
  const u = parseUrl(urlStr);
  const payloadHash = payloadSha256.length > 0 ? payloadSha256 : crypto.sha256Hex("");
  const lowered: Record<string, string> = {};
  for (const [k, v] of objectEntries(headers)) lowered[k.toLowerCase()] = v.trim();
  lowered["host"] = u.host;
  lowered["x-amz-content-sha256"] = payloadHash;
  lowered["x-amz-date"] = creds.amz_date;
  if (creds.session_token !== undefined && creds.session_token.length > 0) lowered["x-amz-security-token"] = creds.session_token;
  const keys = Object.keys(lowered).sort(cmpLex);
  const canonicalHeaders = keys.map((k) => `${k}:${(lowered[k] ?? "").replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = keys.join(";");
  const queryPairs: (readonly [string, string])[] =
    u.search.length <= 1
      ? []
      : u.search
          .slice(1)
          .split("&")
          .filter((pair) => pair.length > 0)
          .map((pair) => {
            const eq = pair.indexOf("=");
            const rawKey = eq === -1 ? pair : pair.slice(0, eq);
            const rawValue = eq === -1 ? "" : pair.slice(eq + 1);
            return [decodeURIComponent(rawKey.replaceAll("+", " ")), decodeURIComponent(rawValue.replaceAll("+", " "))] as const;
          });
  const canonicalQuery = queryPairs
    .map(([k, v]) => [enc3986(k), enc3986(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? cmpLex(a[1], b[1]) : cmpLex(a[0], b[0])))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonicalRequest = [
    method.toUpperCase(),
    encS3Path(u.pathname || "/"),
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const dateStamp = creds.amz_date.slice(0, 8);
  const scope = `${dateStamp}/${creds.region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", creds.amz_date, scope, crypto.sha256Hex(canonicalRequest)].join("\n");
  let kSigning: Uint8Array = utf8Bytes(`AWS4${creds.secret_access_key}`);
  for (const part of [dateStamp, creds.region, "s3", "aws4_request"]) kSigning = crypto.hmacSha256Bytes(kSigning, part);
  const signature = [...crypto.hmacSha256Bytes(kSigning, stringToSign)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return {
    ...lowered,
    authorization: `AWS4-HMAC-SHA256 Credential=${creds.access_key_id}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function assertValidS3BucketKeyCore(bucket: string, key: string): void {
  if (bucket.length === 0 || /[\s\\]/.test(bucket) || bucket.includes("..") || /[\0\r\n]/.test(key)) {
    failCore(DiagCode.E_IO_SSRF, "invalid s3 bucket or key", "caller");
  }
}

export function resolveS3UrlCore(
  rawUrl: string,
  region: string,
  customEndpoint: string | undefined,
): { readonly httpUrl: string; readonly schemePrefix: string; readonly key: string } {
  if (!rawUrl.startsWith("s3://")) {
    const u = assertSafeEgressUrl(rawUrl, { s3: true });
    const path = u.pathname.replace(/^\/+/, "");
    const slash = path.indexOf("/");
    const bucket = slash === -1 ? path : path.slice(0, slash);
    const key = slash === -1 ? "" : path.slice(slash + 1);
    return { httpUrl: rawUrl, schemePrefix: `${u.origin}/${bucket}/`, key };
  }
  const rest = rawUrl.slice(5);
  const slash = rest.indexOf("/");
  const bucket = slash === -1 ? rest : rest.slice(0, slash);
  const key = slash === -1 ? "" : rest.slice(slash + 1);
  assertValidS3BucketKeyCore(bucket, key);
  const custom = customEndpoint?.replace(/\/+$/, "");
  const httpUrl =
    custom !== undefined && custom.length > 0 ? `${custom}/${bucket}/${key}` : `https://${bucket}.s3.${region}.amazonaws.com/${key}`;
  assertSafeEgressUrl(httpUrl, { s3: true });
  return { httpUrl, schemePrefix: `s3://${bucket}/`, key };
}

export function assertS3StatusOkCore(status: number, op: string): void {
  if (status >= 300 && status < 400) failCore(DiagCode.E_IO_SSRF, `s3 ${op} redirect refused (HTTP ${status})`, "caller");
  if (status === 412) failCore(DiagCode.E_MIRROR_FENCED, `s3 ${op} precondition failed (412)`, "engine");
  if (status < 200 || status >= 300) failCore(DiagCode.E_MIRROR_IO, `s3 ${op} HTTP ${status}`, "engine");
}

interface S3ListPageXml {
  readonly keys: readonly string[];
  readonly continuationToken: string | null;
}

export function parseS3ListXmlCore(xml: string): S3ListPageXml {
  const facts = parseS3ListXmlFacts(xml);
  for (const value of facts.truncated_values)
    if (value !== "true" && value !== "false")
      failCore(DiagCode.E_MIRROR_IO, `s3 LIST XML IsTruncated is not a boolean: ${value}`, "engine");
  if (facts.truncated_values.length > 1) failCore(DiagCode.E_MIRROR_IO, "s3 LIST XML contains multiple IsTruncated elements", "engine");
  const truncated = facts.truncated_values[0] === "true";
  if (facts.tokens.length > 1) failCore(DiagCode.E_MIRROR_IO, "s3 LIST XML contains multiple NextContinuationToken elements", "engine");
  const token = facts.tokens[0];
  if (truncated && (token === undefined || token.length === 0))
    failCore(DiagCode.E_MIRROR_IO, "s3 LIST XML IsTruncated=true without NextContinuationToken", "engine");
  return { keys: facts.keys, continuationToken: truncated && token !== undefined ? token : null };
}
