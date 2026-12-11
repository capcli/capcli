import { type JcsObject, UnimplementedError } from "@capcli/protocol";
import type { ViewDefinition, ViewEnvelope, ViewPagination, ViewQueryInput } from "./driver.types";

export function bindViewScopeParamsCore(_sqlParams: JcsObject, _scopeKey: string, _optionalParams: readonly string[]): JcsObject {
  throw new UnimplementedError("view.bindScopeParams");
}

export function buildViewPaginationCore(
  _rows: readonly JcsObject[],
  _limit: number,
  _keyCol: string,
): { readonly items: readonly JcsObject[]; readonly pagination: ViewPagination } {
  throw new UnimplementedError("view.buildPagination");
}

export function computeViewResultHashCore(
  _items: readonly JcsObject[],
  _pagination: ViewPagination,
  _volatileCols: readonly string[],
): string {
  throw new UnimplementedError("view.computeResultHash");
}

export function buildViewEnvelopeCore(_def: ViewDefinition, _input: ViewQueryInput, _canonicalParams: string): ViewEnvelope {
  throw new UnimplementedError("view.executeQuery");
}
