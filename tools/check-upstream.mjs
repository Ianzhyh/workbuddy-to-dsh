#!/usr/bin/env node
/**
 * 检查 workbuddy-to-dsh 上游是否有新提交（零依赖）。
 *
 * 基准统一：直接复用 dashboard/upstream-watch.mjs 的 checkUpstreamNow()，
 * 与控制台网页弹窗、托盘「检测更新」共用同一份 commit-sha 判定逻辑和同一份
 * 持久化基准（dashboard/.upstream-state.json）。三条路径不再各用一套基准
 * （旧版 CMD 比 release 版本号、另两处比 commit sha，结论可能互相矛盾）。
 *
 * 网络层由 checkUpstreamNow() 统一处理（异步 curl 取 commits Atom feed，不受
 * GitHub API 匿名限流影响）；退出码语义保持旧版不变，CMD 调用方无需改判断。
 *
 * 退出码（供 CMD / 自动化判断）：
 *   0 = 已是最新（无新提交）    2 = 发现新提交    1 = 检查出错
 */
import { checkUpstreamNow } from '../dashboard/upstream-watch.mjs';

try {
  const info = await checkUpstreamNow();
  if (!info.ok) throw new Error(info.error || '未知错误');

  const c = info.commit || {};
  console.log(`上游最新提交 : ${(c.sha || '').slice(0, 8)}`);
  console.log(`提交日期     : ${c.date || ''}`);
  console.log(`提交说明     : ${c.message || ''}`);
  console.log(`提交链接     : ${c.url || ''}`);
  if (info.checkedAt) console.log(`检查时间     : ${info.checkedAt}`);
  console.log('');

  if (info.hasUpdate) {
    console.log('>>> 发现上游新提交。');
    console.log('    本地含自定义修改（托盘、静默启动、开机自启、更新提醒），');
    console.log('    请勿用 git checkout 直接覆盖——那会抹掉这些定制。');
    console.log('    建议：对比上游差异后手动合并定制项，再双击 启动.cmd 重启。');
    if (info.disclaimer) console.log(`    注：${info.disclaimer}`);
    process.exitCode = 2;
  } else {
    console.log('已是最新（或已确认当前基准）。');
    process.exitCode = 0;
  }
} catch (err) {
  console.error(`检查失败：${err.message}`);
  console.error('可能原因：网络或代理不通、GitHub 暂时不可用，或本机缺少 curl。');
  process.exitCode = 1;
}
