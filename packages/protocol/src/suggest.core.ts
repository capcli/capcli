export function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row.push(Math.min((prev[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost));
    }
    prev = row;
  }
  return prev[b.length] ?? Number.MAX_SAFE_INTEGER;
}

export function didYouMean(input: string, candidates: readonly string[]): string | undefined {
  const clean = input.replace(/^--/, "").toLowerCase();
  if (clean.length < 3) return undefined;
  let best: string | undefined;
  let bestDist = Number.MAX_SAFE_INTEGER;
  let prefix: string | undefined;
  for (const cand of candidates) {
    const bare = cand.replace(/^--/, "").toLowerCase();
    if (bare === clean) return cand;
    if (bare.startsWith(clean) && (prefix === undefined || cand.length < prefix.length)) prefix = cand;
    if (bare[0] !== clean[0]) continue;
    const dist = editDistance(clean, bare);
    if (dist < bestDist) {
      bestDist = dist;
      best = cand;
    }
  }
  if (bestDist <= Math.max(2, Math.floor(clean.length / 3))) return best;
  return prefix;
}

export const suggestionSuffix = (input: string, candidates: readonly string[]): string => {
  const hit = didYouMean(input, candidates);
  return hit !== undefined && hit !== input ? `; did you mean ${hit}?` : "";
};
