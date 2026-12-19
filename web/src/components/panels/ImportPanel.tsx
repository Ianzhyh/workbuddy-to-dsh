import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Download,
  FolderOpen,
  History,
  RefreshCw,
  Users,
} from 'lucide-react';
import { useI18n } from '../../lib/i18n';
import { api } from '../../lib/api';
import { useDialog } from '../ui/Dialog';
import { Collapse } from '../ui/Collapse';
import { Panel, SkeletonBlock } from '../ui/Panel';

/** 盘点/导入超时（与插件面板一致：冷盘点/批量导入可能远超默认 20 秒）。 */
const IMPORT_SCAN_TIMEOUT_MS = 180_000;
const IMPORT_RUN_TIMEOUT_MS = 15 * 60_000;

/* ───────────────── 类型 ───────────────── */

interface ImportSession {
  sessionId: string;
  title: string;
  msgs: number;
  exists: boolean;
}

interface ImportGroup {
  cwd: string;
  count: number;
  msgs: number;
  imported: number;
  sessions: ImportSession[];
}

interface ImportUser {
  userId: string;
  shortId: string;
  nickname: string;
  displayName: string;
  isLocalOnly?: boolean;
  groups: ImportGroup[];
}

interface ImportClient {
  clientId: string;
  clientName: string;
  users: ImportUser[];
}

interface ImportIndex {
  ok: boolean;
  total: number;
  imported: number;
  clients: ImportClient[];
  detected?: Array<{ id: string; name: string; nameEn: string; path: string; supported: boolean }>;
  error?: string;
}

interface ImportResultItem {
  sessionId: string;
  title?: string;
  clientId?: string;
  status?: string;
  error?: string;
  backup?: string;
}

interface ImportResult {
  ok: boolean;
  action?: string;
  imported?: number;
  skipped?: number;
  failed?: number;
  backups?: number;
  msgs?: number;
  needRestart?: boolean;
  error?: string;
  items?: ImportResultItem[];
  groups?: Array<Record<string, unknown>>;
  moved?: number;
  renamed?: number;
  removed?: number;
}

/* ───────────────── 小组件 ───────────────── */

/** 折叠三角 + 标题，整行可点。 */
function TwistRow({
  open,
  onToggle,
  children,
  meta,
  action,
  checked,
  onCheck,
  checkDisabled,
}: {
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
  meta?: React.ReactNode;
  action?: React.ReactNode;
  checked?: boolean;
  onCheck?: (next: boolean) => void;
  checkDisabled?: boolean;
}) {
  return (
    <div className="wb-imp-head">
      {onCheck ? (
        <input
          type="checkbox"
          className="wb-imp-check"
          checked={Boolean(checked)}
          disabled={checkDisabled}
          onChange={(e) => onCheck(e.target.checked)}
          aria-label="select"
        />
      ) : null}
      <button
        type="button"
        className="wb-imp-twisty"
        onClick={onToggle}
        aria-expanded={open}
      >
        <ChevronRight
          className={`wb-imp-caret h-[13px] w-[13px] shrink-0${open ? ' open' : ''}`}
          strokeWidth={2}
        />
        {children}
      </button>
      {meta ? <span className="wb-imp-meta">{meta}</span> : null}
      {action}
    </div>
  );
}

/* ───────────────── 主面板 ───────────────── */

const KEY = (kind: string, ...parts: string[]) => `${kind}:${parts.join('|')}`;

