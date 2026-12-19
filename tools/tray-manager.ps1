#Requires -Version 5.1
# =====================================================================
#  WorkBuddy Bridge - system tray manager
#  Windows Forms NotifyIcon + a lightweight polling timer that sends the
#  dashboard window to the tray when it is minimized.
#
#  PERFORMANCE CONTRACT (do not regress):
#    No WMI (Get-CimInstance) anywhere in the message loop or menu handlers.
#    Chrome PIDs come from the .NET Process API and are cached for 3s;
#    port checks use TcpClient.BeginConnect with a short timeout.
#    A WMI call in the UI thread costs ~390ms here and freezes the menu.
#
#  Zero third-party dependency. Run hidden by tools/launch-tray.mjs.
# =====================================================================

$ErrorActionPreference = 'Stop'

$TracePath = Join-Path (Split-Path -Parent $PSScriptRoot) 'dashboard\tray.trace.log'
function Write-TrayTrace([string]$msg) {
  try { Add-Content -LiteralPath $TracePath -Value ((Get-Date -Format 'HH:mm:ss') + ' ' + $msg) -Encoding UTF8 } catch { }
}
Write-TrayTrace 'START ps1'

# Single instance guard (keeps a second tray icon from stacking up)
$createdNew = $false
$script:trayMutex = New-Object System.Threading.Mutex($true, 'Local\WorkBuddyBridgeTray', [ref]$createdNew)
if (-not $createdNew) { Write-TrayTrace 'DUPLICATE exit'; exit 0 }
Write-TrayTrace 'mutex acquired'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$Root        = Split-Path -Parent $PSScriptRoot
$NodeExe     = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $NodeExe) { $NodeExe = Join-Path $env:ProgramFiles 'nodejs\node.exe' }
$Actions     = Join-Path $Root 'tools\tray-actions.mjs'
$Launcher    = Join-Path $Root 'tools\launch-detached.mjs'

# 托盘长期驻留会继承拉起时的环境快照：会话注入的 NODE_OPTIONS 可能指向客户端
# 升级后已删除的版本化 shim，spawn 的 node 启动即失败且 stderr 被吞。调用 node
# 前临时清掉 NODE_OPTIONS（代理变量保留：上游 curl 需要），调用后恢复；stderr
# 写进 trace，不再用 2>$null 吞错。
function Invoke-NodeClean {
  param([string[]]$NodeArgs)
  $savedNodeOptions = [Environment]::GetEnvironmentVariable('NODE_OPTIONS', 'Process')
  Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue
  Push-Location $Root
  try {
    $out = (& $NodeExe @NodeArgs 2>&1 | Out-String).Trim()
    if ($out) { Write-TrayTrace ('node-helper: ' + $out.Substring(0, [Math]::Min(400, $out.Length))) }
    return $out
  } catch {
    Write-TrayTrace ('node-helper threw: ' + $_.Exception.Message)
    return ''
  } finally {
    Pop-Location
    if ($null -eq $savedNodeOptions) { Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue }
    else { $env:NODE_OPTIONS = $savedNodeOptions }
  }
}
# 控制台 / 桥端口跟随 .env（DASHBOARD_PORT / WORKBUDDY_PORT），默认 8792 / 8790
$DashboardPort = 8792
$BridgePort    = 8790
$EnvFile = Join-Path $Root '.env'
if (Test-Path -LiteralPath $EnvFile) {
  foreach ($line in Get-Content -LiteralPath $EnvFile -ErrorAction SilentlyContinue) {
    if ($line -match '^\s*(?:export\s+)?DASHBOARD_PORT\s*=\s*"?(\d+)"?\s*$') { $DashboardPort = [int]$Matches[1] }
    if ($line -match '^\s*(?:export\s+)?WORKBUDDY_PORT\s*=\s*"?(\d+)"?\s*$') { $BridgePort = [int]$Matches[1] }
  }
}
$Url         = "http://127.0.0.1:$DashboardPort/"

Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;
using System.Runtime.InteropServices;
public static class WbTrayWin32 {
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("gdi32.dll")] public static extern IntPtr CreateRoundRectRgn(int x1, int y1, int x2, int y2, int w, int h);
  [DllImport("user32.dll")] public static extern int SetWindowRgn(IntPtr hWnd, IntPtr hRgn, bool bRedraw);
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  public const int SW_HIDE = 0;
  public const int SW_SHOW = 5;
  public const int SW_RESTORE = 9;
}

