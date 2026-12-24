export const normPath = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");

export const dirOfPath = (p: string): string => {
  const i = p.lastIndexOf("/");
  return i === -1 ? "" : p.slice(0, i);
};

export const joinPosix = (base: string, rel: string): string => {
  const out: string[] = [];
  for (const s of `${base}/${rel}`.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") out.pop();
    else out.push(s);
  }
  return out.join("/");
};
