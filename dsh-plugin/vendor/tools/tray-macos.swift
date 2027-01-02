// WorkBuddy Bridge — native macOS menu-bar tray (zero npm dependencies).
//
// 与 tools/tray-manager.ps1（Windows 托盘）功能对齐：
//   服务状态实时回读 / 打开控制台 / 查看日志 / 检测更新（HUD 弹窗 + 一键更新）/
//   开机自启动开关 / 重启服务 / 停止服务 / 退出托盘。
//
// 更新检测直接用 URLSession 调控制台 API（带 x-workbuddy-panel 头），不经过 node：
//   POST /api/upstream-commits/check         立即联网检查
//   POST /api/upstream-commits/update        后台开始更新 job
//   GET  /api/upstream-commits/update/status 轮询 job 阶段与进度
// node 仅用于开机自启动读写（lib/autostart.mjs）与重启/停止服务（tray-actions.mjs）。
//
// 由 tools/launch-tray.mjs 按需编译：
//   swiftc -O -swift-version 5 -framework AppKit -framework Foundation \
//     tools/tray-macos.swift -o build/tray-macos
// 运行环境变量（launch-tray.mjs 传入）：
//   WORKBUDDY_TRAY_ROOT / WORKBUDDY_NODE_BIN / DASHBOARD_PORT / WORKBUDDY_PORT
// 自检模式：WORKBUDDY_TRAY_SELFTEST=1 → 打印一行 JSON 后退出

import AppKit
import Foundation

// MARK: - 环境解析

let processEnv = ProcessInfo.processInfo.environment

func envValue(_ key: String) -> String? {
    let raw = processEnv[key] ?? ""
    return raw.isEmpty ? nil : raw
}

func fallbackRoot() -> String {
    let exe = CommandLine.arguments.first ?? "./tray-macos"
    let dir = (exe as NSString).deletingLastPathComponent
    return (dir as NSString).deletingLastPathComponent
}

let ROOT = envValue("WORKBUDDY_TRAY_ROOT") ?? fallbackRoot()

func portFromEnvFile(_ key: String, fallback: Int) -> Int {
    if let raw = envValue(key), let p = Int(raw), p > 0 { return p }
    if let text = try? String(contentsOfFile: ROOT + "/.env", encoding: .utf8) {
        let pattern = "^(?:export\\s+)?\(key)\\s*=\\s*['\"]?(\\d+)"
        for line in text.components(separatedBy: .newlines) {
            if let range = line.range(of: pattern, options: .regularExpression) {
                let matched = String(line[range])
                if let numRange = matched.range(of: "\\d+$", options: .regularExpression),
                   let p = Int(String(matched[numRange])), p > 0 {
                    return p
                }
            }
        }
    }
    return fallback
}

let dashboardPort = portFromEnvFile("DASHBOARD_PORT", fallback: 8792)
let bridgePort = portFromEnvFile("WORKBUDDY_PORT", fallback: 8790)
let dashboardURL = "http://127.0.0.1:\(dashboardPort)/"
let trayLogPath = ROOT + "/dashboard/tray-macos.log"

// MARK: - node 定位（与 启动.command 的 find_node 同口径 + 显式环境变量优先）

func resolveNodePath() -> String {
    if let explicit = envValue("WORKBUDDY_NODE_BIN") { return explicit }
    let candidates = [
        "/usr/local/bin/node",        // Intel Homebrew / 官方 pkg（本项目用户群主力）
        "/opt/homebrew/bin/node",     // Apple Silicon Homebrew
        "/usr/bin/node",
        NSHomeDirectory() + "/.volta/bin/node",
        NSHomeDirectory() + "/.nvm/current/bin/node",
    ]
    for path in candidates where FileManager.default.isExecutableFile(atPath: path) {
        return path
    }
    // PATH 兜底（托盘由 launch-tray.mjs 派生，通常继承启动方的 PATH）
    let task = Process()
    task.executableURL = URL(fileURLWithPath: "/bin/sh")
    task.arguments = ["-c", "command -v node"]
    let pipe = Pipe()
    task.standardOutput = pipe
    task.standardError = FileHandle.nullDevice
    do { try task.run() } catch { return "" }
    let deadline = Date().addingTimeInterval(3)
    while task.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.05) }
    if task.isRunning { task.terminate(); return "" }
    let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
    let trimmed = out.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? "" : trimmed
}

