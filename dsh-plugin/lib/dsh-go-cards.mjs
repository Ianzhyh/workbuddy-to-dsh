/**
 * dsh-go 原生工具卡（presentationMeta["dsh-go/view"]）。
 *
 * 约束（来自 ccch1mneyyy/dsh-Go docs/plugins/quickstart.md & versions.md）：
 *   - 纯函数：不发网络请求、不读外部可变状态、只依赖工具返回的 text；
 *   - 工具卡会被永久写入对话记录：只使用最稳的 8 个 v1 组件
 *     （stack / row / text / metric / chart / compare / steps / callout）；
 *   - 不用数据绑定（{ "$": ... }），不放按钮/确认/选项（第 0 期不可点）；
 *   - 绝不包含令牌、密钥或会过期的签名 URL；
 *   - 经 `toolCard()` 兜住抛错、非无损 JSON 与 8 KiB 上限，防止整次工具调用失败。
 */

const CARD_MAX_BYTES = 8 * 1024;
const MAX_LINE_CHARS = 200;

/** 截断超长文本，避免把单张工具卡撑爆。 */
function clip(text, max = MAX_LINE_CHARS) {
  const s = String(text ?? '').trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/**
 * 包装视图构造函数为 DSH `output.presentationMeta`。
 * 抛错、不可序列化、超 8 KiB 一律静默退回 `{}`（不影响工具调用本身）。
 *
 * @param {(args: unknown, value: unknown) => object | null | undefined} build
 * @param {number} [maxBytes]
 */
export function toolCard(build, maxBytes = CARD_MAX_BYTES) {
  return (args, value) => {
    try {
      const view = build(args, value);
      if (!view || typeof view !== 'object' || Array.isArray(view)) return {};
      const text = JSON.stringify(view);
      if (text === undefined || Buffer.byteLength(text, 'utf8') > maxBytes) return {};
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return { 'dsh-go/view': parsed };
    } catch {
      return {};
    }
  };
}

/** 从行列表中提取以某个前缀开头的键值（支持中/英文冒号）。 */
function pickLine(lines, prefix) {
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith(`${prefix}：`)) return line.slice(prefix.length + 1).trim();
    if (line.startsWith(`${prefix}:`)) return line.slice(prefix.length + 1).trim();
  }
  return '';
}

/** workbuddy_status 工具卡。 */
export function statusCardView(_args, value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const lines = value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const bridgeState = pickLine(lines, '桥') || '—';
  const account = pickLine(lines, '账号');
  const quota = pickLine(lines, '积分');
  const modelLine = pickLine(lines, '模型');
  const checkin = pickLine(lines, '签到');
  const webSearch = pickLine(lines, '网页搜索');
  const running = bridgeState.includes('运行中');

  const catalogMatch = /桥目录\s*(\d+)\s*个/.exec(modelLine) || /目录：?(\d+)\s*个/.exec(value);
  const modelCount = catalogMatch ? catalogMatch[1] : '—';
  const totalMatch = /总计\s*(不限量|-?[\d,.]+)/.exec(quota);
  const quotaValue = totalMatch ? totalMatch[1] : (quota.includes('读取失败') ? '—' : clip(quota, 24) || '—');
  const isWarnQuota = quota.startsWith('⚠') || quota.includes('读取失败');

  const children = [
    {
      type: 'row',
      children: [
        { type: 'metric', label: '本地桥', value: clip(bridgeState, 16), tone: running ? 'good' : 'warn' },
        { type: 'metric', label: '积分余额', value: clip(quotaValue, 16), ...(isWarnQuota ? { tone: 'warn' } : {}) },
        { type: 'metric', label: '可用模型', value: modelCount },
      ],
    },
  ];
  const details = [];
  if (account) details.push(['账号', clip(account, 40)]);
  const token = pickLine(lines, '令牌');
  if (token) details.push(['令牌', clip(token, 40)]);
  if (checkin) details.push(['签到', clip(checkin, 40)]);
  if (webSearch) details.push(['搜索', clip(webSearch, 48)]);
  const routeOk = modelLine.includes('已注册');
  if (modelLine) details.push(['路由', routeOk ? '已注册' : '未注册']);
  if (details.length) {
    children.push({
      type: 'compare',
      items: [{ title: '状态明细', rows: details.slice(0, 6) }],
    });
  }
  if (!running) {
    children.push({
      type: 'callout',
      tone: 'warn',
      text: '本地桥未运行，可在 WorkBuddy 面板或 workbuddy_bridge 工具中启动。',
    });
  }
  return {
    type: 'stack',
    title: clip(`WorkBuddy · ${bridgeState}${quota && totalMatch ? ` · ${totalMatch[1]}` : ''}`, 64),
    children,
  };
}

