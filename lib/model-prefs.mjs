/**
 * 按模型「上下文预算 / 输出上限」的共享偏好读写。
 *
 * 数据与 dsh 插件面板是**同一份文件**：
 *   `<DSH_HOME 或 ~/.dsh>/workbuddy-model-prefs.json`
 * 字段（与 dsh-plugin/lib/index.js 的 parseModelPrefs / writeModelPrefsTo 完全一致）：
 *   - contextWindowByModel: { [modelId]: tokens }  输入上下文预算；缺省 = 模型真实上限
 *   - paramsByModel: { [modelId]: { maxTokens, temperature, reasoningEffort } }
 *     输出上限 = paramsByModel[id].maxTokens；缺省 = 官方输出上限
 *   - visible / hideAll / includeUnofficial：插件面板的显示偏好（这里原样保留、不改）
 *
 * 控制台「可用模型」、桥 /v1/models、一键接入、dsh 插件四处都读这一份，
 * 不另起第二套配置。读不做缓存（文件很小；跨进程改动要立刻看见），写先读再合并。
 */
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 合理上限：防止手滑写入天文数字（与 dsh 插件 routes 的校验保持一致）。 */
const MAX_BUDGET_TOKENS = 10_000_000;

/**
 * 偏好文件候选路径（调用时现算，`DSH_HOME` 在 import 之后再设置也生效）。
 * 第一个是稳定位置（写入目标），第二个是旧插件目录位置（只读兼容）。
 */
export function modelPrefsPaths(opts = {}) {
  const rawHome = opts.home !== undefined ? opts.home : process.env.DSH_HOME;
  const home = typeof rawHome === 'string' && rawHome.trim() ? rawHome.trim() : join(homedir(), '.dsh');
  const repoRoot = opts.root || join(dirname(fileURLToPath(import.meta.url)), '..');
  return [
    join(home, 'workbuddy-model-prefs.json'),
    join(repoRoot, 'dsh-plugin', '.model-prefs.json'),
  ];
}

/** 每模型默认参数：只收认识且合法的字段（与 dsh 插件 routes.mjs 的白名单一致）。 */
export function sanitizeModelParams(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const out = {};
  if (typeof input.temperature === 'number' && Number.isFinite(input.temperature)
    && input.temperature >= 0 && input.temperature <= 2) out.temperature = input.temperature;
  if (Number.isInteger(input.maxTokens) && input.maxTokens > 0 && input.maxTokens <= MAX_BUDGET_TOKENS) {
    out.maxTokens = input.maxTokens;
  }
  if (typeof input.reasoningEffort === 'string' && input.reasoningEffort.trim()) {
    out.reasoningEffort = input.reasoningEffort.trim();
  }
  return Object.keys(out).length ? out : null;
}

