/**
 * 发版校验策略（verify-release 与本文件测试共用，零依赖）。
 *
 * 边界来自真实发布记录：v1.26.1 是校验文件机制上线前最后一个已发布版本
 * （该版本 Release 只有 tgz，没有 `<asset>.sha256`）；之后的版本都必须带 sidecar。
 * 老版本缺 sidecar 只警告放行；新版本缺 sidecar 必须失败，不能靠人工记忆。
 */
export const CHECKSUM_REQUIRED_AFTER = '1.26.1';

/** 解析 `v1.2.3` / `1.2.3-rc.1` 为数字三元组；非法返回 null。 */
export function parseSemver(value) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/i.exec(String(value ?? '').trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** 比较两个版本号；任一非法返回 null。 */
export function compareVersions(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

/** 该版本是否必须附带 `<asset>.sha256`；无法解析的版本按新版本从严处理。 */
export function checksumRequiredForVersion(version) {
  const cmp = compareVersions(version, CHECKSUM_REQUIRED_AFTER);
  return cmp === null ? true : cmp > 0;
}

/** 资产明确 404/无 sidecar 时的放行/拒绝结论。 */
export function decideMissingSidecar(version, sidecarName = '<asset>.sha256') {
  if (checksumRequiredForVersion(version)) {
    return {
      allowed: false,
      warning: false,
      message: `Release v${String(version || '').replace(/^v/i, '')} 属于新版本（> v${CHECKSUM_REQUIRED_AFTER}），缺少 ${sidecarName}，拒绝通过`,
    };
  }
  return {
    allowed: true,
    warning: true,
    message: `Release v${String(version || '').replace(/^v/i, '')} 属于老版本（<= v${CHECKSUM_REQUIRED_AFTER}），没有 ${sidecarName}：按历史兼容仅警告放行`,
  };
}
