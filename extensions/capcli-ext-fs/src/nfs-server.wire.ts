import { DiagCode, hexOfBytesCore } from "@capcli/protocol";
import { listenSocket, processIds, randomBytes } from "@capcli/runtime";
import type { RuntimeListener, RuntimeSocket } from "@capcli/runtime";
import { FsDiagError } from "./errno.core.js";
import type { FsStateIndex } from "./index-state.wire.js";
import type { MountConfig } from "./mount-config.core.js";
import type { FsNamespaceOptions } from "./namespace-nodes.core.js";
import { FsNamespace } from "./namespace.wire.js";
import { FsNfsProcs, procUnavail } from "./nfs-procs.wire.js";
import { reqIntRange } from "./transport.core.js";
import type { RpcInvoker } from "./transport.core.js";
import { DEFAULT_WRITE_PLANE_MAX_BUFFER_BYTES } from "./write-emit.wire.js";
import type { WritePlaneOptions } from "./write-emit.wire.js";
import { FsWritePlane } from "./write-plane.wire.js";
import {
  ACCEPT_GARBAGE_ARGS,
  ACCEPT_PROG_MISMATCH,
  ACCEPT_PROG_UNAVAIL,
  ACCEPT_SUCCESS,
  ACCEPT_SYSTEM_ERR,
  AUTH_NULL,
  AUTH_UNIX,
  MOUNT_VERSION,
  MSG_CALL,
  NFS_VERSION,
  PROG_MOUNT,
  PROG_NFS,
  RPC_VERSION,
  RecordReassembler,
  RpcReply,
  XdrReader,
  encodeRecord,
} from "./xdr.wire.js";
import type { RpcCall } from "./xdr.wire.js";

export interface NfsServerOptions extends FsNamespaceOptions {
  readonly port?: number | undefined;
  readonly max_record_size?: number | undefined;
  readonly invoker?: RpcInvoker | undefined;
  readonly write_plane?: WritePlaneOptions | undefined;
  readonly owner_uid?: number | undefined;
  readonly owner_gid?: number | undefined;
  readonly mount_token?: string | undefined;
  readonly allowed_uids?: readonly number[] | undefined;
  readonly max_connections?: number | undefined;
}

export interface NfsServerAddress {
  readonly hostname: string;
  readonly port: number;
}

const MUTATING_PROCS: readonly number[] = [2, 7, 8, 9, 10, 11, 12, 13, 14, 15, 21];

const ownerId = (override: number | undefined, fallback: number | undefined, name: string): number =>
  reqIntRange(override ?? fallback ?? 0, name, 0, 4294967295);

function resolveServerConfig(index: FsStateIndex, options: NfsServerOptions) {
  const namespace = new FsNamespace(index, options);
  let write_plane: FsWritePlane | null;
  const mounts: MountConfig = options.mounts ?? {};
  if (Object.values(mounts).some((config) => config.mode === "rw")) {
    if (options.invoker === undefined)
      throw new FsDiagError(DiagCode.E_CONTRACT_VIOLATION, "rw mount config requires an RpcInvoker for the emit write plane");
    write_plane = new FsWritePlane(index, namespace, options.invoker, mounts, options.write_plane);
  } else {
    write_plane = null;
  }
  const port = reqIntRange(options.port ?? 0, "port", 0, 65535);
  const max_record_size =
    options.max_record_size === undefined ? undefined : reqIntRange(options.max_record_size, "max_record_size", 65536, 16777216);
  const ids = processIds();
  if (options.owner_uid === undefined && options.allowed_uids === undefined && ids?.uid === undefined)
    throw new FsDiagError(
      DiagCode.E_CONTRACT_VIOLATION,
      "allowed_uids or owner_uid is required on a platform without a process uid: AUTH_UNIX uid admission fails closed",
    );
  const owner_uid = ownerId(options.owner_uid, ids?.uid, "owner_uid");
  const owner_gid = ownerId(options.owner_gid, ids?.gid, "owner_gid");
  const allowed_uids = options.allowed_uids ?? [owner_uid];
  if (allowed_uids.length === 0) throw new FsDiagError(DiagCode.E_CONTRACT_VIOLATION, "allowed_uids must not be empty");
  for (const uid of allowed_uids) ownerId(uid, undefined, "allowed_uids entry");
  const allowedUidSet = new Set(allowed_uids);
  const mount_token = options.mount_token ?? hexOfBytesCore(randomBytes(24));
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(mount_token))
    throw new FsDiagError(DiagCode.E_CONTRACT_VIOLATION, "mount_token must be 32..128 path-safe characters");
  const mount_path = `/${mount_token}`;
  const max_connections = reqIntRange(options.max_connections ?? 64, "max_connections", 1, 1024);
  const max_buffer_bytes = reqIntRange(
    options.write_plane?.max_buffer_bytes ?? DEFAULT_WRITE_PLANE_MAX_BUFFER_BYTES,
    "max_buffer_bytes",
    1,
    268435456,
  );
  return {
    namespace,
    write_plane,
    mount_path,
    owner_uid,
    owner_gid,
    max_buffer_bytes,
    port,
    max_record_size,
    allowed_uids: allowedUidSet,
    max_connections,
  };
}

