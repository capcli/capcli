import { DiagCode, findDiagnosticCode, getDiagnosticExitCode } from "@capcli/protocol";
import type { DiagnosticCode } from "@capcli/protocol";

export type FsLocalDiagCode = "E_TOO_LARGE" | "E_READ_ONLY" | "E_EXIST" | "E_NOTDIR" | "E_NOENT" | "E_UNMAPPED_EDIT";
export type FsDiagCode = DiagnosticCode | FsLocalDiagCode;

const FS_LOCAL_DIAG_CODES: readonly FsLocalDiagCode[] = ["E_TOO_LARGE", "E_READ_ONLY", "E_EXIST", "E_NOTDIR", "E_NOENT", "E_UNMAPPED_EDIT"];

export const fsDiagCodeOf = (raw: string): FsDiagCode | undefined =>
  findDiagnosticCode(raw) ?? FS_LOCAL_DIAG_CODES.find((code) => code === raw);

export const NFS3_OK = 0;
export const NFS3ERR_PERM = 1;
export const NFS3ERR_NOENT = 2;
export const NFS3ERR_IO = 5;
export const NFS3ERR_ACCES = 13;
export const NFS3ERR_EXIST = 17;
export const NFS3ERR_NOTDIR = 20;
export const NFS3ERR_ISDIR = 21;
export const NFS3ERR_INVAL = 22;
export const NFS3ERR_FBIG = 27;
export const NFS3ERR_ROFS = 30;
export const NFS3ERR_NAMETOOLONG = 63;
export const NFS3ERR_NOTEMPTY = 66;
export const NFS3ERR_DQUOT = 69;
export const NFS3ERR_STALE = 70;
export const NFS3ERR_BADHANDLE = 10001;
export const NFS3ERR_BAD_COOKIE = 10003;
export const NFS3ERR_NOTSUPP = 10004;
export const NFS3ERR_TOOSMALL = 10005;
export const NFS3ERR_JUKEBOX = 10008;

const CODE_TO_NFS: Readonly<Partial<Record<FsDiagCode, number>>> = {
  [DiagCode.E_PERMISSION_DENIED]: NFS3ERR_ACCES,
  [DiagCode.E_TAINT_REJECTED]: NFS3ERR_ACCES,
  [DiagCode.E_SCOPE_DENIED]: NFS3ERR_ACCES,
  [DiagCode.E_PERMIT_INVALID]: NFS3ERR_ACCES,
  [DiagCode.E_PERMIT_REVOKED]: NFS3ERR_ACCES,
  [DiagCode.E_THRASH_COOLDOWN]: NFS3ERR_ACCES,
  [DiagCode.E_CONTRACT_VIOLATION]: NFS3ERR_INVAL,
  [DiagCode.E_SCHEMA_DRIFT]: NFS3ERR_INVAL,
  [DiagCode.E_BUDGET_EXHAUSTED]: NFS3ERR_DQUOT,
  [DiagCode.E_STALE_FENCE]: NFS3ERR_STALE,
  [DiagCode.E_CAS_DRIFT]: NFS3ERR_STALE,
  [DiagCode.E_HIDDEN_TARGET]: NFS3ERR_STALE,
  [DiagCode.E_FIELD_MASKED]: NFS3ERR_STALE,
  [DiagCode.E_CURSOR_EXPIRED]: NFS3ERR_STALE,
  [DiagCode.E_WORKER_TIMEOUT]: NFS3ERR_IO,
  [DiagCode.E_IO_UPSTREAM]: NFS3ERR_IO,
  [DiagCode.E_APPROVAL_REQUIRED]: NFS3ERR_JUKEBOX,
  [DiagCode.E_IO_AMBIGUOUS]: NFS3ERR_JUKEBOX,
  [DiagCode.E_WAIT_PARKED]: NFS3ERR_JUKEBOX,
  [DiagCode.E_NEEDS_INPUT]: NFS3ERR_JUKEBOX,
};

export function nfsStatusForDiag(code: FsDiagCode, exit_code?: number): number {
  const mapped = CODE_TO_NFS[code];
  if (mapped !== undefined) return mapped;
  if (exit_code === 4) return NFS3ERR_STALE;
  if (exit_code === 6) return NFS3ERR_JUKEBOX;
  return NFS3ERR_IO;
}

