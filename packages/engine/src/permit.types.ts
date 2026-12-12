import type { Principal, Taint } from "@capcli/protocol";

export interface PermitAuthContext {
  readonly bearerToken?: string | undefined;
  readonly peerUid?: number | undefined;
  readonly hostUid?: number | undefined;
  readonly verifiedIdentity?: string | undefined;
}

export interface AuthenticatedPermit {
  readonly id: string;
  readonly root_id: string;
  readonly principal: Principal;
  readonly taint: Taint;
  readonly scope_key: string;
  readonly rights: readonly string[];
  readonly turn_budget: number;
}

export interface PermitGrantInput {
  readonly root_id: string;
  readonly principal: Principal;
  readonly taint: Taint;
  readonly scope_key: string;
  readonly rights: readonly string[];
  readonly turn_budget: number;
  readonly webhook_resource?: string | undefined;
  readonly expires_at?: number | undefined;
}

export interface PermitGrantResult {
  readonly permit_id: string;
  readonly token: string;
  readonly root_id: string;
  readonly principal: Principal;
  readonly taint: Taint;
  readonly scope_key: string;
  readonly turn_budget: number;
}

export interface PermitSummary {
  readonly id: string;
  readonly root_id: string;
  readonly principal: Principal;
  readonly taint: Taint;
  readonly scope_key: string;
  readonly rights: readonly string[];
  readonly webhook_resource: string | null;
  readonly turn_budget: number;
  readonly paused_until: number | null;
  readonly expires_at: number | null;
  readonly revoked_at: number | null;
}