let nodePath = resolveNodePath()

// MARK: - 环境清洗
//
// WorkBuddy / CodeBuddy 会话环境带 `NODE_OPTIONS=--require=…/node-language-shim.cjs`
// （沙箱 shim）。托盘是 detached 派生的，shim 的 broker 握手在此场景下必然失败
// （"execution attempt 不存在或已关闭"），继承该环境的 node 子进程会在模块加载
// 阶段全部崩溃 —— 表现就是托盘菜单点了没反应。派生 node 一律用清洗后的环境。

let shimTriggerEnvKeys = ["NODE_OPTIONS", "CODEBUDDY_BROKERED_FS_HOOK_ENABLED"]

func sanitizedEnvironment() -> [String: String] {
    var clean = processEnv
    for key in shimTriggerEnvKeys { clean.removeValue(forKey: key) }
    return clean
}

let cleanEnv = sanitizedEnvironment()

func appendTrayLog(_ text: String) {
    FileManager.default.createFile(atPath: trayLogPath, contents: nil)
    if let handle = FileHandle(forWritingAtPath: trayLogPath) {
        _ = try? handle.seekToEnd()
        let stamp = DateFormatter.localizedString(from: Date(), dateStyle: .short, timeStyle: .medium)
        handle.write(Data("[\(stamp)] \(text)\n".utf8))
        try? handle.close()
    }
}

/// 验证 node 在清洗环境下确实能跑（个别安装形态的 shim 不走 NODE_OPTIONS，探针兜底）。
func nodeWorks() -> Bool {
    guard !nodePath.isEmpty else { return false }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: nodePath)
    process.arguments = ["-e", "process.stdout.write('OK')"]
    process.environment = cleanEnv
    let pipe = Pipe()
    process.standardOutput = pipe
    process.standardError = FileHandle.nullDevice
    do { try process.run() } catch { return false }
    let deadline = Date().addingTimeInterval(5)
    while process.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.05) }
    if process.isRunning { process.terminate(); return false }
    let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
    return out.trimmingCharacters(in: .whitespacesAndNewlines) == "OK"
}

// MARK: - 进程执行助手

/// 同步跑一段 node 脚本，返回 stdout（小输出专用；超时返回 nil）。
func runNodeSync(_ script: String, timeout: TimeInterval) -> String? {
    guard !nodePath.isEmpty else { return nil }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: nodePath)
    process.arguments = ["--input-type=module", "-e", script]
    process.currentDirectoryURL = URL(fileURLWithPath: ROOT)
    process.environment = cleanEnv
    let outPipe = Pipe()
    let errPipe = Pipe()
    process.standardOutput = outPipe
    process.standardError = errPipe
    do { try process.run() } catch { return nil }
    let deadline = Date().addingTimeInterval(timeout)
    while process.isRunning && Date() < deadline {
        Thread.sleep(forTimeInterval: 0.05)
    }
    if process.isRunning {
        process.terminate()
        _ = errPipe.fileHandleForReading.readDataToEndOfFile()
        return nil
    }
    return String(data: outPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)
}

/// 后台执行 tray-actions.mjs 动作（重启/停止服务）；输出写入 dashboard/tray-macos.log。
func runActionAsync(_ action: String) {
    guard !nodePath.isEmpty else { return }
    DispatchQueue.global(qos: .userInitiated).async {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: nodePath)
        process.arguments = [ROOT + "/tools/tray-actions.mjs", action]
        process.currentDirectoryURL = URL(fileURLWithPath: ROOT)
        process.environment = cleanEnv
        appendTrayLog("action \(action) launched")
        do { try process.run() } catch {
            appendTrayLog("action \(action) spawn failed: \(error.localizedDescription)")
            return
        }
        process.waitUntilExit()
        appendTrayLog("action \(action) exited status=\(process.terminationStatus)")
    }
}

/// 系统通知（零依赖，走 osascript）。
func notify(_ title: String, _ body: String) {
    let escapedTitle = title.replacingOccurrences(of: "\"", with: "\\\"")
    let escapedBody = body.replacingOccurrences(of: "\"", with: "\\\"")
    let script = "display notification \"\(escapedBody)\" with title \"\(escapedTitle)\""
    DispatchQueue.global(qos: .utility).async {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        process.arguments = ["-e", script]
        do { try process.run() } catch { /* 通知失败不影响功能 */ }
    }
}