export function exitCodeForDiag(code: FsDiagCode, fallback?: number): number {
  if (fallback !== undefined) return fallback;
  const known = findDiagnosticCode(code);
  return known === undefined ? 5 : getDiagnosticExitCode(known);
}

export interface FsDiagErrorOptions {
  readonly remedy?: string | undefined;
  readonly nfs_status?: number | undefined;
  readonly exit_code?: number | undefined;
  readonly expected?: string | undefined;
  readonly actual?: string | undefined;
  readonly next_command?: string | undefined;
  readonly field_path?: string | undefined;
  readonly line?: number | undefined;
  readonly reported?: boolean | undefined;
  readonly garbage_args?: boolean | undefined;
}

export class FsDiagError extends Error {
  readonly code: FsDiagCode;
  readonly nfs_status: number;
  readonly exit_code: number;
  readonly remedy: string | undefined;
  readonly expected: string | undefined;
  readonly actual: string | undefined;
  readonly next_command: string | undefined;
  readonly field_path: string | undefined;
  readonly line: number | undefined;
  readonly reported: boolean;
  readonly garbage_args: boolean;

  constructor(code: FsDiagCode, message: string, options: FsDiagErrorOptions = {}) {
    super(message);
    this.name = "FsDiagError";
    this.code = code;
    this.exit_code = exitCodeForDiag(code, options.exit_code);
    this.nfs_status = options.nfs_status ?? nfsStatusForDiag(code, this.exit_code);
    this.remedy = options.remedy;
    this.expected = options.expected;
    this.actual = options.actual;
    this.next_command = options.next_command;
    this.field_path = options.field_path;
    this.line = options.line;
    this.reported = options.reported === true;
    this.garbage_args = options.garbage_args === true;
  }
}

const STATUS_TO_CODE: Readonly<Record<number, FsDiagCode>> = {
  [NFS3ERR_PERM]: DiagCode.E_PERMISSION_DENIED,
  [NFS3ERR_NOENT]: DiagCode.E_HIDDEN_TARGET,
  [NFS3ERR_IO]: DiagCode.E_IO_UPSTREAM,
  [NFS3ERR_ACCES]: DiagCode.E_PERMISSION_DENIED,
  [NFS3ERR_EXIST]: DiagCode.E_CONTRACT_VIOLATION,
  [NFS3ERR_NOTDIR]: DiagCode.E_CONTRACT_VIOLATION,
  [NFS3ERR_ISDIR]: DiagCode.E_CONTRACT_VIOLATION,
  [NFS3ERR_INVAL]: DiagCode.E_CONTRACT_VIOLATION,
  [NFS3ERR_FBIG]: DiagCode.E_BUDGET_EXHAUSTED,
  [NFS3ERR_ROFS]: DiagCode.E_PERMISSION_DENIED,
  [NFS3ERR_NAMETOOLONG]: DiagCode.E_CONTRACT_VIOLATION,
  [NFS3ERR_NOTEMPTY]: DiagCode.E_CONTRACT_VIOLATION,
  [NFS3ERR_DQUOT]: DiagCode.E_BUDGET_EXHAUSTED,
  [NFS3ERR_STALE]: DiagCode.E_STALE_FENCE,
  [NFS3ERR_BADHANDLE]: DiagCode.E_STALE_FENCE,
  [NFS3ERR_BAD_COOKIE]: DiagCode.E_STALE_FENCE,
  [NFS3ERR_NOTSUPP]: DiagCode.E_CONTRACT_VIOLATION,
  [NFS3ERR_TOOSMALL]: DiagCode.E_CONTRACT_VIOLATION,
  [NFS3ERR_JUKEBOX]: DiagCode.E_WAIT_PARKED,
};

export const fsStatusError = (nfs_status: number, message: string): FsDiagError =>
  new FsDiagError(STATUS_TO_CODE[nfs_status] ?? DiagCode.E_IO_UPSTREAM, message, {
    nfs_status,
    exit_code: nfs_status === NFS3ERR_STALE || nfs_status === NFS3ERR_BADHANDLE ? 4 : nfs_status === NFS3ERR_JUKEBOX ? 6 : 1,
  });