// Rounded, Fluent-style renderer. Drawing happens once per popup only — never
// in the message loop — so the menu stays as fast as the WMI-free build.
public class WbRoundedRenderer : ToolStripProfessionalRenderer {
  public WbRoundedRenderer() : base(new WbPalette()) { }
  protected override void OnRenderToolStripBackground(ToolStripRenderEventArgs e) {
    Graphics g = e.Graphics;
    g.SmoothingMode = SmoothingMode.AntiAlias;
    Rectangle r = new Rectangle(0, 0, e.ToolStrip.Width - 1, e.ToolStrip.Height - 1);
    using (GraphicsPath p = RoundRect(r, 10)) {
      using (SolidBrush b = new SolidBrush(Color.FromArgb(252, 252, 252)))
        g.FillPath(b, p);
    }
  }
  protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e) {
    Graphics g = e.Graphics;
    g.SmoothingMode = SmoothingMode.AntiAlias;
    Rectangle r = new Rectangle(0, 0, e.ToolStrip.Width - 1, e.ToolStrip.Height - 1);
    using (GraphicsPath p = RoundRect(r, 10)) {
      using (Pen pen = new Pen(Color.FromArgb(215, 215, 215)))
        g.DrawPath(pen, p);
    }
  }
  protected override void OnRenderMenuItemBackground(ToolStripItemRenderEventArgs e) {
    if (e.Item.Selected && e.Item.Enabled) {
      Graphics g = e.Graphics;
      g.SmoothingMode = SmoothingMode.AntiAlias;
      Rectangle r = new Rectangle(2, 1, e.Item.Width - 5, e.Item.Height - 2);
      using (GraphicsPath p = RoundRect(r, 6)) {
        using (SolidBrush b = new SolidBrush(Color.FromArgb(220, 235, 252)))
          g.FillPath(b, p);
      }
    }
  }
  protected override void OnRenderImageMargin(ToolStripRenderEventArgs e) { }
  private static GraphicsPath RoundRect(Rectangle r, int rad) {
    GraphicsPath p = new GraphicsPath();
    int d = rad * 2;
    p.AddArc(r.X, r.Y, d, d, 180, 90);
    p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
    p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
    p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
    p.CloseFigure();
    return p;
  }
}

public class WbPalette : ProfessionalColorTable {
  public override Color MenuBorder { get { return Color.FromArgb(215, 215, 215); } }
  public override Color MenuItemBorder { get { return Color.Transparent; } }
  public override Color ToolStripDropDownBackground { get { return Color.FromArgb(252, 252, 252); } }
  public override Color MenuItemSelected { get { return Color.FromArgb(220, 235, 252); } }
  public override Color SeparatorLight { get { return Color.FromArgb(232, 232, 232); } }
  public override Color SeparatorDark { get { return Color.FromArgb(232, 232, 232); } }
}
'@ -ReferencedAssemblies System.Windows.Forms, System.Drawing

$script:appHwnd = [IntPtr]::Zero

# ---- cached Chrome PID set: replaces the ~390ms WMI call in the old loop ----
$script:chromePids   = [System.Collections.Generic.HashSet[int]]::new()
$script:chromePidsAt = [datetime]::MinValue
function Refresh-ChromePids {
  $age = ((Get-Date) - $script:chromePidsAt).TotalSeconds
  if ($age -lt 3 -and $script:chromePids.Count -gt 0) { return }
  $script:chromePids.Clear()
  try {
    foreach ($p in [System.Diagnostics.Process]::GetProcessesByName('chrome')) {
      [void]$script:chromePids.Add($p.Id)
    }
  } catch { }
  $script:chromePidsAt = Get-Date
}

function Get-AppWindow {
  param([switch]$Force)
  # Find the dashboard window owned by Chrome. Normal Chrome tabs carry the
  # "- Google Chrome" suffix, so they are skipped on purpose (hiding one tab
  # would hide every tab). Match on the live title + cached Chrome PID only.
  if ($Force) { $script:chromePidsAt = [datetime]::MinValue }
  Refresh-ChromePids
  $box = New-Object 'object[]' 1
  $box[0] = [IntPtr]::Zero
  $pids = $script:chromePids
  $cb = [WbTrayWin32+EnumWindowsProc]{
    param($hWnd, $lParam)
    $len = [WbTrayWin32]::GetWindowTextLength($hWnd)
    if ($len -lt 5) { return $true }
    $sb = New-Object System.Text.StringBuilder ($len + 2)
    [void][WbTrayWin32]::GetWindowText($hWnd, $sb, $sb.Capacity)
    $title = $sb.ToString()
    if ($title -notlike '*WorkBuddy*' -or $title -notlike '*桥*') { return $true }
    if ($title -like '*- Google Chrome*') { return $true }
    [uint32]$procId = 0
    [void][WbTrayWin32]::GetWindowThreadProcessId($hWnd, [ref]$procId)
    if ($pids.Contains([int]$procId)) { $box[0] = $hWnd; return $false }
    return $true
  }
  [void][WbTrayWin32]::EnumWindows($cb, [IntPtr]::Zero)
  $script:appHwnd = $box[0]
  return $box[0]
}