/// 系统级打开（零 node 依赖）。
func openInDefaultApp(_ target: String, textMode: Bool = false) {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    process.arguments = textMode ? ["-t", target] : [target]
    do { try process.run() } catch {
        notify("WorkBuddy Bridge", "打开失败：\(error.localizedDescription)")
    }
}

// MARK: - 开机自启动（复用 lib/autostart.mjs，与设置页同一口径）

let autostartLibURL = URL(fileURLWithPath: ROOT + "/lib/autostart.mjs").absoluteString

func readAutostartSync() -> (supported: Bool, enabled: Bool) {
    let script = "import { readAutostart } from '\(autostartLibURL)';"
        + " console.log(JSON.stringify(readAutostart()));"
    guard let out = runNodeSync(script, timeout: 6), let data = out.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        return (false, false)
    }
    return (obj["supported"] as? Bool ?? false, obj["enabled"] as? Bool ?? false)
}

func setAutostartSync(_ enabled: Bool) -> (ok: Bool, error: String) {
    let flag = enabled ? "true" : "false"
    // setAutostart 必须带 root（lib/autostart.mjs 在 darwin 分支缺 root 时静默返回
    // "缺少项目目录"，enabled 恒为 false）——这里把托盘的 ROOT 传进去。
    let escapedRoot = ROOT
        .replacingOccurrences(of: "\\", with: "\\\\")
        .replacingOccurrences(of: "'", with: "\\'")
    let script = "import { setAutostart } from '\(autostartLibURL)';"
        + " const r = await setAutostart(\(flag), { root: '\(escapedRoot)' });"
        + " console.log(JSON.stringify({ enabled: r.enabled === true, error: r.error || '' }));"
    guard let out = runNodeSync(script, timeout: 10), let data = out.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        return (false, "node 执行失败，详见 dashboard/tray-macos.log")
    }
    let error = obj["error"] as? String ?? ""
    if !error.isEmpty { return (false, error) }
    return (obj["enabled"] as? Bool ?? false, "")
}

// MARK: - 服务状态探测（与 Windows 托盘同口径：打开菜单时实时回读）

func probePort(_ port: Int) -> Bool {
    guard let url = URL(string: "http://127.0.0.1:\(port)/") else { return false }
    let semaphore = DispatchSemaphore(value: 0)
    var up = false
    var request = URLRequest(url: url)
    request.timeoutInterval = 1.2
    let task = URLSession.shared.dataTask(with: request) { _, response, _ in
        if let http = response as? HTTPURLResponse, http.statusCode > 0 { up = true }
        semaphore.signal()
    }
    task.resume()
    _ = semaphore.wait(timeout: .now() + 2.0)
    return up
}

// MARK: - 图标：WB 字标模板图（单色，自动适配明暗菜单栏）

func makeTrayIcon() -> NSImage? {
    let size = NSSize(width: 26, height: 18)
    let image = NSImage(size: size, flipped: false) { rect in
        let style = NSMutableParagraphStyle()
        style.alignment = .center
        let attributes: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 11.5, weight: .bold),
            .foregroundColor: NSColor.black,
            .paragraphStyle: style,
            .kern: NSNumber(value: -0.3),
        ]
        let text = NSAttributedString(string: "WB", attributes: attributes)
        let bounds = text.boundingRect(
            with: NSSize(width: rect.width, height: rect.height),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
        )
        let origin = NSPoint(
            x: rect.midX - bounds.width / 2,
            y: rect.midY - bounds.height / 2 - bounds.minY,
        )
        text.draw(at: origin)
        return true
    }
    image.isTemplate = true
    return image
}

// MARK: - 更新检测客户端（直调控制台 API，零 node 依赖）

struct UpstreamCommit {
    let sha: String
    let date: String
    let message: String
    let url: String
}

struct UpdateCheckResult {
    let ok: Bool
    let hasUpdate: Bool
    let commits: [UpstreamCommit]
    let truncated: Bool
    let error: String
    let disclaimer: String
    let httpStatus: Int
}

