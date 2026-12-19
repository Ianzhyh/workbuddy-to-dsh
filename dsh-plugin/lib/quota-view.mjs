/**
 * 状态类接口下发的积分块裁剪（控制台 `/api/overview` 与插件 `/workbuddy/status` 共用一份口径）。
 *
 * 完整 7 天历史保留给账实核对（`/workbuddy/quota`）；状态轮询只消费 total /
 * packages / quotaAt，不消费 history。保留首尾两条足以支撑「余额变化 = 最早 − 最新」。
 * 不修改入参（调用方缓存里的完整历史继续复用）。
 */
export function compactQuotaHistory(quota) {
  if (!quota || typeof quota !== 'object' || !Array.isArray(quota.history) || quota.history.length <= 2) return quota;
  return { ...quota, history: [quota.history[0], quota.history[quota.history.length - 1]] };
}
