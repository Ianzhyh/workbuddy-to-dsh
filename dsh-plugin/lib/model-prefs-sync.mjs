/**
 * 监视「按模型偏好文件」的外部改动（控制台「可用模型」也会写同一份文件）。
 *
 * dsh 插件面板自己保存后会立刻调用 adapter.setContextWindows / setModelParams，
 * 但控制台（独立进程）改文件时插件并不知道 —— 不补这层，用户在控制台把模型
 * 上下文调到 600K 后，dsh 里仍按旧的 1M 规划，直到重启 dsh。
 *
 * 做法：定时看候选文件的 mtime + size，变了就重读；与 adapter 当前生效的
 * 两份 map 逐项比较，真的不同才应用并广播 `llm/adapters-updated`。
 * 同一个 map 的重复写入（包括本插件自己刚存的）不会重复广播。
 */
import { statSync } from 'node:fs';

/** 文件签名：mtime 毫秒 + 字节数；不存在返回 '-'。 */
export function prefsFileSig(file) {
  try {
    const st = statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '-';
  }
}

/** 结构化稳定序列化（对象键排序），用于比较两份 map 是否等价。 */
export function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
}

/** 两份按模型 map 是否等价（键顺序无关）。 */
export function sameModelMap(a, b) {
  return stableJson(a && typeof a === 'object' ? a : {}) === stableJson(b && typeof b === 'object' ? b : {});
}

/**
 * @param {object} deps
 * @param {() => string[]} deps.paths 候选偏好文件路径（调用时现算）
 * @param {() => object|null} deps.readPrefs 读偏好（readModelPrefs）
 * @param {() => Record<string, number>} deps.getContextWindows adapter 当前上下文预算
 * @param {() => object} deps.getModelParams adapter 当前每模型参数
 * @param {(prefs: { contextWindowByModel: object, paramsByModel: object }) => void} deps.applyPrefs 应用
 * @param {() => void} [deps.notify] 应用后广播
 * @param {(msg: string, detail?: unknown) => void} [deps.log]
 * @param {number} [deps.intervalMs]
 */
export function createModelPrefsSync(deps) {
  const {
    paths, readPrefs, getContextWindows, getModelParams, applyPrefs,
    notify = () => {}, log = () => {}, intervalMs = 1000,
  } = deps;
  const signature = () => paths().map(prefsFileSig).join('|');
  let lastSig = signature();
  let timer = null;

  /**
   * 检查一次。返回 `{ checked, changed }`：文件签名没变 / 内容与当前一致时
   * changed=false；真的应用了新预算才 true。
   */
  const checkNow = () => {
    const sig = signature();
    if (sig === lastSig) return { checked: false, changed: false };
    lastSig = sig;
    let prefs = null;
    try { prefs = readPrefs(); } catch (error) {
      log('读取按模型偏好失败', error?.message || error);
      return { checked: true, changed: false };
    }
    const contextWindowByModel = { ...(prefs?.contextWindowByModel || {}) };
    const paramsByModel = { ...(prefs?.paramsByModel || {}) };
    const same = sameModelMap(contextWindowByModel, getContextWindows?.() || {})
      && sameModelMap(paramsByModel, getModelParams?.() || {});
    if (same) return { checked: true, changed: false };
    applyPrefs({ contextWindowByModel, paramsByModel });
    try { notify(); } catch (error) { log('广播模型预算更新失败', error?.message || error); }
    log(`检测到按模型预算被外部修改，已重读：上下文 ${Object.keys(contextWindowByModel).length} 项、参数 ${Object.keys(paramsByModel).length} 项`);
    return { checked: true, changed: true };
  };

  return {
    checkNow,
    start() {
      if (timer) return;
      timer = setInterval(() => {
        try { checkNow(); } catch (error) { log('检查按模型偏好失败', error?.message || error); }
      }, intervalMs);
      try { timer.unref?.(); } catch { /* 非 Node 定时器 */ }
    },
    stop() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    },
  };
}