func parseCheckResponse(_ data: Data?, status: Int, transportError: String?) -> UpdateCheckResult {
    guard let data = data, transportError == nil,
          let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
        let reason = transportError ?? "控制台返回数据无法解析"
        return UpdateCheckResult(
            ok: false, hasUpdate: false, commits: [], truncated: false,
            error: status == 0 ? reason : "HTTP \(status)：\(reason)",
            disclaimer: "", httpStatus: status,
        )
    }
    var commits = (obj["commits"] as? [[String: Any]] ?? []).compactMap { raw -> UpstreamCommit? in
        guard let sha = raw["sha"] as? String, !sha.isEmpty else { return nil }
        return UpstreamCommit(
            sha: sha,
            date: raw["date"] as? String ?? "",
            message: raw["message"] as? String ?? "",
            url: raw["url"] as? String ?? "",
        )
    }
    // 上游只回单个 commit 时兜底（与 Windows 托盘 Handle-UpdateCheckResult 同口径）。
    if commits.isEmpty, let single = obj["commit"] as? [String: Any],
       let sha = single["sha"] as? String, !sha.isEmpty {
        commits.append(UpstreamCommit(
            sha: sha,
            date: single["date"] as? String ?? "",
            message: single["message"] as? String ?? "",
            url: single["url"] as? String ?? "",
        ))
    }
    let apiOk = obj["ok"] as? Bool ?? true
    return UpdateCheckResult(
        ok: apiOk && status == 200,
        hasUpdate: obj["hasUpdate"] as? Bool ?? false,
        commits: commits,
        truncated: obj["commitsTruncated"] as? Bool ?? false,
        error: obj["error"] as? String ?? "",
        disclaimer: obj["disclaimer"] as? String ?? "",
        httpStatus: status,
    )
}

func dashboardRequest(_ path: String, method: String, timeout: TimeInterval,
                      completion: @escaping (Data?, Int, String?) -> Void) {
    guard let url = URL(string: "http://127.0.0.1:\(dashboardPort)\(path)") else {
        completion(nil, 0, "非法地址")
        return
    }
    var request = URLRequest(url: url)
    request.httpMethod = method
    request.setValue("1", forHTTPHeaderField: "x-workbuddy-panel")
    request.timeoutInterval = timeout
    URLSession.shared.dataTask(with: request) { data, response, error in
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        completion(data, status, error?.localizedDescription)
    }.resume()
}

func checkUpstream(completion: @escaping (UpdateCheckResult) -> Void) {
    dashboardRequest("/api/upstream-commits/check", method: "POST", timeout: 60) { data, status, err in
        completion(parseCheckResponse(data, status: status, transportError: err))
    }
}

func startUpdate(completion: @escaping (_ startedOk: Bool, _ message: String) -> Void) {
    dashboardRequest("/api/upstream-commits/update", method: "POST", timeout: 30) { data, status, err in
        guard let data = data, err == nil,
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            completion(false, err ?? "服务无响应")
            return
        }
        if obj["ok"] as? Bool == true {
            completion(true, (obj["alreadyRunning"] as? Bool == true) ? "更新任务已在进行中" : "")
            return
        }
        completion(false, obj["error"] as? String ?? "启动更新失败（HTTP \(status)）")
    }
}

struct UpdateJobSnapshot {
    let state: String
    let stage: String
    let progress: Int
    let error: String
    let upToDate: Bool
}

func fetchUpdateStatus(completion: @escaping (UpdateJobSnapshot?) -> Void) {
    dashboardRequest("/api/upstream-commits/update/status", method: "GET", timeout: 8) { data, _, err in
        guard let data = data, err == nil,
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let job = obj["job"] as? [String: Any] else {
            completion(nil) // 服务重启窗口期：连接失败 / job 尚未建立
            return
        }
        completion(UpdateJobSnapshot(
            state: job["state"] as? String ?? "",
            stage: job["stage"] as? String ?? "",
            progress: job["progress"] as? Int ?? 0,
            error: job["error"] as? String ?? "",
            upToDate: job["upToDate"] as? Bool ?? false,
        ))
    }
}

let isoFormatter: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
}()
let fallbackIsoFormatter = ISO8601DateFormatter()
let shortDateFormatter: DateFormatter = {
    let f = DateFormatter()
    f.dateFormat = "MM-dd HH:mm"
    return f
}()

func shortCommitDate(_ raw: String) -> String {
    if let d = isoFormatter.date(from: raw) ?? fallbackIsoFormatter.date(from: raw) {
        return shortDateFormatter.string(from: d)
    }
    return ""
}

