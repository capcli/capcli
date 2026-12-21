export const ENTITY_ID_RE: RegExp = /^[A-Za-z0-9_-]{1,64}$/;
export const FIELD_PATH_RE: RegExp = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/;
export const SHA256_HEX_RE: RegExp = /^[0-9a-f]{64}$/;
export const SNAPSHOT_ID_RE: RegExp = /^snap_[0-9]+_[0-9a-f]{8}$/;
export const CRLF_RE: RegExp = /[\r\n\0]/;
export const TOPIC_RE: RegExp = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
