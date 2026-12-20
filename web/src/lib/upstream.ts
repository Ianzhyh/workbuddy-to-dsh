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
  // 服务端持久化：插件面板的「更新」页读的是同一份偏好
  void api('/api/upstream-commits/prefs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ notify: enabled }),
    timeoutMs: 4000,
  }).catch(() => { /* 网络失败时本地偏好仍生效 */ });
}

/** 从服务端同步提醒偏好（插件面板 / 另一浏览器改过时保持两边一致）。 */
export async function syncUpstreamNotifyFromServer(): Promise<boolean> {
  const r = await api<{ ok?: boolean; notify?: boolean }>('/api/upstream-commits/prefs', { timeoutMs: 4000 });
  if (r._httpOk && r.ok && typeof r.notify === 'boolean') {
    const prev = getUpstreamNotify();
    try {
      localStorage.setItem(UPSTREAM_NOTIFY_KEY, r.notify ? '1' : '0');
    } catch { /* ignore */ }
    if (prev !== r.notify) {
      try {
        window.dispatchEvent(new CustomEvent(UPSTREAM_NOTIFY_EVENT, { detail: { enabled: r.notify } }));
      } catch { /* ignore */ }
    }
    return r.notify;
  }
  return getUpstreamNotify();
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
  /** 相对上次基准检测到的全部新提交（最新在前，上游 feed 一页最多 20 条）。 */
  commits?: UpstreamCommit[];
  commitsTruncated?: boolean;
  disclaimer: string;
  autoUpdate?: UpstreamAutoUpdate;
}

/** 弹窗/设置页最多逐条列出多少个提交，超出后只显示总数与剩余数量。 */
export const UPSTREAM_COMMIT_LIMIT = 10;

/** 把 git 预览结果（short/date/subject）归一成和 UpstreamCommit 同形，便于统一渲染。 */
export function previewCommitsAsUpstream(preview: UpstreamPreview | null | undefined): UpstreamCommit[] {
  if (!preview?.ok || preview.upToDate !== false || !Array.isArray(preview.commits)) return [];
  return preview.commits.map((c) => ({
    sha: c.short || '',
    date: c.date || '',
    message: c.subject || '',
    url: '',
  }));
}

export interface UpstreamPreviewCommit {
  short: string;
  date: string;
  subject: string;
}

export interface UpstreamPreview {
  ok: boolean;
  supported?: boolean;
  dirty?: boolean;
  upToDate?: boolean;
  canFastForward?: boolean;
  from?: string;
  to?: string;
  commits?: UpstreamPreviewCommit[];
  shortstat?: string;
  error?: string;
}

export interface UpdateJob {
  id: string;
  action?: 'update' | 'rollback' | string;
  state: 'running' | 'done' | 'error';
  stage: string;
  progress: number;
  startedAt: string;
  finishedAt?: string | null;
  from?: string;
  to?: string;
  error?: string;
  upToDate?: boolean;
  preserveLocal?: boolean;
  preserved?: { dirty?: boolean; merged?: boolean } | null;
}

export interface UpdateHistoryEntry {
  at: string;
  action?: 'update' | 'rollback' | string;
  from?: string;
  to?: string;
  status: 'restarting' | 'ok' | 'failed' | 'rolled-back' | string;
  error?: string;
  finishedAt?: string;
  pid?: number;
}

export interface UpdateStatusResponse {
  ok: boolean;
  job: UpdateJob | null;
  history: UpdateHistoryEntry[];
  capability?: UpstreamAutoUpdate;
}

export interface AppliedUpdate {
  ok: boolean;
  updated: boolean;
  upToDate?: boolean;
  to?: string;
  restarted?: boolean;
  preserved?: { dirty?: boolean; merged?: boolean } | null;
  error?: string;
}

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

async function currentPid(): Promise<number> {
  const v = await api<{ ok?: boolean; pid?: number }>('/api/version', { timeoutMs: 3000 });
  return Number(v.pid) || 0;
}

async function waitForRestart(oldPid: number, timeoutMs: number): Promise<boolean> {
  if (!oldPid) return false;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(800);
    const v = await api<{ ok?: boolean; pid?: number }>('/api/version', { timeoutMs: 1500 });
    if (v._httpOk && Number(v.pid) > 0 && Number(v.pid) !== oldPid) return true;
  }
  return false;
}

