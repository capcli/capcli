import { DiagCode, findDiagnosticCode, getDiagnosticExitCode } from "@capcli/protocol";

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

const CODE_TO_NFS: Readonly<Record<string, number>> = {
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

export function nfsStatusForDiag(code: string, exitCode?: number): number {
  const mapped = CODE_TO_NFS[code];
  if (mapped !== undefined) return mapped;
  if (exitCode === 4) return NFS3ERR_STALE;
  if (exitCode === 6) return NFS3ERR_JUKEBOX;
  return NFS3ERR_IO;
}

export function exitCodeForDiag(code: string, fallback?: number): number {
  if (fallback !== undefined) return fallback;
  const known = findDiagnosticCode(code);
  return known === undefined ? 5 : getDiagnosticExitCode(known);
}

export interface FsDiagErrorOptions {
  readonly remedy?: string | undefined;
  readonly nfsStatus?: number | undefined;
  readonly exitCode?: number | undefined;
  readonly expected?: string | undefined;
  readonly actual?: string | undefined;
  readonly nextCommand?: string | undefined;
  readonly fieldPath?: string | undefined;
  readonly line?: number | undefined;
  readonly reported?: boolean | undefined;
  readonly garbageArgs?: boolean | undefined;
}

export class FsDiagError extends Error {
  readonly code: string;
  readonly nfsStatus: number;
  readonly exitCode: number;
  readonly remedy: string | undefined;
  readonly expected: string | undefined;
  readonly actual: string | undefined;
  readonly nextCommand: string | undefined;
  readonly fieldPath: string | undefined;
  readonly line: number | undefined;
  readonly reported: boolean;
  readonly garbageArgs: boolean;

  constructor(code: string, message: string, options: FsDiagErrorOptions = {}) {
    super(message);
    this.name = "FsDiagError";
    this.code = code;
    this.exitCode = exitCodeForDiag(code, options.exitCode);
    this.nfsStatus = options.nfsStatus ?? nfsStatusForDiag(code, this.exitCode);
    this.remedy = options.remedy;
    this.expected = options.expected;
    this.actual = options.actual;
    this.nextCommand = options.nextCommand;
    this.fieldPath = options.fieldPath;
    this.line = options.line;
    this.reported = options.reported === true;
    this.garbageArgs = options.garbageArgs === true;
  }
}

const STATUS_TO_CODE: Readonly<Record<number, string>> = {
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

export const fsStatusError = (nfsStatus: number, message: string): FsDiagError =>
  new FsDiagError(STATUS_TO_CODE[nfsStatus] ?? DiagCode.E_IO_UPSTREAM, message, {
    nfsStatus,
    exitCode: nfsStatus === NFS3ERR_STALE || nfsStatus === NFS3ERR_BADHANDLE ? 4 : nfsStatus === NFS3ERR_JUKEBOX ? 6 : 1,
  });
