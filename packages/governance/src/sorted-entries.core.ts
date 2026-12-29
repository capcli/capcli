import { cmpLex, fromEntries, objectEntries } from "@capcli/protocol";

export const sortedEntriesCore = <T>(rec: Readonly<Record<string, T>>): readonly (readonly [string, T])[] =>
  objectEntries(rec).sort(([a], [b]) => cmpLex(a, b));

export const sortRecordCore = <T>(rec: Readonly<Record<string, T>>): Readonly<Record<string, T>> => fromEntries(sortedEntriesCore(rec));
