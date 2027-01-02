import { FFIType, dlopen, ptr, read } from "bun:ffi";
import { CapcliDomainError, DiagCode, createCapcliError, decodeFail } from "@capcli/protocol";
import { assertFfiAbiSupported } from "./ffi.adapter.js";

export interface PipeSecurityLib {
  readonly convertStringSecurityDescriptor: (sddl: Buffer, revision: number, sdOut: BigUint64Array, sizeOut: Uint32Array) => number;
  readonly getSecurityDescriptorDacl: (sd: bigint, present: Int32Array, daclOut: BigUint64Array, defaulted: Int32Array) => number;
  readonly setSecurityInfo: (
    handle: bigint,
    objectType: number,
    securityInfo: number,
    owner: null,
    group: null,
    dacl: bigint,
    sacl: null,
  ) => number;
  readonly getSecurityInfo: (handle: bigint, objectType: number, securityInfo: number, sdOut: BigUint64Array) => number;
  readonly convertSecurityDescriptorToString: (sd: bigint, revision: number, securityInfo: number) => string | null;
  readonly createFile: (name: Buffer, access: number, shareMode: number, disposition: number, flags: number) => bigint;
  readonly waitNamedPipe: (name: Buffer, timeoutMs: number) => number;
  readonly closeHandle: (handle: bigint) => number;
  readonly getLastError: () => number;
  readonly localFree: (value: bigint) => bigint;
}

const PIPE_OWNER_ONLY_SDDL = "D:P(A;;GA;;;OW)(A;;GA;;;SY)";
const SDDL_REVISION_1 = 1;
const SE_KERNEL_OBJECT = 6;
const DACL_SECURITY_INFORMATION = 0x00000004;
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;
const READ_CONTROL = 0x00020000;
const WRITE_DAC = 0x00040000;
const SYNCHRONIZE = 0x00100000;
const OPEN_EXISTING = 3;
const ERROR_PIPE_BUSY = 231;
const INVALID_HANDLE_VALUE = 0xffffffffffffffffn;

export function assertPipeFfiAbiSupported(arch: string): void {
  assertFfiAbiSupported(
    arch,
    `named pipe DACL FFI unavailable on ${arch} (unsupported pointer-width ABI; requires a 64-bit x64/arm64 process); refusing to serve under the default DACL`,
  );
}

const releaseQuietly = (release: () => void): void => {
  try {
    release();
  } catch {
    return;
  }
};

let pipeSecurityLib: PipeSecurityLib | undefined;