// MARK: - 更新弹窗（HUD 风格独立窗口，对齐 Windows 托盘的 Show-Dialog）

final class UpdateWindowController: NSObject, NSWindowDelegate {
    private var panel: NSPanel?
    private var statusLabel: NSTextField!
    private var detailScroll: NSScrollView!
    private var detailText: NSTextView!
    private var spinner: NSProgressIndicator!
    private var progressBar: NSProgressIndicator!
    private var primaryButton: NSButton!     // 立即更新 / 重试 / 重新检测
    private var viewCommitsButton: NSButton!
    private var closeButton: NSButton!
    private var result: UpdateCheckResult?
    private var pollTimer: Timer?
    private var pollDeadline: Date?
    private var nullJobStreak = 0

    func showWindow() {
        let window = ensurePanel()
        resetToChecking()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        runCheck()
    }

    private func ensurePanel() -> NSPanel {
        if let panel = panel { return panel }
        let created = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: 430, height: 300),
            styleMask: [.titled, .closable, .utilityWindow, .hudWindow, .nonactivatingPanel],
            backing: .buffered,
            defer: false,
        )
        created.title = "检查更新 — WorkBuddy Bridge"
        created.level = .floating
        created.isFloatingPanel = true
        created.isMovableByWindowBackground = true
        created.center()
        created.delegate = self
        buildContent(created)
        panel = created
        return created
    }

    private func buildContent(_ window: NSPanel) {
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 430, height: 300))

        statusLabel = NSTextField(labelWithString: "正在检测更新…")
        statusLabel.frame = NSRect(x: 20, y: 258, width: 370, height: 24)
        statusLabel.font = NSFont.systemFont(ofSize: 14, weight: .semibold)
        statusLabel.lineBreakMode = .byTruncatingTail
        content.addSubview(statusLabel)

        spinner = NSProgressIndicator()
        spinner.style = .spinning
        spinner.frame = NSRect(x: 396, y: 260, width: 18, height: 18)
        spinner.controlSize = .small
        spinner.isHidden = true
        content.addSubview(spinner)

        progressBar = NSProgressIndicator()
        progressBar.style = .bar
        progressBar.frame = NSRect(x: 20, y: 236, width: 390, height: 8)
        progressBar.minValue = 0
        progressBar.maxValue = 100
        progressBar.isHidden = true
        content.addSubview(progressBar)

        detailScroll = NSScrollView(frame: NSRect(x: 20, y: 66, width: 390, height: 158))
        detailScroll.hasVerticalScroller = true
        detailScroll.borderType = .noBorder
        detailScroll.drawsBackground = false
        detailText = NSTextView(frame: NSRect(x: 0, y: 0, width: 390, height: 158))
        detailText.isEditable = false
        detailText.drawsBackground = false
        detailText.textContainerInset = NSSize(width: 2, height: 4)
        detailText.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
        detailScroll.documentView = detailText
        content.addSubview(detailScroll)

        primaryButton = NSButton(title: "立即更新", target: self, action: #selector(primaryAction))
        primaryButton.frame = NSRect(x: 20, y: 20, width: 100, height: 30)
        primaryButton.bezelStyle = .rounded
        primaryButton.keyEquivalent = "\r"
        primaryButton.isHidden = true
        content.addSubview(primaryButton)

        viewCommitsButton = NSButton(title: "查看提交", target: self, action: #selector(viewCommits))
        viewCommitsButton.frame = NSRect(x: 126, y: 20, width: 100, height: 30)
        viewCommitsButton.bezelStyle = .rounded
        viewCommitsButton.isHidden = true
        content.addSubview(viewCommitsButton)

        closeButton = NSButton(title: "关闭", target: self, action: #selector(closeWindow))
        closeButton.frame = NSRect(x: 310, y: 20, width: 100, height: 30)
        closeButton.bezelStyle = .rounded
        closeButton.keyEquivalent = "\u{1b}"
        content.addSubview(closeButton)

        window.contentView = content
    }

    private func resetToChecking() {
        result = nil
        stopPolling()
        statusLabel.stringValue = "正在检测更新…"
        spinner.startAnimation(nil)
        spinner.isHidden = false
        progressBar.isHidden = true
        progressBar.doubleValue = 0
        detailText.string = ""
        primaryButton.isHidden = true
        primaryButton.title = "立即更新"
        primaryButton.isEnabled = true
        viewCommitsButton.isHidden = true
        viewCommitsButton.isEnabled = true
        detailScroll.isHidden = false
    }

    private func runCheck() {
        checkUpstream { [weak self] result in
            DispatchQueue.main.async { self?.handleCheckResult(result) }
        }
    }

    private func handleCheckResult(_ result: UpdateCheckResult) {
        self.result = result
        spinner.stopAnimation(nil)
        spinner.isHidden = true
        if !result.ok {
            statusLabel.stringValue = "检测更新失败"
            detailText.string = (result.error.isEmpty ? "控制台服务未就绪或返回异常（HTTP \(result.httpStatus)）。" : result.error)
                + "\n\n请先点「重启服务」后重试。"
            primaryButton.title = "重试"
            primaryButton.isHidden = false
            viewCommitsButton.isHidden = true
            return
        }
        if !result.hasUpdate || result.commits.isEmpty {
            statusLabel.stringValue = "已是最新版本 ✓"
            detailText.string = "当前代码与上游仓库一致，无需更新。"
                + (result.disclaimer.isEmpty ? "" : "\n\n\(result.disclaimer)")
            primaryButton.isHidden = true
            viewCommitsButton.isHidden = true
            return
        }
        let total = result.commits.count
        let title: String
        if result.truncated {
            title = "发现至少 \(total) 个新提交"
        } else if total > 1 {
            title = "发现 \(total) 个新提交"
        } else {
            title = "发现上游新提交"
        }
        statusLabel.stringValue = title

        var lines: [String] = []
        let shown = min(10, total)
        for commit in result.commits.prefix(shown) {
            let sha = String(commit.sha.prefix(7))
            let when = shortCommitDate(commit.date)
            var msg = commit.message.split(separator: "\n").first.map(String.init) ?? "（无提交说明）"
            if msg.count > 46 { msg = String(msg.prefix(46)) + "…" }
            lines.append(when.isEmpty ? "\(sha)  \(msg)" : "\(sha)  \(when)  \(msg)")
        }
        var footer = ""
        if result.truncated {
            footer = "\n\n上游仅返回最近 \(total) 个提交，可能还有更早的新提交。"
        }
        if !result.disclaimer.isEmpty {
            footer += "\n\(result.disclaimer)"
        }
        footer += "\n\nmain 分支拉取并重启服务即可更新。"
        detailText.string = lines.joined(separator: "\n") + footer

        primaryButton.title = "立即更新"
        primaryButton.isHidden = false
        viewCommitsButton.isHidden = false
    }

    @objc private func primaryAction() {
        if primaryButton.title == "重试" || primaryButton.title == "重新检测" {
            resetToChecking()
            runCheck()
            return
        }
        beginUpdate()
    }

    @objc private func viewCommits() {
        if let url = result?.commits.first?.url, !url.isEmpty {
            openInDefaultApp(url)
        }
    }

    @objc private func closeWindow() {
        stopPolling()
        panel?.orderOut(nil)
    }

    func windowWillClose(_ notification: Notification) {
        stopPolling()
    }

    private func beginUpdate() {
        primaryButton.isEnabled = false
        viewCommitsButton.isEnabled = false
        statusLabel.stringValue = "正在启动更新任务…"
        startUpdate { [weak self] started, message in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if !started {
                    self.statusLabel.stringValue = "启动更新失败"
                    self.detailText.string = message + "\n\n请确认控制台正在运行，或到控制台页面手动更新。"
                    self.primaryButton.isEnabled = true
                    self.primaryButton.title = "重试"
                    return
                }
                self.statusLabel.stringValue = message.isEmpty ? "正在拉取并重启服务…" : message
                self.detailText.string = "git 快进拉取后自动重启桥与控制台，通常需要一两分钟。\n此窗口可以关掉，更新在后台继续。"
                self.progressBar.isHidden = false
                self.progressBar.isIndeterminate = false
                self.progressBar.doubleValue = 3
                self.spinner.startAnimation(nil)
                self.spinner.isHidden = false
                self.beginPolling()
            }
        }
    }

    private func beginPolling() {
        pollDeadline = Date().addingTimeInterval(180)
        nullJobStreak = 0
        let timer = Timer(timeInterval: 1.5, repeats: true) { [weak self] _ in
            self?.pollOnce()
        }
        RunLoop.main.add(timer, forMode: .common)
        pollTimer = timer
    }

    private func stopPolling() {
        pollTimer?.invalidate()
        pollTimer = nil
    }

    private func pollOnce() {
        guard let deadline = pollDeadline else { stopPolling(); return }
        if Date() > deadline {
            stopPolling()
            finishUpdate(success: false, message: "更新轮询超时：请到控制台页面查看更新状态。")
            return
        }
        fetchUpdateStatus { [weak self] snapshot in
            DispatchQueue.main.async { self?.handlePollSnapshot(snapshot) }
        }
    }

    private func handlePollSnapshot(_ snapshot: UpdateJobSnapshot?) {
        guard let snapshot = snapshot else {
            // 服务正在重启（连接失败或 job 尚未建立）：连续多次为空视为重启完成。
            nullJobStreak += 1
            if nullJobStreak >= 4 {
                stopPolling()
                finishUpdate(success: true, message: "更新完成：服务已自动重启（控制台与桥均为新版本）。")
            }
            return
        }
        nullJobStreak = 0
        if snapshot.state == "running" {
            progressBar.doubleValue = Double(max(3, snapshot.progress))
            let stage = snapshot.stage.isEmpty ? "进行中" : snapshot.stage
            statusLabel.stringValue = "更新中：\(stage)（\(max(3, snapshot.progress))%）"
            return
        }
        stopPolling()
        if !snapshot.error.isEmpty {
            finishUpdate(success: false, message: "更新失败：\(snapshot.error)")
            return
        }
        if snapshot.upToDate {
            finishUpdate(success: true, message: "已是最新版本（无需更新）。")
            return
        }
        finishUpdate(success: true, message: "更新完成：服务已自动重启（控制台与桥均为新版本）。")
    }

    private func finishUpdate(success: Bool, message: String) {
        spinner.stopAnimation(nil)
        spinner.isHidden = true
        progressBar.isHidden = true
        statusLabel.stringValue = success ? "更新完成 ✓" : "更新未完成"
        detailText.string = message
        primaryButton.isEnabled = true
        primaryButton.title = "重新检测"
        viewCommitsButton.isEnabled = true
        viewCommitsButton.isHidden = true
        if success { notify("WorkBuddy Bridge", message) }
    }
}

