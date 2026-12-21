export interface QuotaPackageInput {
  name?: string;
  remain?: number;
  size?: number;
  monthly?: boolean;
  expiresAt?: string;
}

export interface QuotaBatch {
  expiresAt: string;
  ms: number;
  remain: number;
  size: number;
  count: number;
}

export interface QuotaPackageGroup {
  key: string;
  name: string;
  monthly: boolean;
  remain: number;
  size: number;
  count: number;
  expiries: QuotaBatch[];
  nearest: QuotaBatch | null;
}

export function parseQuotaExpiryMs(value: unknown): number;
export function localDayStart(ms: number): number;
export function quotaDaysUntil(ms: number, now?: number): number | null;
export function quotaQty(n: unknown, en?: boolean): string;
export function fmtQuotaDay(ms: number, now?: number): string;
export function fmtQuotaRelative(days: number | null | undefined, en?: boolean): string;
export function quotaPct(remain: unknown, size: unknown): number;
export function quotaTone(remain: unknown, size: unknown): 'bad' | 'warn' | 'ok';
export function groupQuotaPackages(packages: QuotaPackageInput[] | null | undefined): QuotaPackageGroup[];