async function pollJob(
  start: {
    ok?: boolean;
    started?: boolean;
    alreadyRunning?: boolean;
    job?: UpdateJob;
    updated?: boolean;
    upToDate?: boolean;
    to?: string;
    error?: string;
  },
  oldPid: number,
  onProgress?: (job: UpdateJob) => void,
): Promise<AppliedUpdate> {
  if (start.started !== true && start.updated !== true && start.upToDate !== true) {
    return { ok: false, updated: false, error: start.error || '' };
  }
  // 兼容旧服务端的同步返回（updated/upToDate 直接带回结果）
  if (start.updated === true && start.started !== true) {
    const restarted = await waitForRestart(oldPid, 32000);
    return { ok: true, updated: true, to: start.to, restarted };
  }
  if (start.upToDate === true && start.started !== true) {
    return { ok: true, updated: false, upToDate: true, to: start.to };
  }

  let lastJob: UpdateJob | null = start.job || null;
  if (lastJob) onProgress?.(lastJob);
  if (lastJob && lastJob.state === 'error') {
    return { ok: false, updated: false, error: lastJob.error || '' };
  }
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    await sleep(400);
    const st = await api<UpdateStatusResponse>('/api/upstream-commits/update/status', { timeoutMs: 3000 });
    if (!st._httpOk) {
      // 控制台正在重启（端口暂时不可达）→ 进入等待新 pid 阶段
      break;
    }
    if (st.job) {
      lastJob = st.job;
      onProgress?.(st.job);
      if (st.job.state === 'error') {
        return { ok: false, updated: false, error: st.job.error || '' };
      }
      if (st.job.state === 'done') {
        if (st.job.upToDate) return { ok: true, updated: false, upToDate: true, to: st.job.to };
        return { ok: true, updated: false, error: st.job.error || '' };
      }
      if (st.job.stage === 'restarting-console') break;
    }
  }
  const restarted = await waitForRestart(oldPid, 34_000);
  if (!restarted && lastJob && lastJob.state === 'running' && lastJob.stage !== 'restarting-console') {
    return { ok: false, updated: false, error: '更新任务超时，请稍后在设置页查看记录' };
  }
  return { ok: true, updated: true, to: lastJob?.to, restarted, preserved: lastJob?.preserved || null };
}

/** 更新前预览：fetch 后返回会带来的提交列表与改动规模（不修改工作区）。 */
export async function fetchUpstreamPreview(): Promise<UpstreamPreview> {
  return api<UpstreamPreview>('/api/upstream-commits/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    timeoutMs: 70_000,
  });
}

/** 更新任务状态 + 历史 + 能力（设置页用）。 */
export async function fetchUpdateStatus(): Promise<UpdateStatusResponse> {
  const r = await api<UpdateStatusResponse>('/api/upstream-commits/update/status', { timeoutMs: 5000 });
  return {
    ok: r._httpOk === true && r.ok !== false,
    job: r.job || null,
    history: Array.isArray(r.history) ? r.history : [],
    capability: r.capability,
  };
}

/**
 * 一键更新（后台任务 + 控制台自动重启）：立即返回 started，随后轮询阶段/进度，
 * 等新控制台进程起来（pid 变化）再交给调用方刷新页面。
 * `opts.preserveLocal`：本地有未提交改动/本地提交时，经用户确认后暂存+合并保留。
 */
export async function applyUpstreamUpdate(
  onProgress?: (job: UpdateJob) => void,
  opts: { preserveLocal?: boolean } = {},
): Promise<AppliedUpdate> {
  const oldPid = await currentPid();
  const start = await api<{
    ok?: boolean; started?: boolean; alreadyRunning?: boolean; job?: UpdateJob;
    updated?: boolean; upToDate?: boolean; to?: string; error?: string;
  }>('/api/upstream-commits/update', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ preserveLocal: opts.preserveLocal === true }),
    timeoutMs: 30_000,
  });
  return pollJob(start, oldPid, onProgress);
}

/** 回滚到上一版本（同样后台任务 + 自动重启）。 */
export async function applyUpstreamRollback(sha: string, onProgress?: (job: UpdateJob) => void): Promise<AppliedUpdate> {
  const oldPid = await currentPid();
  const start = await api<{
    ok?: boolean; started?: boolean; alreadyRunning?: boolean; job?: UpdateJob;
    updated?: boolean; upToDate?: boolean; to?: string; error?: string;
  }>('/api/upstream-commits/rollback', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sha }),
    timeoutMs: 30_000,
  });
  return pollJob(start, oldPid, onProgress);
}

export const UPDATE_STAGE_LABELS: Record<string, { zh: string; en: string }> = {
  preflight: { zh: '检查工作区', en: 'Checking workspace' },
  fetching: { zh: '拉取上游提交', en: 'Fetching upstream' },
  merging: { zh: '快进合并代码', en: 'Fast-forwarding code' },
  'restarting-bridge': { zh: '重启桥服务', en: 'Restarting bridge' },
  'restarting-console': { zh: '重启控制台', en: 'Restarting console' },
  done: { zh: '完成', en: 'Done' },
};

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