let updateWindowController = UpdateWindowController()

// MARK: - 菜单与入口

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    var statusItem: NSStatusItem?
    var statusMenuItem: NSMenuItem?
    var autostartMenuItem: NSMenuItem?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem = item

        if let button = item.button {
            if let monogram = makeTrayIcon() {
                button.image = monogram
            } else {
                button.title = "WB"
            }
            button.toolTip = "WorkBuddy Bridge"
        }

        let menu = NSMenu()
        menu.delegate = self

        let status = NSMenuItem(title: "服务状态：检测中…", action: nil, keyEquivalent: "")
        status.isEnabled = false
        statusMenuItem = status
        menu.addItem(status)

        let open = NSMenuItem(title: "打开控制台", action: #selector(openConsole), keyEquivalent: "o")
        open.target = self
        menu.addItem(open)

        let log = NSMenuItem(title: "查看日志", action: #selector(openLog), keyEquivalent: "l")
        log.target = self
        menu.addItem(log)

        let update = NSMenuItem(title: "检查更新…", action: #selector(checkUpdate), keyEquivalent: "u")
        update.target = self
        menu.addItem(update)

        menu.addItem(.separator())

        let autostart = NSMenuItem(title: "开机自启动：读取中…", action: #selector(toggleAutostart), keyEquivalent: "")
        autostart.target = self
        autostartMenuItem = autostart
        menu.addItem(autostart)

        menu.addItem(.separator())

        let restart = NSMenuItem(title: "重启服务", action: #selector(restartServices), keyEquivalent: "r")
        restart.target = self
        menu.addItem(restart)

        let stop = NSMenuItem(title: "停止服务", action: #selector(stopServices), keyEquivalent: "")
        stop.target = self
        menu.addItem(stop)

        menu.addItem(.separator())

        let quit = NSMenuItem(title: "退出托盘", action: #selector(quitTray), keyEquivalent: "q")
        quit.target = self
        menu.addItem(quit)

        item.menu = menu

        refreshStatus()
    }

    /// 与 Windows 托盘同口径：菜单每次打开时实时回读状态。
    func menuNeedsUpdate(_ menu: NSMenu) {
        refreshStatus()
    }

    private func refreshStatus() {
        let consoleUp = probePort(dashboardPort)
        let bridgeUp = probePort(bridgePort)
        let dot = { (up: Bool) -> String in up ? "●" : "○" }
        statusMenuItem?.title = "服务状态：控制台 \(dot(consoleUp))  桥 \(dot(bridgeUp))"
        let read = readAutostartSync()
        autostartMenuItem?.isEnabled = read.supported
        let state = read.enabled ? "已开启" : "已关闭"
        autostartMenuItem?.title = "开机自启动：\(state)"
    }

    @objc func openConsole() {
        guard probePort(dashboardPort) else {
            notify("打开控制台", "控制台服务未启动 —— 请先运行根目录 启动.command")
            return
        }
        openInDefaultApp(dashboardURL)
    }

    @objc func openLog() {
        let logPath = ROOT + "/dashboard/server.log"
        guard FileManager.default.fileExists(atPath: logPath) else {
            notify("查看日志", "日志文件还不存在：dashboard/server.log")
            return
        }
        openInDefaultApp(logPath, textMode: true)
    }

    @objc func checkUpdate() {
        updateWindowController.showWindow()
    }

    @objc func toggleAutostart() {
        let current = readAutostartSync()
        guard current.supported else {
            notify("开机自启动", "当前平台不支持开机自启动")
            return
        }
        let target = !current.enabled
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let outcome = setAutostartSync(target)
            DispatchQueue.main.async {
                if outcome.ok {
                    self?.autostartMenuItem?.title = "开机自启动：\(target ? "已开启" : "已关闭")"
                    notify("开机自启动", target ? "已开启：登录后自动启动服务" : "已关闭")
                } else {
                    notify("开机自启动", "设置失败：\(outcome.error)")
                }
            }
        }
    }

    @objc func restartServices() {
        guard !nodePath.isEmpty else {
            notify("重启服务", "未找到 Node.js，无法执行（可到控制台页面操作）")
            return
        }
        statusMenuItem?.title = "服务状态：重启中…"
        runActionAsync("restart-services")
        notify("重启服务", "正在后台重启控制台与桥，稍候几秒")
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
            self?.refreshStatus()
        }
    }

    @objc func stopServices() {
        guard !nodePath.isEmpty else {
            notify("停止服务", "未找到 Node.js，无法执行（可到控制台页面操作）")
            return
        }
        runActionAsync("stop-services")
        notify("停止服务", "正在后台停止控制台与桥")
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
            self?.refreshStatus()
        }
    }

    @objc func quitTray() {
        if let item = statusItem {
            NSStatusBar.system.removeStatusItem(item)
        }
        NSApp.terminate(nil)
    }
}

// MARK: - 自检模式（CI / 安装验证，不进菜单栏）

func runSelfTest() -> Never {
    let consoleUp = probePort(dashboardPort)
    let bridgeUp = probePort(bridgePort)
    let autostart = readAutostartSync()
    let nodeOk = nodeWorks()
    let parts = [
        "\"root\":\"\(ROOT.replacingOccurrences(of: "\"", with: ""))\"",
        "\"node\":\"\(nodePath.replacingOccurrences(of: "\"", with: ""))\"",
        "\"nodeWorks\":\(nodeOk)",
        "\"icon\":\"WB-monogram\"",
        "\"dashboardPort\":\(dashboardPort)",
        "\"bridgePort\":\(bridgePort)",
        "\"dashboardUp\":\(consoleUp)",
        "\"bridgeUp\":\(bridgeUp)",
        "\"autostartSupported\":\(autostart.supported)",
        "\"autostartEnabled\":\(autostart.enabled)",
    ]
    FileHandle.standardOutput.write(Data("{\(parts.joined(separator: ","))}\n".utf8))
    exit(nodeOk ? 0 : 1)
}

if envValue("WORKBUDDY_TRAY_SELFTEST") != nil {
    runSelfTest()
}

// MARK: - 入口

let appDelegate = AppDelegate()
let app = NSApplication.shared
app.delegate = appDelegate
app.setActivationPolicy(.accessory) // 不占用 Dock 图标
app.run()
