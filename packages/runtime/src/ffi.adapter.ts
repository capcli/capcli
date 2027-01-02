import { FFIType, dlopen, ptr } from "bun:ffi";
import { DiagCode, createCapcliError, propertyValueCore } from "@capcli/protocol";

const FFI_SUPPORTED_ARCHES: ReadonlySet<string> = new Set(["x64", "arm64"]);

export function assertFfiAbiSupported(arch: string, remedy: string): void {
  if (FFI_SUPPORTED_ARCHES.has(arch)) return;
  throw createCapcliError({ code: DiagCode.E_SANDBOX_UNAVAILABLE, remedy, culprit: "engine" });
}

type PeerUidFn = (fd: number) => number | null;

let peerUidFn: PeerUidFn | null | undefined;

function loadPeerUidFn(): PeerUidFn | null {
  if (peerUidFn !== undefined) return peerUidFn;
  try {
    if (process.platform === "linux") {
      const libc = dlopen("libc.so.6", {
        getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      });
      const SOL_SOCKET = 1;
      const SO_PEERCRED = 17;
      peerUidFn = (fd) => {
        const cred = new Int32Array(3);
        const len = new Uint32Array([cred.byteLength]);
        const rc = libc.symbols.getsockopt(fd, SOL_SOCKET, SO_PEERCRED, ptr(cred), ptr(len));
        if (rc !== 0 || len[0] !== cred.byteLength) return null;
        const uid = cred[1];
        return uid === undefined || uid < 0 ? null : uid;
      };
    } else if (process.platform === "darwin") {
      const libSystem = dlopen("libSystem.B.dylib", {
        getpeereid: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      });
      peerUidFn = (fd) => {
        const uid = new Uint32Array(1);
        const gid = new Uint32Array(1);
        const rc = libSystem.symbols.getpeereid(fd, ptr(uid), ptr(gid));
        if (rc !== 0) return null;
        const value = uid[0];
        return value === undefined ? null : value;
      };
    } else {
      peerUidFn = null;
    }
  } catch {
    peerUidFn = null;
  }
  return peerUidFn;
}

export function peerUidOf(raw: Bun.Socket<undefined>, kind: "unix" | "tcp"): number | null {
  if (kind !== "unix") return null;
  try {
    const fd: unknown = propertyValueCore(raw, "fd");
    if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0) return null;
    const fn = loadPeerUidFn();
    if (fn === null) return null;
    return fn(fd);
  } catch {
    return null;
  }
}
