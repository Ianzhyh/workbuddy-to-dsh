/**
 * 控制台的进程管理。
 *
 * 分工（这就是「插件 + 控制台」的结合方式）：
 *   插件  = 引擎：原生模型路由、桥的生命周期、工具、命令、入口
 *   控制台 = 界面：逐条请求、趋势图、账号切换、CSV 导出、签到、诊断 —— 它本来就更全
 *
 * 所以插件不再自己造一个仪表盘，而是把控制台一起管起来：已在跑就复用，
 * 没跑就拉起（与控制台自己的 `启动.cmd` 完全等价，都读同一个 `config.mjs`/`.env`），
 * 然后在 dsh 里给一个「打开控制台」的入口。
 *
 * 识别方式：控制台首页的 `<title>` 是 `WorkBuddy 中转控制台` —— 用它判断 8792
 * 上跑的到底是不是我们的控制台，而不是随便一个占着端口的 HTTP 服务。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveStableNode } from '../vendor/lib/node-runtime.mjs';

/**
 * 用来确认端口上**是我们自己的控制台**的标记。
 *
 * 原先用的是首页 `<title>`（`'WorkBuddy 中转控制台'`）—— 项目改定位成
 * 「WorkBuddy 本地 API 桥」后标题跟着改了，于是**插件再也认不出自己的控制台**：
 * 探活返回 `foreign`，进而拒绝复用、报「换个 DASHBOARD_PORT」。
 *
 * **品牌名会变，结构标记不会** —— 改用导航栏的 id。
 *
 * ⚠️ 它必须落在**首页首个数据块**内：下面的 `probe` 只读第一个 chunk 就断开
 * （首页 146KB，全读没必要）。`id="navTabs"` 在第 45 行，远早于正文，满足前提。
 */
export const CONSOLE_MARKER = 'id="navTabs"';
/**
 * probe() 读取首页的字节上限。
 *
 * 识别标记必须落在这段范围内（当前 index.html 146KB，标记在第 45 行，
 * 余量充足）。环回读取极廉价，给足上限；同时它是"有界"的保证 —— 不是
 * 我们控制台的 HTTP 服务不会让探活无限拖页。单测会交叉校验真产物里的
 * 标记在此上限之内（见 plugin.test.mjs 的交叉校验用例）。
 */
export const CONSOLE_READ_CAP = 512 * 1024;
/** 控制台脚本相对项目根的位置。 */
export const CONSOLE_SCRIPT_REL = join('dashboard', 'server.mjs');
/** 控制台日志相对项目根的位置。 */
export const CONSOLE_LOG_REL = join('dashboard', 'console.log');

/**
 * 控制台构建指纹（服务端 + 页面 + 样式，与控制台 `/api/version` 同一算法）。
 *
 * 插件升级后旧的 8792 进程不会自己退出，继续提供旧页面/旧接口。没有这道
 * 比对，用户在界面上看到的仍是旧逻辑（保存显示设置回退、账号卡片读旧值）。
 */
export function consoleBuildHash(projectRoot) {
  try {
    const hash = createHash('sha256');
    for (const rel of [
      CONSOLE_SCRIPT_REL,
      join('dashboard', 'public', 'index.html'),
      join('dashboard', 'public', 'style.css'),
    ]) {
      hash.update(readFileSync(join(projectRoot, rel)));
    }
    return hash.digest('hex').slice(0, 16);
  } catch {
    return '';
  }
}

/** Windows 系统工具的绝对路径，避免依赖 PATH（与 dashboard/server.mjs 的 systemExe 同款）。 */
function systemExe(name, platform = process.platform) {
  if (platform !== 'win32') return name;
  return join(process.env.SystemRoot || 'C:\\Windows', 'System32', `${name}.exe`);
}

/**
 * 端口探测的 spawnSync 选项。
 *
 * **stdin 必须 ignore**：默认三个 `'pipe'` 时 stdin 也走管道，Windows/Electron
 * 宿主里实测会让 spawnSync 直接返回 EBUSY（同 index.js 的 icacls 教训）。
 * 探测命令不需要任何输入，忽略 stdin 是零代价的。
 */
