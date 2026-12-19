/**
 * Minimal ambient `URL` surface for the frozen `lib: ["ES2022"], types: []` protocol
 * profile. Only members consumed by `url.core.ts` / `ssrf.core.ts` are declared;
 * the engine runtime supplies the WHATWG implementation.
 */

interface URL {
  readonly protocol: string;
  readonly username: string;
  readonly password: string;
  readonly hostname: string;
  readonly port: string;
  readonly pathname: string;
}

// biome-ignore lint/style/noVar: ambient declarations require var
var URL: { new (url: string, base?: string): URL };