# ---- fast local port probe: never blocks the UI thread ----
function Test-PortFast([int]$port) {
  $c = New-Object Net.Sockets.TcpClient
  try {
    $iar = $c.BeginConnect('127.0.0.1', $port, $null, $null)
    if (-not $iar.AsyncWaitHandle.WaitOne(150)) { return $false }
    $c.EndConnect($iar)
    return $true
  } catch { return $false }
  finally { $c.Close() }
}
function Test-Server { return (Test-PortFast $DashboardPort) }
function Wait-ServerReady([int]$TimeoutMs = 10000) {
  $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
  while ((Get-Date) -lt $deadline) {
    if (Test-PortFast $DashboardPort) { return $true }
    Start-Sleep -Milliseconds 150
  }
  return (Test-PortFast $DashboardPort)
}
function Show-Balloon([string]$title, [string]$text, [string]$icon = 'Info') {
  try {
    if ($script:tray) {
      $ic = [System.Windows.Forms.ToolTipIcon]::Info
      if ($icon -eq 'Warning') { $ic = [System.Windows.Forms.ToolTipIcon]::Warning }
      $script:tray.ShowBalloonTip(4500, $title, $text, $ic)
    }
  } catch { Write-TrayTrace ('balloon failed: ' + $_.Exception.Message) }
}

function Get-PortOwner([int]$port) {
  try {
    $conn = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
    if ($conn) { return [int](($conn | Select-Object -First 1).OwningProcess) }
  } catch { }
  return 0
}

function Start-Server {
  if (-not (Test-Server)) {
    [void](Invoke-NodeClean -NodeArgs @($Launcher))
  }
}
function Stop-Server {
  # Ports identify the exact console/bridge PIDs without scanning processes.
  foreach ($port in $DashboardPort, $BridgePort) {
    $owner = Get-PortOwner $port
    if ($owner -gt 0 -and $owner -ne $PID) {
      Stop-Process -Id $owner -Force -ErrorAction SilentlyContinue
    }
  }
}

function Show-Console {
  $h = Get-AppWindow -Force
  if ($h -ne [IntPtr]::Zero) {
    [void][WbTrayWin32]::ShowWindow($h, [WbTrayWin32]::SW_SHOW)
    [void][WbTrayWin32]::ShowWindow($h, [WbTrayWin32]::SW_RESTORE)
    [void][WbTrayWin32]::SetForegroundWindow($h)
  } else {
    $wasUp = Test-Server
    Start-Server
    # 等端口真的监听再开浏览器：旧实现拉起后立刻 open，冷启动慢时会先看到
    # 「无法访问此网站」，用户以为坏了又点一次。
    if (-not $wasUp -and -not (Wait-ServerReady 10000)) {
      [System.Windows.Forms.MessageBox]::Show(
        "控制台启动失败，请查看日志：`n$Root\dashboard\server.err.log",
        'WorkBuddy Bridge', 'OK', 'Warning')
      return
    }
    [void](Invoke-NodeClean -NodeArgs @($Actions, 'open'))
  }
}
function Show-Log {
  [void](Invoke-NodeClean -NodeArgs @($Actions, 'log'))
}