export const loadPipeSecurityLib = (): PipeSecurityLib => {
  if (pipeSecurityLib !== undefined) return pipeSecurityLib;
  assertPipeFfiAbiSupported(process.arch);
  const advapi = dlopen("advapi32.dll", {
    ConvertStringSecurityDescriptorToSecurityDescriptorW: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    ConvertSecurityDescriptorToStringSecurityDescriptorW: {
      args: [FFIType.u64, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    GetSecurityDescriptorDacl: { args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    GetSecurityInfo: {
      args: [FFIType.u64, FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.u32,
    },
    SetSecurityInfo: {
      args: [FFIType.u64, FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr],
      returns: FFIType.u32,
    },
  });
  const kernel = dlopen("kernel32.dll", {
    CreateFileW: {
      args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr],
      returns: FFIType.u64,
    },
    WaitNamedPipeW: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
    GetLastError: { args: [], returns: FFIType.u32 },
    LocalFree: { args: [FFIType.u64], returns: FFIType.u64 },
  });
  pipeSecurityLib = {
    convertStringSecurityDescriptor: (sddl, revision, sdOut, sizeOut) =>
      advapi.symbols.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(sddl), revision, ptr(sdOut), ptr(sizeOut)),
    getSecurityDescriptorDacl: (sd, present, daclOut, defaulted) =>
      advapi.symbols.GetSecurityDescriptorDacl(sd, ptr(present), ptr(daclOut), ptr(defaulted)),
    setSecurityInfo: (handle, objectType, securityInfo, owner, group, dacl, sacl) =>
      advapi.symbols.SetSecurityInfo(handle, objectType, securityInfo, owner, group, dacl, sacl),
    getSecurityInfo: (handle, objectType, securityInfo, sdOut) =>
      advapi.symbols.GetSecurityInfo(handle, objectType, securityInfo, null, null, null, null, ptr(sdOut)),
    convertSecurityDescriptorToString: (sd, revision, securityInfo) => {
      const stringOut = new BigUint64Array(1);
      const lengthOut = new Uint32Array(1);
      const ok = advapi.symbols.ConvertSecurityDescriptorToStringSecurityDescriptorW(
        sd,
        revision,
        securityInfo,
        ptr(stringOut),
        ptr(lengthOut),
      );
      const textPtr = stringOut[0];
      if (ok === 0 || textPtr === undefined || textPtr === 0n) {
        if (textPtr !== undefined && textPtr !== 0n) releaseQuietly(() => kernel.symbols.LocalFree(textPtr));
        return null;
      }
      try {
        const units: number[] = [];
        for (let offset = 0; offset < 16_384; offset += 2) {
          const unit = read.u16(Number(textPtr), offset);
          if (unit === 0) break;
          units.push(unit);
        }
        return String.fromCharCode(...units);
      } finally {
        releaseQuietly(() => kernel.symbols.LocalFree(textPtr));
      }
    },
    createFile: (name, access, shareMode, disposition, flags) =>
      kernel.symbols.CreateFileW(ptr(name), access, shareMode, null, disposition, flags, null),
    waitNamedPipe: (name, timeoutMs) => kernel.symbols.WaitNamedPipeW(ptr(name), timeoutMs),
    closeHandle: (handle) => kernel.symbols.CloseHandle(handle),
    getLastError: () => kernel.symbols.GetLastError(),
    localFree: (value) => kernel.symbols.LocalFree(value),
  };
  return pipeSecurityLib;
};

type PipeDaclFail = (reason: string) => never;

const utf16z = (text: string): Buffer => Buffer.from(`${text}\0`, "utf16le");

const convertOwnerOnlySddl = (lib: PipeSecurityLib, fail: PipeDaclFail): bigint => {
  const sdOut = new BigUint64Array(1);
  const sizeOut = new Uint32Array(1);
  let converted: number;
  try {
    converted = lib.convertStringSecurityDescriptor(utf16z(PIPE_OWNER_ONLY_SDDL), SDDL_REVISION_1, sdOut, sizeOut);
  } catch (err) {
    const allocated = sdOut[0];
    if (allocated !== undefined && allocated !== 0n) releaseQuietly(() => lib.localFree(allocated));
    throw err;
  }
  const sd = sdOut[0];
  if (converted === 0 || sd === undefined || sd === 0n) {
    if (sd !== undefined && sd !== 0n) releaseQuietly(() => lib.localFree(sd));
    fail(`SDDL conversion failed error=${lib.getLastError()}`);
  }
  return sd ?? 0n;
};

const extractPipeDacl = (lib: PipeSecurityLib, securityDescriptor: bigint, fail: PipeDaclFail): bigint => {
  const present = new Int32Array(1);
  const daclOut = new BigUint64Array(1);
  const defaulted = new Int32Array(1);
  const got = lib.getSecurityDescriptorDacl(securityDescriptor, present, daclOut, defaulted);
  const dacl = daclOut[0];
  if (got === 0 || present[0] === 0 || dacl === undefined || dacl === 0n) fail(`DACL extraction failed error=${lib.getLastError()}`);
  return dacl ?? 0n;
};

const openPipeHandle = (lib: PipeSecurityLib, pipePath: string, fail: PipeDaclFail): bigint => {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const handle = lib.createFile(utf16z(pipePath), READ_CONTROL | WRITE_DAC | SYNCHRONIZE, 0, OPEN_EXISTING, 0);
    if (handle !== 0n && handle !== INVALID_HANDLE_VALUE) return handle;
    const error = lib.getLastError();
    if (error !== ERROR_PIPE_BUSY) fail(`CreateFileW failed error=${error}`);
    if (lib.waitNamedPipe(utf16z(pipePath), 1000) === 0) fail(`WaitNamedPipeW failed error=${lib.getLastError()}`);
  }
  return fail("pipe stayed busy while applying DACL");
};

const assertOwnerOnlyReadback = (lib: PipeSecurityLib, handle: bigint, fail: PipeDaclFail): void => {
  const sdOut = new BigUint64Array(1);
  try {
    const rc = lib.getSecurityInfo(handle, SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION, sdOut);
    const sd = sdOut[0];
    if (rc !== 0 || sd === undefined || sd === 0n) fail(`GetSecurityInfo rc=${rc}`);
    const sddl = lib.convertSecurityDescriptorToString(sd ?? 0n, SDDL_REVISION_1, DACL_SECURITY_INFORMATION);
    if (sddl === null) fail(`SDDL readback conversion failed error=${lib.getLastError()}`);
    const text = sddl ?? "";
    if (!text.startsWith("D:P") || /;;;(WD|AU|AN|BU|IU|NU)\)/.test(text)) fail(`DACL readback is not owner-only: ${text}`);
  } finally {
    const sd = sdOut[0];
    if (sd !== undefined && sd !== 0n) releaseQuietly(() => lib.localFree(sd));
  }
};

export function applyOwnerOnlyPipeDacl(lib: PipeSecurityLib, pipePath: string): void {
  const fail: PipeDaclFail = decodeFail(DiagCode.E_SANDBOX_UNAVAILABLE, "engine");
  let securityDescriptor = 0n;
  let handle = 0n;
  try {
    securityDescriptor = convertOwnerOnlySddl(lib, fail);
    const dacl = extractPipeDacl(lib, securityDescriptor, fail);
    handle = openPipeHandle(lib, pipePath, fail);
    const rc = lib.setSecurityInfo(
      handle,
      SE_KERNEL_OBJECT,
      (DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION) >>> 0,
      null,
      null,
      dacl,
      null,
    );
    if (rc !== 0) fail(`SetSecurityInfo rc=${rc}`);
    assertOwnerOnlyReadback(lib, handle, fail);
  } catch (err) {
    let reason = String(err);
    if (err instanceof CapcliDomainError) reason = err.diagnostic.remedy;
    else if (err instanceof Error) reason = err.message;
    throw createCapcliError({
      code: DiagCode.E_SANDBOX_UNAVAILABLE,
      remedy: `named pipe owner-only DACL unavailable (${reason}); refusing to serve ${pipePath} under the default DACL`,
      culprit: "engine",
    });
  } finally {
    if (handle !== 0n && handle !== INVALID_HANDLE_VALUE) releaseQuietly(() => lib.closeHandle(handle));
    if (securityDescriptor !== 0n) releaseQuietly(() => lib.localFree(securityDescriptor));
  }
}
