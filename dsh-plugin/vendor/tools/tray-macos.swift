// WorkBuddy Bridge — native macOS menu-bar tray (zero npm dependencies).
//
// 与 tools/tray-manager.ps1（Windows 托盘）功能对齐：
//   服务状态实时回读 / 打开控制台 / 查看日志 / 检测更新 / 开机自启动开关 /
//   重启服务 / 停止服务 / 退出托盘。所有动作复用 tools/tray-actions.mjs，
//   两个托盘共享同一套行为口径。
//
// 由 tools/launch-tray.mjs 按需编译（无预编译产物，源码即交付物）：
//   swiftc -O -swift-version 5 -framework AppKit -framework Foundation \
//     tools/tray-macos.swift -o build/tray-macos
//
// 运行环境变量（launch-tray.mjs 传入）：
//   WORKBUDDY_TRAY_ROOT  仓库根目录（缺省按二进制所在目录上溯一级）
//   WORKBUDDY_NODE_BIN   node 可执行文件（缺省按常见路径探测）
//   DASHBOARD_PORT       控制台端口（缺省读 .env，再缺省 8792）
//   WORKBUDDY_PORT       桥端口（缺省读 .env，再缺省 8790）
//
// 自检模式（供 CI / 安装后验证，不进菜单栏）：
//   WORKBUDDY_TRAY_SELFTEST=1 ./build/tray-macos   → 打印一行 JSON 后退出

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

// MARK: - node 定位（与 启动.command 的 find_node 同一口径 + 显式环境变量优先）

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

/// 后台执行 tray-actions.mjs 动作；输出写入 dashboard/tray-macos.log。
func runActionAsync(_ action: String, extraArgs: [String] = []) {
    guard !nodePath.isEmpty else { return }
    DispatchQueue.global(qos: .userInitiated).async {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: nodePath)
        process.arguments = [ROOT + "/tools/tray-actions.mjs", action] + extraArgs
        process.currentDirectoryURL = URL(fileURLWithPath: ROOT)
        process.environment = cleanEnv
        let logPath = ROOT + "/dashboard/tray-macos.log"
        FileManager.default.createFile(atPath: logPath, contents: nil)
        if let handle = FileHandle(forWritingAtPath: logPath) {
            _ = try? handle.seekToEnd()
            process.standardOutput = handle
            process.standardError = handle
        }
        do { try process.run() } catch { return }
        process.waitUntilExit()
    }
}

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

func setAutostartSync(_ enabled: Bool) -> Bool {
    let flag = enabled ? "true" : "false"
    let script = "import { setAutostart, readAutostart } from '\(autostartLibURL)';"
        + " await setAutostart(\(flag));"
        + " console.log(JSON.stringify(readAutostart()));"
    guard let out = runNodeSync(script, timeout: 10), let data = out.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        return false
    }
    return obj["enabled"] as? Bool ?? false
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

// MARK: - 动作反馈（与 tray-manager.ps1 的提示语对齐）

func handleAction(_ action: String, successTitle: String, successBody: String) {
    guard !nodePath.isEmpty else {
        notify("WorkBuddy Bridge", "未找到 Node.js，无法执行「\(action)」")
        return
    }
    DispatchQueue.global(qos: .userInitiated).async {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: nodePath)
        process.arguments = [ROOT + "/tools/tray-actions.mjs", action]
        process.currentDirectoryURL = URL(fileURLWithPath: ROOT)
        process.environment = cleanEnv
        let logPath = ROOT + "/dashboard/tray-macos.log"
        FileManager.default.createFile(atPath: logPath, contents: nil)
        let outPipe = Pipe()
        process.standardOutput = outPipe
        if let handle = FileHandle(forWritingAtPath: logPath) {
            _ = try? handle.seekToEnd()
            process.standardError = handle
        }
        do { try process.run() } catch {
            notify("WorkBuddy Bridge", "动作执行失败：\(error.localizedDescription)")
            return
        }
        process.waitUntilExit()
        let out = String(data: outPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        DispatchQueue.main.async {
            if process.terminationStatus == 0 {
                notify(successTitle, successBody)
            } else {
                let reason = out.trimmingCharacters(in: .whitespacesAndNewlines)
                notify(successTitle, reason.isEmpty ? "执行失败，详见 dashboard/tray-macos.log" : String(reason.suffix(120)))
            }
        }
    }
}