# ---------------- detect upstream updates (on demand, from tray) ----------------
function Open-CommitUrl([string]$url) {
  if (-not $url) { return }
  [void](Invoke-NodeClean -NodeArgs @($Actions, 'open-url', $url))
}
function Check-Updates {
  $wasUp = Test-Server
  Start-Server
  # 冷启动时控制台要几百毫秒才监听；不等就调 check-update 会拿到连接失败
  if (-not $wasUp -and -not (Wait-ServerReady 10000)) {
    [System.Windows.Forms.MessageBox]::Show(
      "控制台服务启动失败，请查看日志：`n$Root\dashboard\server.err.log",
      'WorkBuddy Bridge · 检测更新', 'OK', 'Warning')
    return
  }
  $raw = Invoke-NodeClean -NodeArgs @($Actions, 'check-update')
  Write-TrayTrace ('check-update raw: ' + $raw)

  $info = $null
  if ($raw) {
    try { $info = $raw | ConvertFrom-Json } catch { $info = $null }
  }
  if (-not $info) {
    [System.Windows.Forms.MessageBox]::Show(
      '检测更新失败：控制台服务未就绪或返回数据无法解析。请先点「重启服务」后重试。',
      'WorkBuddy Bridge · 检测更新', 'OK', 'Warning')
    return
  }
  $disc = [string]$info.disclaimer
  if (-not $info.ok) {
    $err = if ($info.error) { [string]$info.error } else { '未知错误' }
    [System.Windows.Forms.MessageBox]::Show(
      ('检测更新失败：' + $err + "`n`n" + $disc),
      'WorkBuddy Bridge · 检测更新', 'OK', 'Warning')
    return
  }
  if ($info.hasUpdate -and $info.commit) {
    $c = $info.commit
    $date = [string]$c.date
    $msg = [string]$c.message
    $body = "发现上游新提交：`n`n提交日期：" + $date + "`n提交说明：" + $msg + "`n`n" + $disc + "`n`n是：立即在后台更新并重启控制台（推荐）`n否：打开提交页面查看`n取消：稍后再说"
    $ans = [System.Windows.Forms.MessageBox]::Show(
      $body, 'WorkBuddy Bridge · 发现新提交', 'YesNoCancel', 'Question')
    if ($ans -eq [System.Windows.Forms.DialogResult]::Yes) {
      $updRaw = Invoke-NodeClean -NodeArgs @($Actions, 'update')
      Write-TrayTrace ('update raw: ' + $updRaw)
      $upd = $null
      if ($updRaw) { try { $upd = $updRaw | ConvertFrom-Json } catch { $upd = $null } }
      if ($upd -and $upd.ok -and $upd.started) {
        [System.Windows.Forms.MessageBox]::Show(
          "已开始后台更新：正在拉取最新代码并重启控制台与桥。`n稍等几秒刷新控制台页面即可（进度与记录见控制台「设置」）。",
          'WorkBuddy Bridge · 后台更新', 'OK', 'Information')
      } elseif ($upd -and $upd.ok -and $upd.updated) {
        $to = [string]$upd.to
        if ($to.Length -gt 8) { $to = $to.Substring(0, 8) }
        [System.Windows.Forms.MessageBox]::Show(
          ('已更新到 ' + $to + "，控制台与桥正在后台重启。`n稍等几秒刷新控制台页面即可（页面会自动重载）。"),
          'WorkBuddy Bridge · 更新完成', 'OK', 'Information')
      } elseif ($upd -and $upd.ok -and $upd.upToDate) {
        [System.Windows.Forms.MessageBox]::Show('当前已经是最新版本，无需更新。', 'WorkBuddy Bridge · 检测更新', 'OK', 'Information')
      } else {
        $uerr = if ($upd -and $upd.error) { [string]$upd.error } else { '未知错误' }
        [System.Windows.Forms.MessageBox]::Show(('更新失败：' + $uerr + "`n`n" + $disc), 'WorkBuddy Bridge · 更新失败', 'OK', 'Warning')
      }
    } elseif ($ans -eq [System.Windows.Forms.DialogResult]::No) { Open-CommitUrl ([string]$c.url) }
  } else {
    $sha = ''
    if ($info.commit -and $info.commit.sha) {
      $sha = ([string]$info.commit.sha).Substring(0, [Math]::Min(8, ([string]$info.commit.sha).Length))
    }
    [System.Windows.Forms.MessageBox]::Show(
      ("当前已是最新版本。" + "`n`n最近提交：" + $sha + "`n检查时间：" + [string]$info.checkedAt + "`n`n" + $disc),
      'WorkBuddy Bridge · 检测更新', 'OK', 'Information')
  }
}

