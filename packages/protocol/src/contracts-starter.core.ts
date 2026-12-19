export const STARTER_CONTRACTS_DTS: string = `import type { IoReply, JcsObject, JcsValue } from "@capcli/protocol";

declare module "@capcli/contracts" {
  interface CellMessages {}
  interface TopicMessages {}
  interface IoOperations {}
  interface Views {}
}
`;