export class FsNfsServer extends FsNfsProcs {
  private readonly port: number;
  private readonly max_record_size: number | undefined;
  private readonly allowed_uids: ReadonlySet<number>;
  private readonly max_connections: number;
  private server: RuntimeListener | null = null;

  constructor(index: FsStateIndex, options: NfsServerOptions = {}) {
    const config = resolveServerConfig(index, options);
    super(config.namespace, config.write_plane, config.mount_path, config.owner_uid, config.owner_gid, config.max_buffer_bytes);
    this.port = config.port;
    this.max_record_size = config.max_record_size;
    this.allowed_uids = config.allowed_uids;
    this.max_connections = config.max_connections;
  }

  start(): NfsServerAddress {
    if (this.server !== null) return this.address();
    const reassemblers = new WeakMap<RuntimeSocket, RecordReassembler>();
    const queues = new WeakMap<RuntimeSocket, Promise<void>>();
    const openSockets = new Set<RuntimeSocket>();
    this.server = listenSocket({
      hostname: "127.0.0.1",
      port: this.port,
      socket: {
        open: (socket: RuntimeSocket) => {
          if (openSockets.size >= this.max_connections) {
            socket.end();
            return;
          }
          openSockets.add(socket);
          reassemblers.set(socket, new RecordReassembler(this.max_record_size));
          queues.set(socket, Promise.resolve());
        },
        data: (socket: RuntimeSocket, chunk: Uint8Array) => {
          const reassembler = reassemblers.get(socket) ?? new RecordReassembler(this.max_record_size);
          reassemblers.set(socket, reassembler);
          let records: Uint8Array[];
          try {
            records = reassembler.push(new Uint8Array(chunk));
          } catch {
            socket.end();
            return;
          }
          const prior = queues.get(socket) ?? Promise.resolve();
          const next = prior.then(async () => {
            for (const record of records) {
              const reply = await this.handleRecord(record);
              if (reply !== null) socket.write(encodeRecord(reply));
            }
          });
          queues.set(
            socket,
            next.catch(() => {
              socket.end();
            }),
          );
        },
        close: (socket: RuntimeSocket) => {
          openSockets.delete(socket);
          reassemblers.delete(socket);
          queues.delete(socket);
        },
        error: () => {},
      },
    });
    return this.address();
  }

  address(): NfsServerAddress {
    if (this.server === null) throw new FsDiagError(DiagCode.E_CONTRACT_VIOLATION, "NFS server is not started");
    return { hostname: this.server.hostname ?? "127.0.0.1", port: this.server.port ?? this.port };
  }

  stop(): void {
    void this.server?.stop(true);
    this.server = null;
  }

