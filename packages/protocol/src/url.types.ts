export interface UrlConstructor {
  new (url: string, base?: string): URL;
}

declare global {
  interface URL {
    protocol: string;
    username: string;
    password: string;
    hostname: string;
    port: string;
    pathname: string;
    search: string;
    hash: string;
  }
}
