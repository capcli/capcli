export interface UrlSearchParamsLike {
  readonly size: number;
  get(name: string): string | null;
  getAll(name: string): string[];
  has(name: string, value?: string): boolean;
  toString(): string;
}

/** Complete structural URL parts; never shadows the global `URL`. */
export interface UrlLike {
  readonly href: string;
  readonly origin: string;
  readonly protocol: string;
  readonly username: string;
  readonly password: string;
  readonly host: string;
  readonly hostname: string;
  readonly port: string;
  readonly pathname: string;
  readonly search: string;
  readonly searchParams: UrlSearchParamsLike;
  readonly hash: string;
  toJSON(): string;
}

export type UrlParts = UrlLike;