/** workbuddy_usage 工具卡。 */
export function usageCardView(_args, value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const lines = value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const head = lines[0] || '';
  const daysMatch = /最近\s*(\d+)\s*天/.exec(head);
  const callsMatch = /调用\s*(\d+)\s*次/.exec(head);
  const failedMatch = /失败\s*(\d+)\s*次/.exec(head);
  const creditMatch = /消耗积分\s*([\d.]+)/.exec(head);
  const tokMatch = /输入\s*([^\s/]+)\s*\/\s*输出\s*([^\s]+)\s*tokens/.exec(head);
  if (!callsMatch && !creditMatch) return null;

  const days = daysMatch ? daysMatch[1] : '7';
  const calls = callsMatch ? callsMatch[1] : '0';
  const failed = failedMatch ? Number(failedMatch[1]) : 0;
  const credit = creditMatch ? creditMatch[1] : '0';

  const modelRows = [];
  for (const line of lines.slice(1)) {
    const m = /^-\s*([^：:]+)[：:]\s*(\d+)\s*次[，,]\s*积分\s*([\d.]+)[，,]\s*tokens\s*(\S+)/.exec(line);
    if (!m) continue;
    modelRows.push([clip(m[1], 32), `${m[2]} 次 · ${m[3]} 分 · ${m[4]}`]);
    if (modelRows.length >= 8) break;
  }

  const children = [
    {
      type: 'row',
      children: [
        { type: 'metric', label: `${days} 天调用`, value: calls },
        { type: 'metric', label: '消耗积分', value: credit },
        { type: 'metric', label: '失败次数', value: String(failed), tone: failed > 0 ? 'warn' : 'good' },
      ],
    },
  ];
  if (tokMatch) {
    children.push({
      type: 'text',
      text: `输入 ${tokMatch[1]} · 输出 ${tokMatch[2]} tokens`,
      tone: 'muted',
    });
  }
  if (modelRows.length) {
    children.push({
      type: 'compare',
      items: [{ title: '按模型消耗', rows: modelRows }],
    });
  }
  return {
    type: 'stack',
    title: clip(`近 ${days} 天 · ${calls} 次 · ${credit} 积分`, 64),
    children,
  };
}

/** workbuddy_checkin 工具卡。 */
export function checkinCardView(_args, value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const lines = value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const today = pickLine(lines, '今日');
  if (!today && value.includes('签到不可用')) {
    return {
      type: 'stack',
      title: 'WorkBuddy 签到不可用',
      children: [{ type: 'callout', tone: 'bad', text: clip(lines[0] || value, 160) }],
    };
  }
  const streak = pickLine(lines, '连续签到');
  const auto = pickLine(lines, '自动签到');
  const checked = today.includes('已签到');
  const creditMatch = /今日获得\s*([\d.]+)/.exec(today);

  const children = [
    {
      type: 'row',
      children: [
        { type: 'metric', label: '今日状态', value: checked ? '已签到' : '未签到', tone: checked ? 'good' : 'info' },
        ...(streak ? [{ type: 'metric', label: '连续天数', value: clip(streak, 12) }] : []),
        ...(creditMatch ? [{ type: 'metric', label: '今日获得', value: `+${creditMatch[1]}`, tone: 'good' }] : []),
      ],
    },
  ];
  if (auto) {
    children.push({ type: 'text', text: `自动签到：${clip(auto, 60)}`, tone: 'muted' });
  }
  const failLine = lines.find((l) => l.startsWith('签到失败') || l.startsWith('⚠'));
  if (failLine) {
    children.push({ type: 'callout', tone: 'warn', text: clip(failLine, 160) });
  }
  return {
    type: 'stack',
    title: clip(`签到 · ${checked ? '今日已签' : '今日未签'}${streak ? ` · 连续 ${streak}` : ''}`, 64),
    children,
  };
}

/** workbuddy_models 工具卡。 */
export function modelsCardView(_args, value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const lines = value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const head = lines[0] || '';
  const countMatch = /共\s*(\d+)\s*个可用模型/.exec(head);
  if (!countMatch) return null;

  const rows = [];
  for (const line of lines.slice(1)) {
    const m = /^-\s*([^\s（(]+)(?:[（(]([^）)]+)[）)])?[：:]\s*(.*)$/.exec(line);
    if (!m) continue;
    rows.push([clip(m[1], 32), clip(m[3], 48)]);
    if (rows.length >= 8) break;
  }
  const total = Number(countMatch[1]);
  const children = [
    {
      type: 'row',
      children: [{ type: 'metric', label: '可用模型', value: String(total) }],
    },
  ];
  if (rows.length) {
    children.push({
      type: 'compare',
      items: [{ title: total > rows.length ? `模型预览（前 ${rows.length} 个）` : '模型列表', rows }],
    });
  }
  return {
    type: 'stack',
    title: `WorkBuddy 模型 · ${total} 个可用`,
    children,
  };
}

/** workbuddy_web_search 工具卡。 */
export function webSearchCardView(args, value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const lines = value.split(/\r?\n/);
  const head = (lines[0] || '').trim();
  const countMatch = /网页搜索[^：:]*[：:]\s*(\d+)\s*条/.exec(head);
  const query = typeof args?.query === 'string' ? clip(args.query, 40) : '';
  if (!countMatch) {
    const isEmpty = head.includes('没有搜到');
    return {
      type: 'stack',
      title: clip(`搜索${query ? ` · ${query}` : ''}`, 64),
      children: [{ type: 'callout', tone: isEmpty ? 'info' : 'warn', text: clip(head, 160) }],
    };
  }
  const items = [];
  for (let i = 1; i < lines.length && items.length < 6; i += 1) {
    const raw = lines[i].trim();
    const m = /^\d+\.\s+(.+)$/.exec(raw);
    if (!m) continue;
    const title = clip(m[1], 64);
    const next = (lines[i + 1] || '').trim();
    const url = /^https?:\/\//i.test(next) ? clip(next, 96) : '';
    let host = url;
    try { if (url) host = new URL(url).host; } catch { /* 保持原文本 */ }
    items.push([title, host || '—']);
  }
  const count = countMatch[1];
  const children = [
    { type: 'text', text: `${query ? `「${query}」 · ` : ''}${count} 条结果（来源：WorkBuddy）`, tone: 'muted' },
  ];
  if (items.length) {
    children.push({
      type: 'compare',
      items: [{ title: '搜索结果', rows: items }],
    });
  }
  return {
    type: 'stack',
    title: clip(`搜索「${query || '结果'}」 · ${count} 条`, 64),
    children,
  };
}
