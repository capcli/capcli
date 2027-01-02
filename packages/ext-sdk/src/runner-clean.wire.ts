import type { ChangefeedEntry, ChangefeedRowEntry } from "@capcli/protocol";

const seenKeyOf = (entry: ChangefeedRowEntry): string => `${entry.cell_type}\u0000${entry.scope_key}\u0000${entry.partition_key}`;

const isUntrustedLive = (entry: ChangefeedEntry): entry is ChangefeedRowEntry =>
  entry.kind === "row" && entry.taint === "untrusted" && entry.deleted_at === null;

export class SeenCleanTracker {
  private readonly seen: Set<string> = new Set();
  overflow = false;

  constructor(
    private readonly cleanOnly: boolean,
    private readonly maxSeenClean: number,
  ) {}

  reset(): void {
    this.seen.clear();
    this.overflow = false;
  }

  private scan(entries: readonly ChangefeedEntry[]): { readonly transformed: ChangefeedEntry[]; readonly ambiguous: boolean } {
    const seen = new Set(this.seen);
    const transformed: ChangefeedEntry[] = [];
    let ambiguous = false;
    for (const entry of entries) {
      if (entry.kind !== "row") {
        transformed.push(entry);
        continue;
      }
      const key = seenKeyOf(entry);
      if (entry.taint === "untrusted" && entry.deleted_at === null) {
        if (seen.has(key)) transformed.push({ ...entry, deleted_at: entry.ctx_ts, post_state: null });
        else ambiguous = true;
        seen.delete(key);
        continue;
      }
      transformed.push(entry);
      if (entry.deleted_at !== null) seen.delete(key);
      else if (entry.taint !== "untrusted") seen.add(key);
    }
    return { transformed, ambiguous };
  }

  transform(entries: readonly ChangefeedEntry[]): readonly ChangefeedEntry[] {
    return this.cleanOnly ? this.scan(entries).transformed : entries;
  }

  track(entries: readonly ChangefeedEntry[]): boolean {
    if (!this.cleanOnly) return false;
    let evictedOverflow = false;
    for (const entry of entries) {
      if (entry.kind !== "row") continue;
      const key = seenKeyOf(entry);
      if (entry.deleted_at !== null || entry.taint === "untrusted") {
        this.seen.delete(key);
        continue;
      }
      this.seen.delete(key);
      this.seen.add(key);
      while (this.seen.size > this.maxSeenClean) {
        const oldest = this.seen.keys().next().value;
        if (oldest === undefined) break;
        this.seen.delete(oldest);
        this.overflow = true;
        evictedOverflow = true;
      }
    }
    return evictedOverflow;
  }

  hasAmbiguousUntrusted(entries: readonly ChangefeedEntry[]): boolean {
    return this.cleanOnly && this.overflow && this.scan(entries).ambiguous;
  }

  hasEviction(entries: readonly ChangefeedEntry[]): boolean {
    return this.cleanOnly && entries.some((entry) => isUntrustedLive(entry) && this.seen.has(seenKeyOf(entry)));
  }
}
