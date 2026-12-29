import { type CapcliVerb, renderHelpTextCore } from "@capcli/protocol";

export const HELP_ENV_LINES: readonly string[] = [
  "Environment:",
  "  CAPCLI_STATE_DIR  state directory (same as --state-dir; flag wins)",
  "  CAPCLI_ENDPOINT   daemon endpoint host:port[/path], http(s)://host:port[/path], unix://<socket-path>, <dir>/<name>.sock, or <drive>:\\<dir>\\<name>.sock; ssh:// unsupported",
  "  CAPCLI_PERMIT     permit token (same as --permit; flag wins)",
  "  CAPCLI_SESSION    session audit label (same as --session; flag wins)",
  "  CAPCLI_MIRROR     s3:// mirror uri (same as --mirror; flag wins)",
  "  CAPCLI_MASTER_KEY master key for sync-cache HMAC derivation; never printed",
  "  CAPCLI_RPC_CA     CA PEM file for self-signed daemon RPC TLS (client)",
  "  CAPCLI_RPC_CERT   mTLS client certificate PEM file for daemon RPC (with CAPCLI_RPC_KEY)",
  "  CAPCLI_RPC_KEY    mTLS client key PEM file for daemon RPC (with CAPCLI_RPC_CERT)",
  "  CAPCLI_MCP_TLS_CERT  MCP HTTP TLS certificate PEM file (with CAPCLI_MCP_TLS_KEY)",
  "  CAPCLI_MCP_TLS_KEY   MCP HTTP TLS key PEM file (with CAPCLI_MCP_TLS_CERT)",
  "  CAPCLI_MCP_TLS_CA    MCP HTTP mTLS client CA PEM file",
  "  CAPCLI_MCP_ALLOW_PLAINTEXT_NONLOOPBACK  1 allows plaintext non-loopback MCP HTTP bind (bearer permit still required)",
  "  CAPCLI_METRICS_TOKEN  bearer token for /metrics; does not authorize a non-loopback webhook bind",
  "  CAPCLI_VAULT_BACKEND vault backend aes256gcm|plaintext; must match instance.json vault.backend when both are set",
  "  CAPCLI_VAULT_KEY  vault key, base64-encoded 32 bytes; empty is an error, never unset",
  "  CAPCLI_VAULT_KEY_PREVIOUS previous vault key (base64-encoded 32 bytes) for rotation; secret-reload re-encrypts under CAPCLI_VAULT_KEY",
  "  Vault key file: <state>/private/keys/vault.key, base64-encoded 32 bytes (44 base64 chars, optional trailing newline), mode 0600 or stricter, owner-checked; hex and raw bytes are rejected",
  "  CAPCLI_SECRET_V2_<hex of vault path> env secret value; takes precedence over the vault file and is reported as source=env on secret-reload",
  "  CAPCLI_BUNDLE_PUBKEY pinned bundle Ed25519 public key (base64 SPKI DER or PEM); empty is an error, never unset",
  "  CAPCLI_BUNDLE_SIGNING_KEY bundle signing key path (Ed25519 PKCS8 PEM, mode 0600 or stricter); empty is an error, never unset",
  "  CAPCLI_ALLOW_UNSIGNED_BUNDLE 1 accepts unsigned bundles outside prod and re-signs on apply; refused in prod; other values are an error",
];

export function buildCliHelpText(verb?: CapcliVerb): string {
  return renderHelpTextCore({ verb, envLines: HELP_ENV_LINES });
}

export function buildRemoteCliHelpText(verb?: CapcliVerb): string {
  return renderHelpTextCore({ verb, remote: true, envLines: HELP_ENV_LINES });
}