func handleCheckUpdate() {
    guard !nodePath.isEmpty else {
        notify("检查更新", "未找到 Node.js，无法执行检测")
        return
    }
    DispatchQueue.global(qos: .userInitiated).async {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: nodePath)
        process.arguments = [ROOT + "/tools/tray-actions.mjs", "check-update"]
        process.currentDirectoryURL = URL(fileURLWithPath: ROOT)
        process.environment = cleanEnv
        let outPipe = Pipe()
        let errPipe = Pipe()
        process.standardOutput = outPipe
        process.standardError = errPipe
        do { try process.run() } catch {
            notify("检查更新", "执行失败：\(error.localizedDescription)")
            return
        }
        process.waitUntilExit()
        let out = String(data: outPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        DispatchQueue.main.async {
            var message = "检测完成，详情见控制台"
            if let data = out.data(using: .utf8),
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                if let updateAvailable = obj["updateAvailable"] as? Bool {
                    message = updateAvailable ? "发现新版本，可到控制台一键更新" : "已是最新版本"
                } else if let upToDate = obj["upToDate"] as? Bool {
                    message = upToDate ? "已是最新版本" : "发现新版本，可到控制台一键更新"
                } else if let error = obj["error"] as? String {
                    message = "检测失败：\(String(error.suffix(100)))"
                }
            }
            notify("检查更新", message)
        }
    }
}

// MARK: - 菜单

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    var statusItem: NSStatusItem?
    var statusMenuItem: NSMenuItem?
    var autostartMenuItem: NSMenuItem?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem = item

        if let button = item.button {
            var icon: NSImage?
            for name in ["point.3.connected.by.line.within.circle",
                         "antenna.radiowaves.left.and.right",
                         "circle.grid.2x2"] {
                if let image = NSImage(systemSymbolName: name, accessibilityDescription: "WorkBuddy Bridge") {
                    icon = image
                    break
                }
            }
            if let icon = icon {
                icon.isTemplate = true
                button.image = icon
            } else {
                button.title = "WB"
            }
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

        let update = NSMenuItem(title: "检测更新", action: #selector(checkUpdate), keyEquivalent: "u")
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

    /// 系统级打开（零 node 依赖，控制台/日志永不因环境问题失灵）。
    func openInDefaultApp(_ target: String, textMode: Bool = false) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        process.arguments = textMode ? ["-t", target] : [target]
        do { try process.run() } catch {
            notify("WorkBuddy Bridge", "打开失败：\(error.localizedDescription)")
        }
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
        handleCheckUpdate()
    }

    @objc func toggleAutostart() {
        let current = readAutostartSync()
        guard current.supported else {
            notify("开机自启动", "当前平台不支持开机自启动")
            return
        }
        let target = !current.enabled
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let ok = setAutostartSync(target)
            DispatchQueue.main.async {
                if ok {
                    self?.autostartMenuItem?.title = "开机自启动：\(target ? "已开启" : "已关闭")"
                    notify("开机自启动", target ? "已开启：登录后自动启动服务" : "已关闭")
                } else {
                    notify("开机自启动", "设置失败，详见 dashboard/tray-macos.log")
                }
            }
        }
    }

    @objc func restartServices() {
        handleAction("restart-services", successTitle: "重启服务", successBody: "服务已重启")
    }

    @objc func stopServices() {
        handleAction("stop-services", successTitle: "停止服务", successBody: "服务已停止")
    }

    @objc func quitTray() {
        NSStatusBar.system.removeStatusItem(statusItem ?? NSStatusItem())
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