# ---------------- auto-start at logon (HKCU Run key, no admin needed) ----------------
$script:RunKeyPath   = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$script:RunValueName = 'WorkBuddyBridgeTray'
function Get-NodeAbsolutePath {
  $cmd = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
  if ($cmd) { return $cmd }
  $candidates = @(
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
  )
  foreach ($c in $candidates) { if ($c -and (Test-Path -LiteralPath $c)) { return $c } }
  return $null
}
function Get-AutoStartCommand {
  $nodeAbs = Get-NodeAbsolutePath
  if (-not $nodeAbs) { return $null }
  $autoScript = Join-Path $script:Root 'tools\autostart.mjs'
  if (-not (Test-Path -LiteralPath $autoScript)) { return $null }
  return ('"' + $nodeAbs + '" "' + $autoScript + '"')
}
function Test-AutoStartEnabled {
  try {
    $props = Get-ItemProperty -LiteralPath $script:RunKeyPath -Name $script:RunValueName -ErrorAction SilentlyContinue
    if (-not $props) { return $false }
    return $true
  } catch { return $false }
}

# ---------------- tray icon + context menu (rounded Fluent style) ----------------
$menu = New-Object System.Windows.Forms.ContextMenuStrip
# Rounded corners, soft highlight, clean separators — drawn once per popup.
$menu.Renderer = New-Object WbRoundedRenderer
$menu.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9)
$script:rgnApplied = $false

$itemOpen = $menu.Items.Add('打开控制台')
$itemOpen.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9, [System.Drawing.FontStyle]::Bold)
$itemOpen.add_Click({ Show-Console })
$itemLog = $menu.Items.Add('查看实时日志')
$itemLog.add_Click({ Show-Log })
$itemUpdate = $menu.Items.Add('检测更新')
$itemUpdate.add_Click({ Check-Updates })

$menu.Items.Add('-') | Out-Null

# Status parent with two read-only child rows + service actions.
$script:itemStatus = $menu.Items.Add('服务状态  [检查中]')
$script:itemStatus.Enabled = $true
$script:itemConsole = $script:itemStatus.DropDown.Items.Add('控制台服务  检查中…')
$script:itemConsole.Enabled = $false
$script:itemBridge = $script:itemStatus.DropDown.Items.Add('API 桥  检查中…')
$script:itemBridge.Enabled = $false
$script:itemStatus.DropDown.Items.Add('-') | Out-Null
$itemRestart2 = $script:itemStatus.DropDown.Items.Add('重启服务')
$itemRestart2.add_Click({ Stop-Server; Start-Sleep -Milliseconds 800; Start-Server })
$itemStop2 = $script:itemStatus.DropDown.Items.Add('停止服务')
$itemStop2.add_Click({ Stop-Server })

function Update-StatusItems {
  $srvUp = Test-PortFast $DashboardPort
  $brUp  = Test-PortFast $BridgePort
  if ($srvUp -and $brUp) {
    $script:itemStatus.Text = '服务状态  [运行中]'
  } elseif (-not $srvUp -and -not $brUp) {
    $script:itemStatus.Text = '服务状态  [已停止]'
  } else {
    $script:itemStatus.Text = '服务状态  [部分停止]'
  }
  if ($srvUp) { $script:itemConsole.Text = "控制台服务  运行中 ($DashboardPort)" }
  else { $script:itemConsole.Text = '控制台服务  已停止' }
  if ($brUp) { $script:itemBridge.Text = "API 桥  运行中 ($BridgePort)" }
  else { $script:itemBridge.Text = 'API 桥  已停止' }
}

$menu.Items.Add('-') | Out-Null

# 直接显示状态的开关（菜单项文字带「已开启 ✓ / 未开启」）：默认的勾选标记被
# 自绘圆角菜单盖掉时用户看不出它是开关；状态文字在任何渲染器下都一眼可辨。
function Update-AutoStartItem {
  if (Test-AutoStartEnabled) {
    $script:itemAutoStart.Text = '开机自动启动：已开启  ✓'
  } else {
    $script:itemAutoStart.Text = '开机自动启动：未开启'
  }
}
$script:itemAutoStart = $menu.Items.Add('开机自动启动：未开启')
$script:itemAutoStart.add_Click({
  try {
    $currently = Test-AutoStartEnabled
    if (-not $currently) {
      $cmd = Get-AutoStartCommand
      if (-not $cmd) {
        [System.Windows.Forms.MessageBox]::Show(
          '未找到 Node.js 或启动脚本，无法启用开机自启动。',
          'WorkBuddy Bridge', 'OK', 'Warning')
        Update-AutoStartItem
        return
      }
      if (-not (Test-Path -LiteralPath $script:RunKeyPath)) { New-Item -Path $script:RunKeyPath -Force | Out-Null }
      Set-ItemProperty -LiteralPath $script:RunKeyPath -Name $script:RunValueName -Value $cmd -Type String
      Write-TrayTrace ('autostart enabled: ' + $cmd)
      Show-Balloon '已开启开机自动启动' '下次登录 Windows 时会在后台自动启动控制台和托盘，不需要手动双击。'
    } else {
      Remove-ItemProperty -LiteralPath $script:RunKeyPath -Name $script:RunValueName -ErrorAction SilentlyContinue
      Write-TrayTrace 'autostart disabled'
      Show-Balloon '已关闭开机自动启动' '下次登录 Windows 时不再自动启动，需要时双击 启动.cmd。'
    }
    Update-AutoStartItem
  } catch {
    Write-TrayTrace ('autostart toggle failed: ' + $_.Exception.Message)
    Show-Balloon '开机自动启动设置失败' ('原因：' + $_.Exception.Message) 'Warning'
    Update-AutoStartItem
  }
})

