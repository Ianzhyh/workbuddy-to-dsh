import { api } from './api';

/** 上游更新提醒偏好（localStorage，默认开启；关掉后控制台不弹提醒、也不再轮询）。 */
export const UPSTREAM_NOTIFY_KEY = 'wb.upstreamNotify';
export const UPSTREAM_NOTIFY_EVENT = 'wb:upstream-notify';

export function getUpstreamNotify(): boolean {
  try {
    return localStorage.getItem(UPSTREAM_NOTIFY_KEY) !== '0';
  } catch {
    return true;
  }
}

export function setUpstreamNotify(enabled: boolean): void {
  try {
    localStorage.setItem(UPSTREAM_NOTIFY_KEY, enabled ? '1' : '0');
  } catch {
    /* 隐私模式 / 配额满：仅本次会话生效 */
  }
  try {
    window.dispatchEvent(new CustomEvent(UPSTREAM_NOTIFY_EVENT, { detail: { enabled } }));
  } catch {
    /* 老环境没有 CustomEvent 构造器 */
  }
}

export interface UpstreamCommit {
  sha: string;
  date: string;
  message: string;
  url: string;
}

export interface UpstreamAutoUpdate {
  supported: boolean;
  reason: string;
}

export interface UpstreamStatus {
  ok: boolean;
  hasUpdate: boolean;
  checkedAt: string | null;
  error: string | null;
  commit: UpstreamCommit | null;
  disclaimer: string;
  autoUpdate?: UpstreamAutoUpdate;
}

export interface UpstreamUpdateResult {
  ok: boolean;
  updated?: boolean;
  upToDate?: boolean;
  from?: string;
  to?: string;
  sha?: string;
  error?: string;
}

export interface AppliedUpdate {
  ok: boolean;
  updated: boolean;
  upToDate?: boolean;
  to?: string;
  restarted?: boolean;
  error?: string;
}

/**
 * 一键更新（后台拉取 + 控制台自动重启）：不跳转 GitHub，页面轮询 /api/version
 * 直到 pid 变化（新进程起来）再交给调用方刷新页面。
 */
export async function applyUpstreamUpdate(): Promise<AppliedUpdate> {
  const before = await api<{ ok?: boolean; pid?: number }>('/api/version', { timeoutMs: 3000 });
  const oldPid = Number(before.pid) || 0;
  const r = await api<UpstreamUpdateResult>('/api/upstream-commits/update', { method: 'POST', timeoutMs: 180_000 });
  if (!r.ok) return { ok: false, updated: false, error: r.error || '' };
  if (r.upToDate) return { ok: true, updated: false, upToDate: true, to: r.sha };
  if (!r.updated) return { ok: true, updated: false, error: r.error };
  let restarted = false;
  if (oldPid > 0) {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => { setTimeout(resolve, 900); });
      const v = await api<{ ok?: boolean; pid?: number }>('/api/version', { timeoutMs: 1500 });
      if (v._httpOk && Number(v.pid) > 0 && Number(v.pid) !== oldPid) {
        restarted = true;
        break;
      }
    }
  }
  return { ok: true, updated: true, to: r.to, restarted };
}

export function formatUpstreamDate(iso: string | undefined, en: boolean): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return d.toLocaleString(en ? 'en-US' : 'zh-CN', { hour12: false });
  } catch {
    return iso;
  }
}