/** 解析一份偏好文本；格式不对 / 没有任何有效条目返回 null。 */
export function parseModelPrefs(raw) {
  let j;
  try { j = JSON.parse(String(raw ?? '')); } catch { return null; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;

  const paramsByModel = {};
  if (j.paramsByModel && typeof j.paramsByModel === 'object' && !Array.isArray(j.paramsByModel)) {
    for (const [id, rawParams] of Object.entries(j.paramsByModel)) {
      const cleaned = sanitizeModelParams(rawParams);
      if (id && cleaned) paramsByModel[id] = cleaned;
    }
  }
  const contextWindowByModel = {};
  if (j.contextWindowByModel && typeof j.contextWindowByModel === 'object' && !Array.isArray(j.contextWindowByModel)) {
    for (const [id, rawValue] of Object.entries(j.contextWindowByModel)) {
      const n = Number(rawValue);
      if (id && Number.isSafeInteger(n) && n > 0 && n <= MAX_BUDGET_TOKENS) contextWindowByModel[id] = n;
    }
  }
  const hasDisplay = Array.isArray(j.visible) || j.hideAll === true || typeof j.includeUnofficial === 'boolean';
  if (!hasDisplay && !Object.keys(contextWindowByModel).length && !Object.keys(paramsByModel).length) return null;

  const visible = Array.isArray(j.visible) ? j.visible.map(String).filter(Boolean) : null;
  return {
    visible,
    hideAll: j.hideAll === true || (Array.isArray(j.visible) && visible.length === 0 && j.hideAll !== false),
    includeUnofficial: j.includeUnofficial === true,
    contextWindowByModel,
    paramsByModel,
    at: Number(j.at) || 0,
  };
}

/** 按路径组缓存解析结果：只要文件指纹（mtime+size+ctime）没变就不重读、不重解析。 */
const readCache = new Map();
const CLONE_PREFS = (prefs) => {
  if (!prefs) return null;
  const paramsByModel = {};
  for (const [id, params] of Object.entries(prefs.paramsByModel || {})) paramsByModel[id] = { ...params };
  return { ...prefs, contextWindowByModel: { ...(prefs.contextWindowByModel || {}) }, paramsByModel };
};
function prefsFileSig(file) {
  try {
    const st = statSync(file);
    return `${st.mtimeMs}:${st.size}:${st.ctimeMs}`;
  } catch {
    return '-';
  }
}

/**
 * 从一组候选路径读偏好，按 `at` 取更新的一份（与 dsh 插件同口径）。
 * 缺失 / 损坏一律跳过、不抛错；全无有效内容返回 null。
 * 走文件指纹缓存；文件被外部改写（控制台 / dsh 面板 / 桥）会立刻失效重读。
 */
export function readModelPrefsFrom(paths) {
  const list = Array.isArray(paths) ? paths : [];
  const key = list.join('\u0000');
  const sig = list.map(prefsFileSig).join('|');
  const hit = readCache.get(key);
  if (hit && hit.sig === sig) return CLONE_PREFS(hit.prefs);

  let best = null;
  for (const file of list) {
    if (!existsSync(file)) continue;
    let parsed = null;
    try { parsed = parseModelPrefs(readFileSync(file, 'utf8')); } catch { parsed = null; }
    if (!parsed) continue;
    if (!best || (parsed.at || 0) > (best.at || 0)) best = parsed;
  }
  readCache.set(key, { sig, prefs: best });
  return CLONE_PREFS(best);
}

/** 读偏好（稳定位置 + 旧插件目录，取更新的）。 */
export function readModelPrefs() {
  return readModelPrefsFrom(modelPrefsPaths());
}

/** 偏好里没有任何可存内容时，删掉候选文件（与 dsh 插件 writeModelPrefsTo 一致）。 */
function clearPrefsFiles(paths) {
  for (const file of paths) {
    try { if (existsSync(file)) unlinkSync(file); } catch { /* 尽力清理 */ }
  }
}

/** 写到一组候选路径：优先首个位置，失败才回退下一个；全部失败抛错。 */
export function writeModelPrefsTo(paths, prefs) {
  // 本进程写入立即失效缓存（同一毫秒内同长度的改写在部分文件系统上指纹可能相同）
  readCache.clear();
  if (prefs === null) { clearPrefsFiles(paths); return; }

  const visible = Array.isArray(prefs?.visible) ? prefs.visible.map(String).filter(Boolean) : null;
  const hideAll = prefs?.hideAll === true;
  const includeUnofficial = prefs?.includeUnofficial === true;
  const contextWindowByModel = {};
  for (const [id, rawValue] of Object.entries(prefs?.contextWindowByModel || {})) {
    const n = Number(rawValue);
    if (id && Number.isSafeInteger(n) && n > 0 && n <= MAX_BUDGET_TOKENS) contextWindowByModel[id] = n;
  }
  const paramsByModel = {};
  for (const [id, rawParams] of Object.entries(prefs?.paramsByModel || {})) {
    const cleaned = sanitizeModelParams(rawParams);
    if (id && cleaned) paramsByModel[id] = cleaned;
  }
  if (visible === null && !hideAll && !includeUnofficial
    && !Object.keys(contextWindowByModel).length && !Object.keys(paramsByModel).length) {
    clearPrefsFiles(paths);
    return;
  }
  const body = `${JSON.stringify({ visible, hideAll, includeUnofficial, contextWindowByModel, paramsByModel, at: Date.now() }, null, 2)}\n`;
  let firstError = null;
  for (const file of paths) {
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, body, 'utf8');
      return file;
    } catch (error) {
      if (!firstError) firstError = error;
    }
  }
  throw firstError || new Error('无法写入按模型偏好');
}

/** 写偏好（稳定位置优先，失败才回退旧位置；两处都失败抛错）。 */
export function writeModelPrefs(prefs) {
  return writeModelPrefsTo(modelPrefsPaths(), prefs);
}

/** 上下文预算入参：空 / 0 = 清除自定义（回到默认最大），否则正整数 tokens。 */
export function normalizeContextWindowInput(raw) {
  if (raw === null || raw === undefined || raw === '' || raw === 0 || raw === '0') return { value: 0 };
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0 || n > MAX_BUDGET_TOKENS) {
    return { error: '上下文预算需要是正整数（tokens），或留空 / 0 表示跟随默认最大' };
  }
  return { value: n };
}

/** 输出上限入参：空 / 0 = 清除自定义（回到官方输出上限），否则正整数 tokens。 */
export function normalizeMaxTokensInput(raw) {
  if (raw === null || raw === undefined || raw === '' || raw === 0 || raw === '0') return { value: 0 };
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0 || n > MAX_BUDGET_TOKENS) {
    return { error: '输出上限需要是正整数（tokens），或留空 / 0 表示跟随官方上限' };
  }
  return { value: n };
}