export function ImportPanel() {
  const { t } = useI18n();
  const { confirm } = useDialog();
  const [data, setData] = useState<ImportIndex | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [lastResult, setLastResult] = useState<ImportResult | null>(null);
  const [keyword, setKeyword] = useState('');
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [force, setForce] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      /*
       * 必须走 `api()`：服务端对 `/api/import` 的 GET/POST 都要求面板头
       * `x-workbuddy-panel: 1`（防止同机网页/跨站简单请求触发导入或读会话清单）。
       * 旧实现用裸 fetch，POST 一律 403（导入/合并整块功能不可用），GET 也会被挡。
       */
      const json = await api<ImportIndex>('/api/import', { timeoutMs: IMPORT_SCAN_TIMEOUT_MS });
      if (json?.ok) setData(json);
      else setError(json?.error || `HTTP ${json._status ?? ''}`);
    } catch (e) {
      setError(String((e as Error)?.message || e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleOpen = (k: string) => {
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  };

  /* 摊平，便于统计与选择 */
  const allSessions = useMemo(() => {
    const out: Array<ImportSession & { clientId: string; userId: string; cwd: string; nickname: string }> = [];
    for (const c of data?.clients || []) {
      for (const u of c.users) {
        for (const g of u.groups) {
          for (const s of g.sessions) {
            out.push({ ...s, clientId: c.clientId, userId: u.userId, cwd: g.cwd, nickname: u.nickname });
          }
        }
      }
    }
    return out;
  }, [data]);

  const keyOf = (s: { clientId: string; sessionId: string }) => `${s.clientId}:${s.sessionId}`;

  const match = useCallback(
    (s: { title: string; cwd: string; sessionId: string; userId: string; nickname: string }) => {
      if (!keyword.trim()) return true;
      const k = keyword.trim().toLowerCase();
      return (
        String(s.title || '').toLowerCase().includes(k) ||
        String(s.cwd || '').toLowerCase().includes(k) ||
        String(s.sessionId || '').toLowerCase().includes(k) ||
        String(s.userId || '').toLowerCase().includes(k) ||
        String(s.nickname || '').toLowerCase().includes(k)
      );
    },
    [keyword],
  );

  const pickedList = useMemo(() => [...picked], [picked]);
  const pickedMsgs = useMemo(
    () => allSessions.filter((s) => picked.has(keyOf(s))).reduce((n, s) => n + s.msgs, 0),
    [allSessions, picked],
  );

  const toggleOne = (s: { clientId: string; sessionId: string }) => {
    setPicked((prev) => {
      const next = new Set(prev);
      const k = keyOf(s);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  };

  const toggleMany = useCallback(
    (items: Array<{ clientId: string; sessionId: string; exists: boolean }>) => {
      const selectable = items.filter((s) => force || !s.exists);
      const allIn = selectable.length > 0 && selectable.every((s) => picked.has(keyOf(s)));
      setPicked((prev) => {
        const next = new Set(prev);
        for (const s of selectable) {
          const k = keyOf(s);
          if (allIn) next.delete(k);
          else next.add(k);
        }
        return next;
      });
    },
    [force, picked],
  );

  const postImport = async (body: Record<string, unknown>): Promise<ImportResult> => {
    return api<ImportResult>('/api/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: IMPORT_RUN_TIMEOUT_MS,
    });
  };

  const runImport = async (body: Record<string, unknown>) => {
    setBusy(true);
    setMsg('');
    setLastResult(null);
    try {
      const json = await postImport({ ...body, ...(force ? { force: true } : {}) });
      if (json?.ok) {
        setLastResult(json);
        setMsg(
          `${t('已导入', 'Imported')} ${json.imported ?? 0} · ${t('跳过', 'skipped')} ${json.skipped ?? 0} · ${t('失败', 'failed')} ${json.failed ?? 0}` +
            (json.backups ? ` · ${t('已备份', 'backed up')} ${json.backups}` : '') +
            (json.needRestart ? ` — ${t('重启 dsh 后可见', 'restart dsh to see them')}` : ''),
        );
        setPicked(new Set());
        await load();
      } else {
        setMsg(`${t('导入失败', 'Import failed')}: ${json?.error || ''}`);
      }
    } catch (e) {
      setMsg(`${t('导入失败', 'Import failed')}: ${String((e as Error)?.message || e)}`);
    } finally {
      setBusy(false);
    }
  };

  /* 整理重复会话目录：先 dryRun 预览，用户确认后再真正移动 */
  const handleMerge = async () => {
    setBusy(true);
    setMsg('');
    setLastResult(null);
    try {
      const dry = await postImport({ action: 'merge', dryRun: true });
      if (!dry?.ok) {
        setMsg(`${t('整理失败', 'Merge failed')}: ${dry?.error || ''}`);
        return;
      }
      const groups = Array.isArray(dry.groups) ? dry.groups : [];
      if (!groups.length) {
        setMsg(t('没有发现重复的会话目录。', 'No duplicate session directories found.'));
        return;
      }
      const go = await confirm(t(
        `发现 ${groups.length} 组重复目录：将移动 ${dry.moved || 0} 个会话、重命名 ${dry.renamed || 0} 个重名会话、删除 ${dry.removed || 0} 个空目录。继续？`,
        `Found ${groups.length} duplicate directory group(s): ${dry.moved || 0} chat(s) will be moved, ${dry.renamed || 0} renamed, ${dry.removed || 0} empty dir(s) removed. Continue?`,
      ));
      if (!go) return;
      const done = await postImport({ action: 'merge' });
      if (done?.ok) {
        setMsg(
          t(
            `已合并 ${groups.length} 组 · 移动 ${done.moved || 0} · 重命名 ${done.renamed || 0} · 删除空目录 ${done.removed || 0}`,
            `Merged ${groups.length} group(s) · moved ${done.moved || 0} · renamed ${done.renamed || 0} · removed ${done.removed || 0}`,
          ) + (done.needRestart ? ` — ${t('重启 dsh 后可见', 'restart dsh to see them')}` : ''),
        );
        await load();
      } else {
        setMsg(`${t('整理失败', 'Merge failed')}: ${done?.error || ''}`);
      }
    } catch (e) {
      setMsg(`${t('整理失败', 'Merge failed')}: ${String((e as Error)?.message || e)}`);
    } finally {
      setBusy(false);
    }
  };

  /* ───────── 渲染 ───────── */

  if (loading && !data) {
    return (
      <Panel id="sec-import" title={t('对话导入', 'Import chats')} icon={<History className="h-4 w-4" />}>
        <SkeletonBlock lines={4} />
      </Panel>
    );
  }

  if (error) {
    return (
      <Panel id="sec-import" title={t('对话导入', 'Import chats')} icon={<History className="h-4 w-4" />}>
        <div className="wb-imp-alert bad">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
        <button type="button" className="wb-imp-btn mt-3" onClick={() => void load()}>
          <RefreshCw className="h-3.5 w-3.5" />
          {t('重试', 'Retry')}
        </button>
      </Panel>
    );
  }

  const clients = data?.clients || [];
  const totalMsgs = allSessions.reduce((n, s) => n + s.msgs, 0);
  const importable = allSessions.filter((s) => !s.exists).length;

  const renderSession = (s: ImportSession, clientId: string) => (
    <label key={s.sessionId} className={`wb-imp-row${s.exists ? ' done' : ''}`}>
      <input
        type="checkbox"
        className="wb-imp-check"
        checked={picked.has(keyOf({ clientId, sessionId: s.sessionId }))}
        disabled={s.exists && !force}
        onChange={() => toggleOne({ clientId, sessionId: s.sessionId })}
      />
      <span className="wb-imp-row-title">{s.title || t('(无标题)', '(untitled)')}</span>
      <span className="wb-imp-row-meta">
        {s.msgs}
        {t(' 条', ' msgs')}
        {s.exists ? t(' · 已导入', ' · done') : ''}
      </span>
    </label>
  );

  const searchActive = Boolean(keyword.trim());
  const matchSessions = (g: ImportGroup, userId: string, nickname: string) =>
    g.sessions.filter((s) => match({ ...s, cwd: g.cwd, userId, nickname }));

  const renderGroup = (g: ImportGroup, clientId: string, userId: string, nickname: string, prefiltered?: ImportSession[]) => {
    const items = prefiltered || matchSessions(g, userId, nickname);
    if (!items.length) return null;
    const gk = KEY('g', clientId, userId, g.cwd);
    const isOpen = open.has(gk) || searchActive;
    const selectable = items.filter((s) => force || !s.exists);
    const allIn = selectable.length > 0 && selectable.every((s) => picked.has(keyOf({ clientId, sessionId: s.sessionId })));
    const msgs = items.reduce((n, s) => n + s.msgs, 0);

    return (
      <div key={gk} className="wb-imp-group">
        <TwistRow
          open={isOpen}
          onToggle={() => toggleOpen(gk)}
          checked={allIn}
          onCheck={() => toggleMany(items.map((s) => ({ clientId, sessionId: s.sessionId, exists: s.exists })))}
          checkDisabled={!selectable.length}
          meta={`${items.length}${t(' 个 · ', ' · ')}${msgs}${t(' 条', ' msgs')}`}
        >
          <span className="wb-imp-name" title={g.cwd}>
            <FolderOpen className="h-[12px] w-[12px] shrink-0 opacity-60" strokeWidth={1.8} />
            {g.cwd || t('(未知目录)', '(unknown)')}
          </span>
        </TwistRow>
        <Collapse open={isOpen} unmountOnExit>
          <div className="wb-imp-list">{items.map((s) => renderSession(s, clientId))}</div>
        </Collapse>
      </div>
    );
  };

  const renderUser = (u: ImportUser, c: ImportClient) => {
    const matchedGroups = u.groups
      .map((g) => ({ g, items: matchSessions(g, u.userId, u.nickname) }))
      .filter((x) => x.items.length > 0);
    if (!matchedGroups.length) return null;
    const uk = KEY('u', c.clientId, u.userId);
    const isOpen = open.has(uk) || searchActive;
    const matchedSessions = matchedGroups.flatMap((x) => x.items);
    const total = matchedSessions.length;
    const msgs = matchedSessions.reduce((n, s) => n + s.msgs, 0);
    const all = matchedSessions.map((s) => ({ clientId: c.clientId, sessionId: s.sessionId, exists: s.exists }));
    const selectable = all.filter((s) => force || !s.exists);
    const allIn = selectable.length > 0 && selectable.every((s) => picked.has(keyOf(s)));

    return (
      <div key={uk} className="wb-imp-user">
        <TwistRow
          open={isOpen}
          onToggle={() => toggleOpen(uk)}
          checked={allIn}
          onCheck={() => toggleMany(all)}
          checkDisabled={!selectable.length}
          meta={`${total}${t(' 个 · ', ' · ')}${msgs}${t(' 条', ' msgs')}`}
          action={
            <button
              type="button"
              className="wb-imp-btn sm"
              disabled={busy || searchActive}
              title={searchActive ? t('搜索时不可用，请清空搜索', 'Unavailable while searching — clear the search first') : undefined}
              onClick={() => void runImport({ clientId: c.clientId, userId: u.userId })}
            >
              <Download className="h-3 w-3" />
              {t('导入此账号', 'Import account')}
            </button>
          }
        >
          {/* 昵称优先显示 —— 用户认不出 UUID */}
          <span className="wb-imp-user-name">
            <Users className="h-[12px] w-[12px] shrink-0 opacity-60" strokeWidth={1.8} />
            {u.isLocalOnly ? t('本机数据', 'Local only') : (u.displayName || t('(未知账号)', '(unknown account)'))}
          </span>
          {/* 有昵称时把 uid 短码降级成淡色小标签，便于对照 */}
          {u.nickname && u.shortId ? <span className="wb-imp-uid">{u.shortId}</span> : null}
        </TwistRow>
        <Collapse open={isOpen} unmountOnExit>
          <div className="wb-imp-groups">
            {matchedGroups.map(({ g, items }) => renderGroup(g, c.clientId, u.userId, u.nickname, items))}
          </div>
        </Collapse>
      </div>
    );
  };

  const renderClient = (c: ImportClient) => {
    const userHasMatch = (u: ImportUser) =>
      u.groups.some((g) => matchSessions(g, u.userId, u.nickname).length > 0);
    const visibleUsers = c.users.filter((u) => !searchActive || userHasMatch(u));
    if (!visibleUsers.length) return null;
    const ck = KEY('c', c.clientId);
    const isOpen = open.has(ck) || searchActive;
    const matchedSessions = visibleUsers.flatMap((u) =>
      u.groups.flatMap((g) => matchSessions(g, u.userId, u.nickname)),
    );
    const sessionsCount = matchedSessions.length;
    const msgs = matchedSessions.reduce((n, s) => n + s.msgs, 0);
    const imported = matchedSessions.filter((s) => s.exists).length;
    const all = matchedSessions.map((s) => ({ clientId: c.clientId, sessionId: s.sessionId, exists: s.exists }));
    const selectable = all.filter((s) => force || !s.exists);
    const allIn = selectable.length > 0 && selectable.every((s) => picked.has(keyOf(s)));

    return (
      <div key={ck} className="wb-imp-client">
        <TwistRow
          open={isOpen}
          onToggle={() => toggleOpen(ck)}
          checked={allIn}
          onCheck={() => toggleMany(all)}
          checkDisabled={!selectable.length}
          meta={
            `${sessionsCount}${t(' 个会话 · ', ' chats · ')}${msgs}${t(' 条', ' msgs')}` +
            ` · ${visibleUsers.length}${t(' 个账号', ' accounts')}` +
            (imported ? ` · ${imported}${t(' 已导入', ' done')}` : '')
          }
          action={
            <button
              type="button"
              className="wb-imp-btn sm"
              disabled={busy || searchActive}
              title={searchActive ? t('搜索时不可用，请清空搜索', 'Unavailable while searching — clear the search first') : undefined}
              onClick={() => void runImport({ clientId: c.clientId })}
            >
              <Download className="h-3 w-3" />
              {t('导入此客户端', 'Import client')}
            </button>
          }
        >
          <span className="wb-imp-client-name">{c.clientName}</span>
        </TwistRow>
        <Collapse open={isOpen} unmountOnExit>
          <div className="wb-imp-users">{visibleUsers.map((u) => renderUser(u, c))}</div>
        </Collapse>
      </div>
    );
  };

  return (
    <Panel id="sec-import" title={t('对话导入', 'Import chats')} icon={<History className="h-4 w-4" />}>
      <p className="wb-imp-desc">
        {t(
          '把其它 AI 工具里的对话搬进 dsh。只导对话内容，不含项目代码和运行环境。默认全部折叠，点三角逐层展开。',
          'Bring conversations from other AI tools into dsh. Only the chat is imported. Everything starts collapsed — click the arrow to drill down.',
        )}
      </p>

      <div className="wb-imp-stats">
        <div className="wb-imp-stat">
          <b>{data?.total ?? 0}</b>
          <span>{t('个会话', 'chats')}</span>
        </div>
        <div className="wb-imp-stat">
          <b>{totalMsgs}</b>
          <span>{t('条消息', 'messages')}</span>
        </div>
        <div className="wb-imp-stat">
          <b>{data?.imported ?? 0}</b>
          <span>{t('已导入', 'imported')}</span>
        </div>
        <div className="wb-imp-stat">
          <b>{clients.length}</b>
          <span>{t('个客户端', 'clients')}</span>
        </div>
      </div>

      <div className="wb-imp-actions">
        <input
          className="wb-imp-input"
          placeholder={t('搜索标题 / 项目 / 账号…', 'Search title / project / account…')}
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
        />
        <button type="button" className="wb-imp-btn" onClick={() => void load()} disabled={loading || busy}>
          <RefreshCw className={`h-3.5 w-3.5${loading ? ' animate-spin' : ''}`} />
          {t('刷新', 'Refresh')}
        </button>
        <label className="wb-imp-force">
          <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
          {t('覆盖已存在', 'Overwrite')}
        </label>
        {pickedList.length ? (
          <button
            type="button"
            className="wb-imp-btn primary"
            disabled={busy}
            onClick={() => void runImport({ keys: pickedList })}
          >
            <Download className="h-3.5 w-3.5" />
            {t('导入选中', 'Import selected')} {pickedList.length}
          </button>
        ) : null}
        {importable > 0 ? (
          <button
            type="button"
            className="wb-imp-btn"
            disabled={busy || searchActive}
            title={searchActive ? t('搜索时不可用，请清空搜索', 'Unavailable while searching — clear the search first') : undefined}
            onClick={() => void runImport({})}
          >
            {t('全部导入', 'Import all')} {importable}
          </button>
        ) : null}
        <button type="button" className="wb-imp-btn" disabled={busy} onClick={() => void handleMerge()}>
          {t('整理重复目录', 'Merge duplicate folders')}
        </button>
      </div>

      {pickedList.length ? (
        <p className="wb-imp-desc">
          {t('将导入', 'Will import')} {pickedList.length}
          {t(' 个会话 / ', ' chats / ')}
          {pickedMsgs}
          {t(' 条消息。', ' messages.')}
        </p>
      ) : null}

      {msg ? (
        <div className="wb-imp-alert">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{msg}</span>
        </div>
      ) : null}

      {lastResult && (lastResult.failed || 0) > 0 && Array.isArray(lastResult.items) ? (() => {
        const failedItems = lastResult.items.filter((it) => it.status === 'failed');
        return (
          <div className="wb-imp-alert bad" style={{ alignItems: 'flex-start' }}>
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <div className="min-w-0">
              <div>{t('失败明细', 'Failure details')} ({failedItems.length})</div>
              <ul className="mt-1 space-y-0.5 text-[11.5px]">
                {failedItems.slice(0, 20).map((it, i) => (
                  <li key={`${it.clientId || ''}:${it.sessionId}:${i}`} className="truncate" title={`${it.title || it.sessionId}: ${it.error || ''}`}>
                    {it.title || it.sessionId} — {it.error || t('未知错误', 'unknown error')}
                  </li>
                ))}
              </ul>
              {failedItems.length > 20 ? (
                <div>{t('还有', 'and')} {failedItems.length - 20} {t('条', 'more')}</div>
              ) : null}
            </div>
          </div>
        );
      })() : null}

      {clients.length === 0 ? (
        <p className="wb-imp-desc">{t('本机没有找到可导入的对话。', 'No importable conversations found on this machine.')}</p>
      ) : (
        <div className="wb-imp-clients">{clients.map((c) => renderClient(c))}</div>
      )}
    </Panel>
  );
}