const PORT_PROBE_OPTS = {
  stdio: ['ignore', 'pipe', 'pipe'],
  encoding: 'utf8',
  windowsHide: true,
  timeout: 4000,
  maxBuffer: 4 * 1024 * 1024,
};

/**
 * 端口上正在监听的那个进程（找不到就返回 null；只用于“确认是我们自己的控制台”之后）。
 *
 * @param {number} port
 * @param {{ spawn?: typeof spawnSync, platform?: NodeJS.Platform }} [options] 仅测试注入
 */
export function findPortPid(port, { spawn = spawnSync, platform = process.platform } = {}) {
  try {
    if (platform === 'win32') {
      const r = spawn(systemExe('netstat', platform), ['-ano', '-p', 'TCP', '-n'], PORT_PROBE_OPTS);
      if (r.error || r.status !== 0) return null;
      // 端口必须紧跟 ':' 或 IPv6 的 ']'，且后面是空白 —— 避免 18792 之类的子串误命中
      const portRe = new RegExp(`[:\\]]${port}\\s`);
      for (const line of String(r.stdout || '').split('\n')) {
        if (!line.includes('LISTENING') || !portRe.test(line)) continue;
        const pid = Number((line.trim().match(/(\d+)\s*$/) || [])[1]);
        if (Number.isInteger(pid) && pid > 0) return pid;
      }
      return null;
    }
    const r = spawn('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], PORT_PROBE_OPTS);
    if (r.error || r.status !== 0) return null;
    const pid = Number(String(r.stdout || '').trim().split(/\s+/)[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 本机回环上的瞬时连接失败。控制台刚 listen、Windows 端口复用、localhost
 * 解析抖动都会偶尔出现；把它直接判成「没运行」会让插件重复拉起控制台。
 * 只重试这一类，**不重试** 3 秒超时（那是真的没响应）。
 */
const isTransientProbeError = (error) => {
  const text = `${error?.code || ''} ${error?.message || ''} ${error?.cause?.code || ''}`;
  return /fetch failed|ECONNREFUSED|ECONNRESET|EAI_AGAIN|EPIPE/i.test(text);
};

export class ConsoleSupervisor {
  /**
   * @param {object} options
   * @param {string} options.projectRoot
   * @param {string} [options.scriptPath]
   * @param {string} [options.logPath]
   * @param {string} [options.host]
   * @param {number} [options.port]
   * @param {boolean} [options.autoStart]
   * @param {number} [options.idleExitMs] 闲置自动退出（0 = 常驻；只作用于本进程拉起的实例）
   * @param {string} [options.nodePath]
   * @param {Record<string,string|undefined>} [options.env]
   * @param {(line: string) => void} [options.onLog]
   */
  constructor(options) {
    this.projectRoot = options.projectRoot;
    this.scriptPath = options.scriptPath || join(options.projectRoot, CONSOLE_SCRIPT_REL);
    this.logPath = options.logPath || join(options.projectRoot, CONSOLE_LOG_REL);
    this.host = options.host || '127.0.0.1';
    this.port = options.port || 8792;
    this.autoStart = options.autoStart !== false;
    this.idleExitMs = Number(options.idleExitMs) > 0 ? Number(options.idleExitMs) : 0;
    // 同 BridgeSupervisor：Electron 宿主下换真 Node，避免常驻控制台锁死 DSH 的 exe。
    this.nodePath = options.nodePath || resolveStableNode();
    this.env = options.env || {};
    this.onLog = options.onLog || (() => {});
    /** 只有「本进程亲手拉起的」控制台才由我们停；别人起的（双击 启动.cmd）不动。 */
    this.spawnedPid = null;
    this.lastStartError = null;
    this.pendingEnsure = null;
    /** 探测结果缓存：面板每 5 秒问一次状态，没必要每次都把首页拉一遍。 */
    this.cache = { at: 0, state: null, error: '', build: '', expectedBuild: '', staleBuild: false };
    this.cacheTtlMs = options.cacheTtlMs ?? 20_000;
    this.buildCache = { key: '', hash: '' };
  }

  /** 当前磁盘上的控制台构建指纹（文件 stat 变了才重算）。 */
  expectedBuild() {
    try {
      const files = [
        join(this.projectRoot, CONSOLE_SCRIPT_REL),
        join(this.projectRoot, 'dashboard', 'public', 'index.html'),
        join(this.projectRoot, 'dashboard', 'public', 'style.css'),
      ];
      const key = files.map((f) => {
        const st = statSync(f);
        return `${st.mtimeMs}:${st.size}`;
      }).join('|');
      if (this.buildCache.key === key) return this.buildCache.hash;
      const hash = consoleBuildHash(this.projectRoot);
      this.buildCache = { key, hash };
      return hash;
    } catch {
      return '';
    }
  }

  /** 从 `/api/version` 取控制台自述的 pid/build（旧控制台没有该路由）。 */
  async fetchVersion(signal) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error('timeout')), 2500);
    const onAbort = () => ac.abort(signal?.reason);
    // 已 abort 的 signal 不会再触发 abort 事件：必须立即中止（否则白等完整的 2.5 秒）
    if (signal?.aborted) ac.abort(signal.reason);
    else signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await fetch(`${this.url}/api/version`, { signal: ac.signal, headers: { accept: 'application/json' } });
      if (!res.ok) return null;
      const body = await res.json().catch(() => null);
      return body && body.ok ? body : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  get url() {
    return `http://${this.host}:${this.port}`;
  }

  /**
   * 探测控制台是否在跑。**不抛错**。
   * @param {{signal?: AbortSignal, cached?: boolean}} [options]
   */
  async probe({ signal, cached = false, _retried = false } = {}) {
    if (cached && this.cache.state && Date.now() - this.cache.at < this.cacheTtlMs) {
      return {
        state: this.cache.state,
        error: this.cache.error,
        build: this.cache.build,
        expectedBuild: this.cache.expectedBuild,
        staleBuild: this.cache.staleBuild,
        cached: true,
      };
    }
    let result;
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(new Error('timeout')), 3000);
      const onAbort = () => ac.abort(signal?.reason);
      if (signal?.aborted) ac.abort(signal.reason);
      else signal?.addEventListener('abort', onAbort, { once: true });
      let text = '';
      try {
        const res = await fetch(`${this.url}/`, { signal: ac.signal, headers: { accept: 'text/html' } });
        /**
         * **有界读取**：逐块读，命中标记即停、到上限也停。
         *
         * 原实现只读"第一个 chunk"就判断 —— 前提是标记落在首块内，未经任何
         * 保证：标记位置下移、页面变大、走 gzip / 反向代理 / 流式渲染都会
         * 立刻复发（报告 §6.0 实测「标记前 110KB 填充」30/30 全部误判）。
         * 环回读取成本可忽略，读到匹配或 CONSOLE_READ_CAP 为止。
         */
        const reader = res.body?.getReader();
        if (reader) {
          const decoder = new TextDecoder();
          let received = 0;
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            received += value?.length || 0;
            text += decoder.decode(value || new Uint8Array(), { stream: true });
            if (text.includes(CONSOLE_MARKER)) break; // 命中即停，不读完整页
            if (received >= CONSOLE_READ_CAP) break; // 上限内没有标记 = 不是我们
          }
          await reader.cancel().catch(() => {});
        } else {
          text = await res.text();
        }
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
      if (text.includes(CONSOLE_MARKER)) {
        const match = /<meta[^>]+name="wb-console-build"[^>]*content="([^"]*)"/i.exec(text)
          || /<meta[^>]+content="([^"]*)"[^>]*name="wb-console-build"/i.exec(text);
        const build = match ? match[1] : '';
        const expectedBuild = this.expectedBuild();
        result = {
          state: 'running',
          error: '',
          build,
          expectedBuild,
          /* 旧控制台没有这个 meta（build 为空）→ 同样视为旧构建 */
          staleBuild: Boolean(expectedBuild && build !== expectedBuild),
        };
      } else {
        result = { state: 'foreign', error: `端口 ${this.port} 上有 HTTP 服务，但不是 WorkBuddy 控制台（换个 DASHBOARD_PORT）` };
      }
    } catch (error) {
      if (!_retried && !signal?.aborted && isTransientProbeError(error)) {
        await sleep(50);
        return this.probe({ signal, cached, _retried: true });
      }
      result = { state: 'stopped', error: String(error?.message || error) };
    }
    this.cache = {
      at: Date.now(),
      state: result.state,
      error: result.error,
      build: result.build || '',
      expectedBuild: result.expectedBuild || '',
      staleBuild: result.staleBuild === true,
    };
    return result;
  }

  async isRunning(options) {
    return (await this.probe(options)).state === 'running';
  }

  /**
   * 保证控制台可用：活着就复用，否则按配置拉起并等它就绪。
   * @param {{signal?: AbortSignal, readyTimeoutMs?: number}} [options]
   */
  async ensure({ signal, readyTimeoutMs = 20_000 } = {}) {
    if (this.pendingEnsure) return this.pendingEnsure;
    this.pendingEnsure = this.#ensure({ signal, readyTimeoutMs }).finally(() => { this.pendingEnsure = null; });
    return this.pendingEnsure;
  }

  /**
   * 用系统默认浏览器打开控制台地址。
   *
   * 用户诉求：「启动控制台给我自动跳浏览器」。
   *
   * 为什么不复用控制台自己的 `DASHBOARD_OPEN_BROWSER=1`：
   *   · 那是**进程级**开关，一旦为 1，之后每次控制台被拉起都会弹窗 ——
   *     包括 dsh 后台自动拉起的那次、以及闲置退出后又被 ensure 拉起来时；
   *   · 而用户要的是「我点了一下，给我打开」：一次性动作，不是持久偏好。
   *
   * 所以由插件在这里按需调用；控制台进程本身继续以
   * `DASHBOARD_OPEN_BROWSER=0` 启动（保持"不骚扰"的既有行为）。
   *
   * @returns {{ok: boolean, error?: string}}
   */
  openInBrowser() {
    const url = this.url;
    const table = {
      win32: ['cmd', ['/c', 'start', '', url]],
      darwin: ['open', [url]],
    };
    const [file, args] = table[process.platform] || ['xdg-open', [url]];
    try {
      const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true });
      // 打不开浏览器不影响服务本身，但要能如实回报（面板据此提示"请手动打开"）
      child.on('error', () => {});
      child.unref();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  }

  /**
   * 拉起系统托盘常驻图标（Windows 下通过 tools/launch-tray.mjs，单实例互斥防重复）。
   * 非 Windows 平台静默跳过，避免报错。
   *
   * @returns {{ok: boolean, skipped?: boolean, reason?: string, error?: string}}
   */
  launchTray() {
    if (process.platform !== 'win32') {
      return { ok: false, skipped: true, reason: 'non-windows' };
    }
    const launcher = join(this.projectRoot, 'tools', 'launch-tray.mjs');
    if (!existsSync(launcher)) {
      return { ok: false, error: 'tray launcher not found' };
    }
    try {
      const nodeExe = resolveStableNode();
      const cleanEnv = { ...process.env, ...(process.versions?.electron && nodeExe === process.execPath ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
      delete cleanEnv.NODE_OPTIONS;
      const child = spawn(nodeExe, [launcher], {
        cwd: this.projectRoot,
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        env: cleanEnv,
      });
      child.on('error', () => {});
      child.unref();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  }

  async #ensure({ signal, readyTimeoutMs }) {
    const status = await this.probe({ signal });
    let restartedForBuild = false;
    if (status.state === 'running' && status.staleBuild) {
      /*
       * 控制台页面/接口已经升级，但 8792 上还是旧进程。旧页面会让用户继续
       * 看到「勾选保存回退」「账号新余额旧」这类已修好的问题，必须换掉。
       *
       * 只杀**确认过是本项目控制台**（probe 已读 marker）且能查到监听 PID 的
       * 进程；查不到就如实报错，让用户手动关，绝不瞎杀一个 PID。
       */
      const version = await this.fetchVersion(signal);
      const pid = Number(version?.pid) || findPortPid(this.port);
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
        return {
          ok: false,
          started: false,
          reused: true,
          state: 'running',
          staleBuild: true,
          error: `控制台还是旧构建（${status.build || '旧版本'}），但无法确定监听进程；请手动关闭控制台后重启 dsh`,
        };
      }
      this.onLog(`console build changed (${status.build || 'old'} -> ${status.expectedBuild}); restarting pid=${pid}`);
      try { process.kill(pid, 'SIGTERM'); } catch { /* 已经退出 */ }
      const deadline = Date.now() + 8000;
      let stopped = false;
      while (Date.now() < deadline) {
        await sleep(200);
        if ((await this.probe({ signal })).state === 'stopped') { stopped = true; break; }
      }
      if (!stopped && process.platform !== 'win32') {
        try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
        for (let i = 0; i < 10 && !stopped; i += 1) {
          await sleep(200);
          stopped = (await this.probe({ signal })).state === 'stopped';
        }
      }
      if (!stopped) {
        return {
          ok: false,
          started: false,
          reused: true,
          state: 'running',
          staleBuild: true,
          error: `控制台构建已变化，但旧进程（pid ${pid}）在 8 秒内没有退出`,
        };
      }
      restartedForBuild = true;
    } else if (status.state === 'running') {
      return {
        ok: true,
        started: false,
        reused: true,
        state: 'running',
        url: this.url,
        build: status.build,
        expectedBuild: status.expectedBuild,
        staleBuild: false,
      };
    }
    if (status.state === 'foreign') return { ok: false, started: false, reused: false, state: 'foreign', error: status.error };
    const started = await this.start();
    if (!started.ok) return { ok: false, started: false, reused: false, state: 'stopped', error: started.error };
    const deadline = Date.now() + readyTimeoutMs;
    let lastError = '';
    while (Date.now() < deadline) {
      if (signal?.aborted) return { ok: false, started: true, reused: false, state: 'starting', error: 'aborted' };
      await sleep(250);
      const probe = await this.probe({ signal });
      if (probe.state === 'running') {
        return {
          ok: !probe.staleBuild,
          started: true,
          reused: false,
          state: 'running',
          url: this.url,
          pid: started.pid,
          build: probe.build,
          expectedBuild: probe.expectedBuild,
          staleBuild: probe.staleBuild === true,
          restartedForBuild,
          ...(probe.staleBuild ? { error: '控制台已启动，但页面仍是旧构建' } : {}),
        };
      }
      if (probe.state === 'foreign') return { ok: false, started: true, reused: false, state: 'foreign', error: probe.error };
      lastError = probe.error || lastError;
    }
    return { ok: false, started: true, reused: false, state: 'starting', error: `控制台已拉起但 ${Math.round(readyTimeoutMs / 1000)} 秒内没有就绪：${lastError}` };
  }

  /** 拉起控制台进程。stdout/stderr 落到 dashboard/console.log。 */
  async start() {
    if (!existsSync(this.scriptPath)) {
      return { ok: false, pid: null, error: `找不到控制台脚本：${this.scriptPath}` };
    }
    if (await this.isRunning({ cached: false })) return { ok: true, pid: null, reused: true };

    let logFd = null;
    try {
      mkdirSync(dirname(this.logPath), { recursive: true });
      logFd = openSync(this.logPath, 'a');
    } catch { /* 日志打不开不该阻止控制台启动 */ }

    const env = {
      ...process.env,
      // 桥的生命周期归插件管：插件拉起的这个控制台实例**不要**再去拉一次桥，
      // 否则两个进程会同时探测→同时 spawn，后到的那个以 EADDRINUSE 收场。
      // （控制台页面上的「启动桥服务」按钮不受影响，那是明确的用户动作。）
      // 想让控制台照旧自己拉桥，就在环境里显式设 DASHBOARD_AUTO_START_BRIDGE=1。
      DASHBOARD_AUTO_START_BRIDGE: process.env.DASHBOARD_AUTO_START_BRIDGE ?? '0',
      // 关键：不要让 dsh 每次启动都弹一个浏览器窗口
      DASHBOARD_OPEN_BROWSER: '0',
      /*
       * 闲置退出**始终注入**（包括 0 = 常驻）。
       *
       * 原先只在 > 0 时注入，于是显式配 `consoleIdleExitMs: 0` 时变量缺席，
       * 控制台的 config.mjs 会去读项目根 `.env` —— 那里若写着一个非零值，
       * 「显式关掉」就被 `.env` 反向覆盖了。配置的优先级必须由调用方决定。
       */
      DASHBOARD_IDLE_EXIT_MS: String(this.idleExitMs),
      ...this.env,
      /*
       * 监听地址必须与 supervisor 探测的地址一致。插件配置里的 consolePort
       * 不一定写进了 `.env`，不显式注入就会出现「插件探 8899、控制台起在
       * 8792」的假故障。
       */
      DASHBOARD_HOST: this.host,
      DASHBOARD_PORT: String(this.port),
      // 放在 ...this.env 之后：绝不允许调用方 env 意外覆盖掉 Electron 的 Node 模式标志（issue #45）。
      ELECTRON_RUN_AS_NODE: '1',
    };

    try {
      const child = spawn(this.nodePath, [this.scriptPath], {
        cwd: this.projectRoot,
        env,
        detached: true,
        stdio: logFd === null ? 'ignore' : ['ignore', logFd, logFd],
        windowsHide: true,
      });
      child.unref();
      /*
       * ⚠️ `error` 监听必须**在任何早退之前**挂上。
       *
       * `spawn` 失败（nodePath 不存在 / 没有执行权限）时不抛异常，而是异步
       * emit `error`。如果先判断 `!child.pid` 就 return，那个事件没有监听者，
       * 会变成未捕获异常带走宿主进程。桥侧同一处踩过这个坑（见 bridge.mjs 的
       * `start()`），这里保持同样的顺序。
       */
      let brokenSpawnError = null;
      child.on('error', (error) => {
        brokenSpawnError = String(error?.message || error);
        this.lastStartError = brokenSpawnError;
        // pid 已经不可信：清掉归属，避免 stop() 按这个 pid 去杀别人
        if (this.spawnedPid === child.pid) this.spawnedPid = null;
        this.onLog(`console spawn error: ${this.lastStartError}`);
      });
      /*
       * 进程退出就清掉归属。闲置退出、崩溃、用户手动关都会走这里。
       * 不清的话 `spawnedPid` 会一直留着一个已被系统回收的 PID ——
       * 面板会把它显示成"可管理的控制台"，`stop()` 也可能去杀一个
       * 刚好复用该 PID 的无关进程。
       */
      child.once('exit', (code, signal) => {
        if (this.spawnedPid === child.pid) {
          this.spawnedPid = null;
          this.onLog(`console exited pid=${child.pid} code=${code ?? ''} signal=${signal || ''}`);
        }
        this.cache = { at: 0, state: null, error: '' };
      });
      /*
       * `child.pid` 为空 = spawn 根本没成功（nodePath 不存在 / EACCES / EMFILE…）。
       * Node 的 `spawn` 对多数失败**不抛异常**，所以这里必须自己判 —— 原先无论
       * pid 是什么都返回 `ok:true`，于是 ensure() 会白等 readyTimeoutMs，最后报
       * 「控制台已拉起但 20 秒内没有就绪」，真正原因（ENOENT/EACCES）被完全掩盖。
       */
      if (!child.pid) {
        this.spawnedPid = null;
        this.cache = { at: 0, state: null, error: '' };
        // error 事件可能比这里晚一拍：等一个宏任务，让 ENOENT 之类的原因有机会填进来
        await new Promise((resolve) => { setTimeout(resolve, 0); });
        return {
          ok: false,
          pid: null,
          error: brokenSpawnError || 'spawn 没有返回 pid（控制台进程没起来，原因见日志）',
        };
      }
      this.spawnedPid = child.pid;
      this.lastStartError = null;
      this.cache = { at: 0, state: null, error: '' };
      this.onLog(`console spawned pid=${child.pid} ${this.url}`);
      return { ok: true, pid: child.pid, reused: false };
    } catch (error) {
      this.lastStartError = String(error?.message || error);
      return { ok: false, pid: null, error: this.lastStartError };
    } finally {
      if (logFd !== null) { try { closeSync(logFd); } catch { /* 忽略 */ } }
    }
  }

  /**
   * 只停「本进程亲手拉起的」控制台。
   *
   * 控制台不像桥那样在 `/health` 里自报 pid，所以对别人启动的实例（双击
   * `启动.cmd`）我们**不动它** —— 停别人起的东西不是插件该做的事。
   */
  async stop() {
    const pid = this.spawnedPid;
    if (!pid) {
      const status = await this.probe({ cached: false });
      return {
        ok: false,
        stopped: false,
        error: status.state === 'running'
          ? '这个控制台不是插件启动的（可能是你双击 启动.cmd 起的），插件不会去停它'
          : '控制台没有在运行',
      };
    }
    /*
     * 闲置退出后 spawnedPid 会变成陈旧值；PID 可能已被系统回收给别的进程。
     * 先确认端口上确实是**我们那个**实例，再去 kill —— 宁可报“没在运行”，
     * 也绝不误杀一个刚好复用了这个 PID 的无关进程。
     */
    const status = await this.probe({ cached: false });
    if (status.state !== 'running') {
      this.spawnedPid = null;
      return {
        ok: false,
        stopped: false,
        error: status.state === 'stopped' ? '控制台没有在运行' : (status.error || '控制台没有在运行'),
      };
    }
    const version = await this.fetchVersion();
    /*
     * 老控制台没有 `/api/version`，拿不到自报 pid —— 退回按端口查监听者。
     * `probe()` 已经确认端口上跑的是我们的页面，所以查到的是**当前真正在服务**
     * 的进程，而不是可能已被系统回收的 `spawnedPid`。
     *
     * 两条路都拿不到 pid 就**拒绝**：宁可报「无法确认」，也不按记忆里的 PID
     * 去杀一个可能已经复用了该 PID 的无关进程。
     */
    const livePid = Number(version?.pid) || findPortPid(this.port) || 0;
    if (!livePid) {
      return {
        ok: false,
        stopped: false,
        error: '无法确认端口上的控制台进程（旧版本控制台不提供 pid），插件不会去停它；请手动关闭',
      };
    }
    if (livePid !== pid) {
      this.spawnedPid = null;
      return { ok: false, stopped: false, error: `控制台已是另一个实例（pid ${livePid}），插件不会去停它` };
    }
    try {
      process.kill(pid, 'SIGTERM');
    } catch (error) {
      return { ok: false, stopped: false, error: `无法结束 pid ${pid}：${error.message}` };
    }
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      await sleep(200);
      if ((await this.probe({ cached: false })).state === 'stopped') {
        this.spawnedPid = null;
        return { ok: true, stopped: true, pid };
      }
    }
    return { ok: false, stopped: false, error: `pid ${pid} 在 8 秒内没有退出` };
  }
}
