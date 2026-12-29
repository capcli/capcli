export { createWireClient, createWireServer } from "./client.wire.js";
export type { WireClient } from "./client.wire.js";
export { countQuarantineEntries, encodeCursor, encodeQuarantineEntry, parseCursor, parseQuarantine } from "./cursor.core.js";
export { WireRpcError, handleIpcFrame, handleWireFrame } from "./frame.wire.js";
export type { WireFrameAuth } from "./frame.wire.js";
export type { CursorState, QuarantineEntry, WireHandler, WireServeRequest } from "./wire.types.js";
