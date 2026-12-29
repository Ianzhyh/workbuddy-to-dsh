/**
 * Turing Shield SDK 的设备令牌取数子进程（CommonJS）。
 *
 * 为什么必须是子进程：原生模块（`native/turing-sdk/build/Release/turing_sdk.node`）
 * 来自用户本机安装的 WorkBuddy 桌面端，加载失败（ABI 不匹配 / DLL 被安全软件替换 /
 * 宿主 Node 太旧）或 `fetchDeviceToken` 永不返回时，不能把桥主进程带着一起挂掉。
 * 父进程设看门狗并可以杀掉这个子进程。
 *
 * 协议（与 `turing-device.mjs` 约定）：
 *   node turing-device-worker.cjs probe → {"ok":true,"supported":true,...}
 *   node turing-device-worker.cjs token → {"ok":true,"token":"v3:...","ms":123}
 * 只在 stdout 输出一行 JSON；任何情况下都不把 token 写进 stderr。
 * 配置全部走环境变量（Windows 命令行参数有引号/转义问题，路径里可能有空格）。
 * 退出码：0 成功，1 SDK 不可用/加载失败，2 取 token 失败，3 看门狗超时。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const mode = process.argv[2] === 'probe' ? 'probe' : 'token';
const sdkDir = String(process.env.TURING_SDK_DIR || '').trim();
const timeoutMs = Number.parseInt(process.env.TURING_TIMEOUT_MS || '', 10) || 15000;

let finished = false;
function finish(code, payload) {
  if (finished) return;
  finished = true;
  // 先冲刷 stdout 再退出：token 约 1.3 KB，直接 process.exit 可能被截断。
  process.stdout.write(`${JSON.stringify(payload)}\n`, () => process.exit(code));
}

function main() {
  if (!sdkDir) {
    finish(1, { ok: false, reason: 'no-dir', message: 'TURING_SDK_DIR is not set' });
    return;
  }

  const watchdog = setTimeout(() => {
    finish(3, { ok: false, reason: 'timeout', message: `no answer within ${timeoutMs}ms` });
  }, timeoutMs);
  watchdog.unref?.();

  let sdk;
  try {
    // `require(目录)` 走该目录的 package.json main → index.cjs。
    sdk = require(sdkDir);
  } catch (error) {
    finish(1, {
      ok: false,
      reason: 'load-failed',
      message: String((error && error.message) || error).slice(0, 300),
      sdkDir,
    });
    return;
  }

  const variantFile = path.join(sdkDir, 'build', 'Release', 'turing-sdk-variant.json');
  let variant = '';
  try {
    const parsed = JSON.parse(fs.readFileSync(variantFile, 'utf8'));
    variant = typeof parsed?.variant === 'string' ? parsed.variant : '';
  } catch { /* 没有 variant 文件不挡取 token */ }

  const supported = (() => {
    try {
      return typeof sdk.isSupported === 'function' ? sdk.isSupported() === true : true;
    } catch {
      return false;
    }
  })();

  if (mode === 'probe') {
    finish(0, {
      ok: true,
      supported,
      node: process.versions.node,
      napi: process.versions.napi ?? null,
      platform: process.platform,
      arch: process.arch,
      sdkDir,
      variant,
      loadError: typeof sdk.getLoadError === 'function' ? sdk.getLoadError() : null,
    });
    return;
  }

  if (!supported) {
    finish(1, {
      ok: false,
      reason: 'unsupported',
      message: (typeof sdk.getLoadError === 'function' && sdk.getLoadError()) || `unsupported platform ${process.platform}`,
      sdkDir,
    });
    return;
  }

  const channelId = Number.parseInt(process.env.TURING_CHANNEL_ID || '109144', 10);
  const productName = process.env.TURING_PRODUCT_NAME || 'WorkBuddy';
  const productVersion = process.env.TURING_PRODUCT_VERSION || '5.13.2';
  const keychainStorageEnabled = /^(?:1|true)$/i.test(String(process.env.TURING_KEYCHAIN_STORAGE || '').trim());

  const startedAt = Date.now();
  Promise.resolve()
    .then(() => {
      /*
       * 对齐官方 WorkBuddy 5.13.2 `main/turing-sdk.js`：
       *   - macOS 传第 4 参 boolean（`keychainStorageEnabled`，缺失会报类型错误）；
       *   - Windows 传 3 参 `(channelId, productName, productVersion)`；
       *   - 后台/正常取票传 `includesOutdatedMessage: false`，避免返回过期/离线降级载荷。
       */
      if (process.platform === 'darwin') {
        sdk.configure(channelId, productName, productVersion, keychainStorageEnabled);
      } else {
        sdk.configure(channelId, productName, productVersion);
      }
      return sdk.fetchDeviceToken({
        usingCachedMessage: true,
        includesOutdatedMessage: false,
        includesDeviceInfo: true,
        // SDK 自身超时略晚于看门狗：让外层先放弃时错误来自这里而不是更含糊的内部超时。
        timeoutMs: Math.max(1000, timeoutMs - 2000),
      });
    })
    .then((value) => {
      const token = String(value == null ? '' : value).trim();
      if (!token) {
        finish(2, { ok: false, reason: 'empty', message: 'sdk returned an empty token', sdkDir, ms: Date.now() - startedAt });
        return;
      }
      finish(0, { ok: true, token, ms: Date.now() - startedAt, sdkDir, variant });
    })
    .catch((error) => {
      finish(2, {
        ok: false,
        reason: 'fetch-failed',
        message: String((error && error.message) || error).slice(0, 300),
        sdkDir,
        ms: Date.now() - startedAt,
      });
    });
}

main();