/**
 * 批量更新一组模型的上下文 / 输出预算（一次读、一次写），保留其它模型和字段。
 *
 * `patch`：`{ models: string[], contextWindow?, maxTokens? }`。
 * 字段**出现**才改；值为 0（或 null / ''）表示清除这些模型的自定义。
 * 先整体校验，校验失败一个都不写；返回 `{ ok:false, error }`。
 */
function applyModelBudgetPatch(ids, patch) {
  let contextValue;
  let maxTokensValue;
  const hasContext = Object.prototype.hasOwnProperty.call(patch, 'contextWindow');
  const hasOutput = Object.prototype.hasOwnProperty.call(patch, 'maxTokens');
  if (hasContext) {
    const parsed = normalizeContextWindowInput(patch.contextWindow);
    if (parsed.error) return { ok: false, error: parsed.error };
    contextValue = parsed.value;
  }
  if (hasOutput) {
    const parsed = normalizeMaxTokensInput(patch.maxTokens);
    if (parsed.error) return { ok: false, error: parsed.error };
    maxTokensValue = parsed.value;
  }

  const current = readModelPrefs() || {
    visible: null,
    hideAll: false,
    includeUnofficial: false,
    contextWindowByModel: {},
    paramsByModel: {},
    at: 0,
  };
  const next = {
    visible: current.visible,
    hideAll: current.hideAll === true,
    includeUnofficial: current.includeUnofficial === true,
    contextWindowByModel: { ...(current.contextWindowByModel || {}) },
    paramsByModel: {},
  };
  for (const [mid, params] of Object.entries(current.paramsByModel || {})) {
    next.paramsByModel[mid] = { ...params };
  }

  for (const id of ids) {
    if (hasContext) {
      if (contextValue > 0) next.contextWindowByModel[id] = contextValue;
      else delete next.contextWindowByModel[id];
    }
    if (hasOutput) {
      const params = { ...(next.paramsByModel[id] || {}) };
      if (maxTokensValue > 0) params.maxTokens = maxTokensValue;
      else delete params.maxTokens;
      const cleaned = sanitizeModelParams(params);
      if (cleaned) next.paramsByModel[id] = cleaned;
      else delete next.paramsByModel[id];
    }
  }

  try {
    writeModelPrefs(next);
  } catch (error) {
    return { ok: false, error: `保存失败：${error?.message || error}` };
  }
  return { ok: true, contextWindowByModel: next.contextWindowByModel, paramsByModel: next.paramsByModel };
}

/**
 * 更新单个模型的上下文 / 输出预算，保留同一份文件里的显示偏好、温度、思考强度等。
 *
 * `patch`：`{ model, contextWindow?, maxTokens? }`。
 * 字段**出现**才改；值为 0（或 null / ''）表示清除该模型的自定义。
 * 校验失败不发盘，返回 `{ ok: false, error }`。
 */
export function updateModelBudget(patch = {}) {
  const id = typeof patch.model === 'string' ? patch.model.trim() : '';
  if (!id) return { ok: false, error: '缺少模型 id' };
  const result = applyModelBudgetPatch([id], patch);
  if (!result.ok) return result;
  return { ...result, model: id };
}

/**
 * 批量更新多个模型的上下文 / 输出预算（控制台「可用模型」批量设置用）。
 * `patch`：`{ models: string[], contextWindow?, maxTokens? }`；字段出现才改。
 */
export function updateModelBudgetsBatch(patch = {}) {
  const raw = Array.isArray(patch.models) ? patch.models : [];
  const ids = [...new Set(raw.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean))];
  if (!ids.length) return { ok: false, error: '缺少模型 id 列表' };
  if (ids.length > 500) return { ok: false, error: '一次最多批量设置 500 个模型' };
  if (!Object.prototype.hasOwnProperty.call(patch, 'contextWindow')
    && !Object.prototype.hasOwnProperty.call(patch, 'maxTokens')) {
    return { ok: false, error: '请至少提供上下文预算或输出上限之一' };
  }
  const result = applyModelBudgetPatch(ids, patch);
  if (!result.ok) return result;
  return { ...result, models: ids, count: ids.length };
}

/** 给接口/桥用的精简形状：只含按模型预算相关字段，不含显示偏好。 */
export function modelBudgetSnapshot(prefs = readModelPrefs()) {
  return {
    contextWindowByModel: { ...(prefs?.contextWindowByModel || {}) },
    paramsByModel: Object.fromEntries(
      Object.entries(prefs?.paramsByModel || {}).map(([id, params]) => [id, { ...params }]),
    ),
  };
}