  private parseCall(record: Uint8Array): { readonly call: RpcCall } | { readonly reply: Uint8Array } | null {
    const reader = new XdrReader(record);
    let xid: number;
    try {
      xid = reader.uint32();
    } catch {
      return null;
    }
    const reply = new RpcReply(xid);
    try {
      const msgType = reader.uint32();
      if (msgType !== MSG_CALL) return null;
      const rpcVers = reader.uint32();
      if (rpcVers !== RPC_VERSION) return { reply: reply.deniedRpcMismatch() };
      const prog = reader.uint32();
      const vers = reader.uint32();
      const proc = reader.uint32();
      const credFlavor = reader.uint32();
      const credBody = reader.opaqueVariable(4096);
      if (credFlavor !== AUTH_UNIX) return { reply: reply.deniedAuth() };
      const cred = new XdrReader(credBody);
      cred.uint32();
      cred.string(255);
      const uid = cred.uint32();
      cred.uint32();
      cred.array((item) => item.uint32(), 64);
      if (!this.allowed_uids.has(uid)) return { reply: reply.deniedAuth() };
      const verifierFlavor = reader.uint32();
      reader.opaqueVariable(4096);
      if (verifierFlavor !== AUTH_NULL) return { reply: reply.deniedAuth() };
      return { call: { uid, xid, prog, vers, proc, args: reader } };
    } catch (error) {
      if (error instanceof FsDiagError && error.garbage_args) {
        const writer = reply.accepted(ACCEPT_GARBAGE_ARGS);
        return { reply: writer.build() };
      }
      throw error;
    }
  }

  private async handleRecord(record: Uint8Array): Promise<Uint8Array | null> {
    const parsed = this.parseCall(record);
    if (parsed === null) return null;
    if ("reply" in parsed) return parsed.reply;
    const call = parsed.call;
    const reply = new RpcReply(call.xid);
    try {
      if (call.prog === PROG_MOUNT) {
        if (call.vers !== MOUNT_VERSION) return this.progMismatch(reply, MOUNT_VERSION);
        return await this.handleMount(call, reply);
      }
      if (call.prog === PROG_NFS) {
        if (call.vers !== NFS_VERSION) return this.progMismatch(reply, NFS_VERSION);
        return await this.handleNfs(call, reply);
      }
      return reply.accepted(ACCEPT_PROG_UNAVAIL).build();
    } catch (error) {
      if (error instanceof FsDiagError && error.garbage_args) return new RpcReply(call.xid).accepted(ACCEPT_GARBAGE_ARGS).build();
      return new RpcReply(call.xid).accepted(ACCEPT_SYSTEM_ERR).build();
    }
  }

  private progMismatch(reply: RpcReply, version: number): Uint8Array {
    const writer = reply.accepted(ACCEPT_PROG_MISMATCH);
    writer.uint32(version).uint32(version);
    return writer.build();
  }

  protected async handleMount(call: RpcCall, reply: RpcReply): Promise<Uint8Array> {
    const writer = reply.accepted(ACCEPT_SUCCESS);
    switch (call.proc) {
      case 0:
        return writer.build();
      case 1: {
        const dirpath = call.args.string(1024);
        if (dirpath !== this.mount_path) {
          writer.uint32(2);
          return writer.build();
        }
        writer
          .uint32(0)
          .opaqueVariable(this.namespace.handleForPath("/"))
          .array([AUTH_UNIX], (item, flavor) => item.uint32(flavor));
        return writer.build();
      }
      case 2:
        writer.bool(false);
        return writer.build();
      case 3:
        call.args.string(1024);
        return writer.build();
      case 4:
        return writer.build();
      case 5:
        writer.bool(false);
        return writer.build();
      default:
        return procUnavail(call);
    }
  }

  protected async handleNfs(call: RpcCall, reply: RpcReply): Promise<Uint8Array> {
    if (call.proc === 0) return reply.accepted(ACCEPT_SUCCESS).build();
    if (call.proc > 21) return procUnavail(call);
    if (MUTATING_PROCS.includes(call.proc)) return this.handleMutating(call, reply);
    return this.dispatchReadProc(call, reply);
  }

  protected dispatchReadProc(call: RpcCall, reply: RpcReply): Promise<Uint8Array> | Uint8Array {
    const writer = reply.accepted(ACCEPT_SUCCESS);
    switch (call.proc) {
      case 1:
        return this.procGetattr(call, writer);
      case 3:
        return this.procLookup(call, writer);
      case 4:
        return this.procAccess(call, writer);
      case 5:
        return this.procReadlink(call, writer);
      case 6:
        return this.procRead(call, writer);
      case 16:
        return this.procReaddir(call, writer, false);
      case 17:
        return this.procReaddir(call, writer, true);
      case 18:
        return this.procFsstat(call, writer);
      case 19:
        return this.procFsinfo(call, writer);
      case 20:
        return this.procPathconf(call, writer);
      default:
        return procUnavail(call);
    }
  }
}