$itemRefresh = $menu.Items.Add('刷新状态')
$itemRefresh.add_Click({ Update-StatusItems })

$menu.Items.Add('-') | Out-Null

$itemExit = $menu.Items.Add('退出托盘（服务继续运行）')
$itemExit.add_Click({
  $script:tray.Visible = $false
  $script:tray.Dispose()
  $script:timer.Stop()
  [System.Windows.Forms.Application]::Exit()
})

$tray = New-Object System.Windows.Forms.NotifyIcon
$TrayIco = Join-Path $PSScriptRoot 'workbuddy-tray.ico'
if (Test-Path -LiteralPath $TrayIco) {
  try {
    $tray.Icon = New-Object System.Drawing.Icon($TrayIco)
    Write-TrayTrace ('icon custom ' + (Split-Path -Leaf $TrayIco) + ' ' + $tray.Icon.Width + 'x' + $tray.Icon.Height)
  } catch {
    $tray.Icon = [System.Drawing.SystemIcons]::Application
    Write-TrayTrace ('icon fallback: ' + $_.Exception.Message)
  }
} else {
  $tray.Icon = [System.Drawing.SystemIcons]::Application
  Write-TrayTrace 'icon fallback: ico missing'
}
$tray.Text = 'WorkBuddy 本地 API 桥 · 控制台（双击打开）'
# Refresh status + autostart checkmark every time the menu opens (both fast,
# no WMI) so the grouping always reflects reality.
$menu.add_Opening({
  Update-StatusItems
  Update-AutoStartItem
  # Clip the popup to a rounded rectangle ONCE (handle exists at first open).
  # SetWindowRgn takes ownership; never call it again or DeleteObject here.
  if (-not $script:rgnApplied) {
    try {
      $h = $menu.Handle
      if ($h -ne [IntPtr]::Zero -and $menu.Width -gt 0 -and $menu.Height -gt 0) {
        $rgn = [WbTrayWin32]::CreateRoundRectRgn(0, 0, $menu.Width, $menu.Height, 20, 20)
        [void][WbTrayWin32]::SetWindowRgn($h, $rgn, $true)
        $script:rgnApplied = $true
        Write-TrayTrace ('menu rounded region applied ' + $menu.Width + 'x' + $menu.Height)
      }
    } catch {
      Write-TrayTrace ('menu region failed: ' + $_.Exception.Message)
    }
  }
})
$tray.ContextMenuStrip = $menu
$tray.Visible = $true
$tray.add_DoubleClick({ Show-Console })
$script:tray = $tray
Write-TrayTrace 'tray icon created'
# 首次可见时给一条气泡提示：托盘图标常被 Windows 收进「^」隐藏区，不提示很多人找不到
Show-Balloon 'WorkBuddy 桥已在后台运行' "双击图标打开控制台；右键可检测更新、一键更新、开关开机自启、重启或停止服务。`n找不到图标时，点任务栏右下角的「^」展开隐藏图标。"


# ---------------- minimize-to-tray polling (500ms, WMI-free) ----------------
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 500
$timer.add_Tick({
  $h = Get-AppWindow
  if ($h -ne [IntPtr]::Zero -and [WbTrayWin32]::IsIconic($h)) {
    [void][WbTrayWin32]::ShowWindow($h, [WbTrayWin32]::SW_HIDE)
  }
})
$timer.Start()
$script:timer = $timer

Write-TrayTrace 'entering message loop'
[System.Windows.Forms.Application]::Run()
Write-TrayTrace 'message loop exited'
