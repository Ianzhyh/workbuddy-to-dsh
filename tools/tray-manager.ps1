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
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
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

// 每个菜单项的附加信息：矢量图标名 + 右侧提示（状态 / 补充说明）。
public class WbMenuItemTag {
  public string Icon;
  public string Hint;
  public WbMenuItemTag() { Icon = ""; Hint = ""; }
  public WbMenuItemTag(string icon, string hint) { Icon = icon ?? ""; Hint = hint ?? ""; }
}

public static class WbDraw {
  public static float Scale(Graphics g) {
    try { return g.DpiX / 96f; } catch { return 1f; }
  }
  public static float ScreenScale() {
    try { using (Graphics g = Graphics.FromHwnd(IntPtr.Zero)) { return g.DpiX / 96f; } } catch { return 1f; }
  }
  public static GraphicsPath Round(RectangleF r, float rad) {
    GraphicsPath p = new GraphicsPath();
    float d = rad * 2f;
    if (d > r.Width) d = r.Width;
    if (d > r.Height) d = r.Height;
    if (d <= 0f) { p.AddRectangle(r); return p; }
    p.AddArc(r.X, r.Y, d, d, 180, 90);
    p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
    p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
    p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
    p.CloseFigure();
    return p;
  }
  public static void RoundRect(Graphics g, Pen pen, float x, float y, float w, float h, float r) {
    using (GraphicsPath p = Round(new RectangleF(x, y, w, h), r)) g.DrawPath(pen, p);
  }
}

// 与控制台同一套 Tactile Surface 配色 + 细线矢量图标（Lucide 风格，16 单位网格）。
// 菜单打开频繁，按 emil-design-eng 原则不做入场动画：即时响应、悬停 100ms 内出反馈。
public class WbRoundedRenderer : ToolStripProfessionalRenderer {
  public bool Dark = false;
  private Font titleFont;
  private Font subFont;
  private Font hintFont;
  public WbRoundedRenderer() : base(new WbPalette()) {
    titleFont = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Bold);
    subFont = new Font("Microsoft YaHei UI", 8f, FontStyle.Regular);
    hintFont = new Font("Microsoft YaHei UI", 8f, FontStyle.Regular);
  }
  private Color Pane { get { return Dark ? Color.FromArgb(34, 34, 37) : Color.FromArgb(255, 255, 255); } }
  private Color Border { get { return Dark ? Color.FromArgb(60, 60, 65) : Color.FromArgb(223, 223, 228); } }
  private Color Text { get { return Dark ? Color.FromArgb(245, 245, 247) : Color.FromArgb(29, 29, 31); } }
  private Color Muted { get { return Dark ? Color.FromArgb(142, 142, 147) : Color.FromArgb(110, 110, 115); } }
  private Color IconMuted { get { return Dark ? Color.FromArgb(142, 142, 147) : Color.FromArgb(134, 134, 139); } }
  private Color Faint { get { return Dark ? Color.FromArgb(99, 99, 102) : Color.FromArgb(174, 174, 178); } }
  private Color Hover { get { return Dark ? Color.FromArgb(46, 46, 50) : Color.FromArgb(238, 238, 242); } }
  private Color Divider { get { return Dark ? Color.FromArgb(52, 52, 56) : Color.FromArgb(232, 232, 237); } }
  private Color GoodDot { get { return Dark ? Color.FromArgb(48, 209, 88) : Color.FromArgb(52, 199, 89); } }
  private Color GoodText { get { return Dark ? Color.FromArgb(48, 209, 88) : Color.FromArgb(31, 122, 56); } }
  private Color WarnDot { get { return Dark ? Color.FromArgb(255, 159, 10) : Color.FromArgb(255, 149, 0); } }
  private Color WarnText { get { return Dark ? Color.FromArgb(255, 159, 10) : Color.FromArgb(166, 82, 0); } }

  protected override void OnRenderToolStripBackground(ToolStripRenderEventArgs e) {
    Graphics g = e.Graphics;
    g.SmoothingMode = SmoothingMode.AntiAlias;
    float s = WbDraw.Scale(g);
    RectangleF r = new RectangleF(0, 0, e.ToolStrip.Width, e.ToolStrip.Height);
    using (GraphicsPath p = WbDraw.Round(r, 10f * s)) {
      using (SolidBrush b = new SolidBrush(Pane)) g.FillPath(b, p);
    }
  }
  protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e) {
    Graphics g = e.Graphics;
    g.SmoothingMode = SmoothingMode.AntiAlias;
    float s = WbDraw.Scale(g);
    RectangleF r = new RectangleF(0.5f, 0.5f, e.ToolStrip.Width - 1f, e.ToolStrip.Height - 1f);
    using (GraphicsPath p = WbDraw.Round(r, 10f * s)) {
      using (Pen pen = new Pen(Border, 1f)) g.DrawPath(pen, p);
    }
  }
  protected override void OnRenderMenuItemBackground(ToolStripItemRenderEventArgs e) {
    if (e.Item.Name == "wbHeader") return;
    if (e.Item.Selected && e.Item.Enabled) {
      Graphics g = e.Graphics;
      g.SmoothingMode = SmoothingMode.AntiAlias;
      float s = WbDraw.Scale(g);
      RectangleF r = new RectangleF(4f * s, 2f * s, e.Item.Width - 8f * s, e.Item.Height - 4f * s);
      using (GraphicsPath p = WbDraw.Round(r, 7f * s)) {
        using (SolidBrush b = new SolidBrush(Hover)) g.FillPath(b, p);
      }
    }
  }
  protected override void OnRenderSeparator(ToolStripSeparatorRenderEventArgs e) {
    Graphics g = e.Graphics;
    float s = WbDraw.Scale(g);
    Rectangle r = e.Item.Bounds;
    using (Pen pen = new Pen(Divider, 1f)) {
      if (e.Vertical) g.DrawLine(pen, r.X + r.Width / 2f, r.Y + 4f * s, r.X + r.Width / 2f, r.Bottom - 4f * s);
      else g.DrawLine(pen, r.X + 12f * s, r.Y + r.Height / 2f, r.Right - 12f * s, r.Y + r.Height / 2f);
    }
  }
  protected override void OnRenderImageMargin(ToolStripRenderEventArgs e) { }
  protected override void OnRenderArrow(ToolStripArrowRenderEventArgs e) {
    Graphics g = e.Graphics;
    g.SmoothingMode = SmoothingMode.AntiAlias;
    float s = WbDraw.Scale(g);
    Rectangle r = e.ArrowRectangle;
    using (Pen pen = new Pen(Muted, 1.4f * s)) {
      pen.StartCap = LineCap.Round; pen.EndCap = LineCap.Round; pen.LineJoin = LineJoin.Round;
      float cx = r.X + r.Width * 0.5f;
      float cy = r.Y + r.Height * 0.5f;
      g.DrawLines(pen, new PointF[] {
        new PointF(cx - 2.2f * s, cy - 4.2f * s),
        new PointF(cx + 2.0f * s, cy),
        new PointF(cx - 2.2f * s, cy + 4.2f * s),
      });
    }
  }
  protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e) {
    Graphics g = e.Graphics;
    ToolStripItem item = e.Item;
    WbMenuItemTag tag = item.Tag as WbMenuItemTag;
    float s = WbDraw.Scale(g);
    if (item.Name == "wbHeader") {
      string state = tag != null ? (tag.Icon ?? "") : "";
      Color dot = state == "ok" ? GoodDot : (state == "warn" ? WarnDot : Faint);
      float dotSize = 6f * s;
      using (SolidBrush b = new SolidBrush(dot)) {
        g.FillEllipse(b, 14f * s, 17f * s - dotSize / 2f, dotSize, dotSize);
      }
      float tx = 27f * s;
      TextRenderer.DrawText(g, "WorkBuddy 本地 API 桥", titleFont,
        new Rectangle((int)tx, (int)(8f * s), item.Width - (int)tx - (int)(12f * s), (int)(18f * s)), Text,
        TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
      if (tag != null && !string.IsNullOrEmpty(tag.Hint)) {
        TextRenderer.DrawText(g, tag.Hint, subFont,
          new Rectangle((int)tx, (int)(25f * s), item.Width - (int)tx - (int)(12f * s), (int)(16f * s)), Muted,
          TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
      }
      return;
    }
    string icon = tag != null ? (tag.Icon ?? "") : "";
    string hint = tag != null ? (tag.Hint ?? "") : "";
    float textX = icon.Length > 0 ? 35f * s : 14f * s;
    if (icon.Length > 0) {
      Color ic = item.Selected && item.Enabled ? Text : (item.Enabled ? IconMuted : Faint);
      DrawIcon(g, icon, 12f * s, (item.Height - 16f * s) / 2f, 16f * s, ic);
    }
    bool hasSub = (item is ToolStripDropDownItem) && ((ToolStripDropDownItem)item).HasDropDownItems;
    float rightEdge = item.Width - 12f * s - (hasSub ? 14f * s : 0f);
    float hintReserve = 0f;
    if (hint.Length > 0) {
      Size hs = TextRenderer.MeasureText(g, hint, hintFont, new Size(1000, item.Height), TextFormatFlags.NoPrefix);
      float hw = Math.Min(hs.Width, 130f * s);
      bool positive = hint.StartsWith("运行中") || hint.StartsWith("已开启");
      bool warn = hint.StartsWith("部分");
      float dotReserve = (positive || warn) ? 9f * s : 0f;
      hintReserve = hw + dotReserve + 4f * s;
      float hx = rightEdge - hw;
      if (positive || warn) {
        float d = 5f * s;
        using (SolidBrush b = new SolidBrush(warn ? WarnDot : GoodDot)) {
          g.FillEllipse(b, hx - 4f * s - d, item.Height / 2f - d / 2f, d, d);
        }
      }
      TextRenderer.DrawText(g, hint, hintFont,
        new Rectangle((int)hx, 0, (int)hw + 1, item.Height), positive ? GoodText : (warn ? WarnText : Muted),
        TextFormatFlags.Right | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix | TextFormatFlags.EndEllipsis);
    }
    float textWidth = rightEdge - textX - hintReserve - (hintReserve > 0f ? 6f * s : 0f);
    TextRenderer.DrawText(g, item.Text, item.Font,
      new Rectangle((int)textX, 0, Math.Max(12, (int)textWidth), item.Height),
      item.Enabled ? Text : Muted,
      TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
  }
  public static void DrawIcon(Graphics g, string name, float x, float y, float size, Color color) {
    GraphicsState st = g.Save();
    g.SmoothingMode = SmoothingMode.AntiAlias;
    g.TranslateTransform(x, y);
    float k = size / 16f;
    g.ScaleTransform(k, k);
    using (Pen pen = new Pen(color, 1.35f)) {
      pen.StartCap = LineCap.Round; pen.EndCap = LineCap.Round; pen.LineJoin = LineJoin.Round;
      switch (name) {
        case "console":
          WbDraw.RoundRect(g, pen, 2f, 3f, 12f, 9f, 2f);
          g.DrawLine(pen, 8f, 12f, 8f, 15f);
          g.DrawLine(pen, 5f, 15f, 11f, 15f);
          break;
        case "log":
          WbDraw.RoundRect(g, pen, 3.5f, 2f, 9f, 12f, 1.6f);
          g.DrawLine(pen, 6f, 6f, 10f, 6f);
          g.DrawLine(pen, 6f, 9f, 10f, 9f);
          g.DrawLine(pen, 6f, 12f, 8.5f, 12f);
          break;
        case "update":
          g.DrawLine(pen, 8f, 2.5f, 8f, 10f);
          g.DrawLines(pen, new PointF[] { new PointF(5f, 7.2f), new PointF(8f, 10f), new PointF(11f, 7.2f) });
          g.DrawLines(pen, new PointF[] { new PointF(3f, 11.2f), new PointF(3f, 13.5f), new PointF(13f, 13.5f), new PointF(13f, 11.2f) });
          break;
        case "server":
          WbDraw.RoundRect(g, pen, 2.5f, 2.5f, 11f, 4.6f, 1.5f);
          WbDraw.RoundRect(g, pen, 2.5f, 8.9f, 11f, 4.6f, 1.5f);
          using (SolidBrush b = new SolidBrush(color)) {
            g.FillEllipse(b, 4.7f, 4f, 1.5f, 1.5f);
            g.FillEllipse(b, 4.7f, 10.4f, 1.5f, 1.5f);
          }
          break;
        case "power":
          g.DrawArc(pen, 3f, 3f, 10f, 10f, -55f, 290f);
          g.DrawLine(pen, 8f, 2.2f, 8f, 8.2f);
          break;
        case "refresh":
        case "restart":
          {
            // 与控制台图标同源的 lucide RotateCw（单圆弧 + 右上角箭头），缩放到 16 网格的 10 单位圆，
            // 与电源/更新等图标的绘制尺寸和 1.35 线宽保持一致。
            g.DrawArc(pen, 3f, 3f, 10f, 10f, 0f, 270f);
            g.DrawArc(pen, 2.561f, 3f, 10.833f, 10.833f, -90f, 45f);
            g.DrawLine(pen, 11.811f, 4.589f, 13f, 5.778f);
            g.DrawLines(pen, new PointF[] { new PointF(13f, 3f), new PointF(13f, 5.778f), new PointF(10.222f, 5.778f) });
          }
          break;
        case "play":
          g.DrawPolygon(pen, new PointF[] { new PointF(5.5f, 3.5f), new PointF(12.3f, 8f), new PointF(5.5f, 12.5f) });
          break;
        case "stop":
          WbDraw.RoundRect(g, pen, 4.5f, 4.5f, 7f, 7f, 1.4f);
          break;
        case "exit":
          g.DrawLines(pen, new PointF[] { new PointF(6.5f, 2.5f), new PointF(3.5f, 2.5f), new PointF(3.5f, 13.5f), new PointF(6.5f, 13.5f) });
          g.DrawLine(pen, 7.5f, 8f, 13.5f, 8f);
          g.DrawLines(pen, new PointF[] { new PointF(10.8f, 5.3f), new PointF(13.5f, 8f), new PointF(10.8f, 10.7f) });
          break;
        case "check":
          g.DrawLines(pen, new PointF[] { new PointF(3.4f, 8.4f), new PointF(6.7f, 11.6f), new PointF(12.6f, 4.8f) });
          break;
        case "warn":
          {
            g.DrawEllipse(pen, 2.5f, 2.5f, 11f, 11f);
            g.DrawLine(pen, 8f, 4.8f, 8f, 8.8f);
            using (SolidBrush b = new SolidBrush(color)) { g.FillEllipse(b, 7.2f, 11f, 1.6f, 1.6f); }
          }
          break;
        case "info":
          {
            g.DrawEllipse(pen, 2.5f, 2.5f, 11f, 11f);
            g.DrawLine(pen, 8f, 7.4f, 8f, 11.2f);
            using (SolidBrush b = new SolidBrush(color)) { g.FillEllipse(b, 7.2f, 4.4f, 1.6f, 1.6f); }
          }
          break;
        case "error":
          g.DrawEllipse(pen, 2.5f, 2.5f, 11f, 11f);
          g.DrawLine(pen, 5.8f, 5.8f, 10.2f, 10.2f);
          g.DrawLine(pen, 10.2f, 5.8f, 5.8f, 10.2f);
          break;
      }
    }
    g.Restore(st);
  }
}

public class WbPalette : ProfessionalColorTable {
  public override Color MenuBorder { get { return Color.Transparent; } }
  public override Color MenuItemBorder { get { return Color.Transparent; } }
  public override Color ToolStripDropDownBackground { get { return Color.FromArgb(255, 255, 255); } }
  public override Color MenuItemSelected { get { return Color.FromArgb(238, 238, 242); } }
  public override Color SeparatorLight { get { return Color.FromArgb(232, 232, 237); } }
  public override Color SeparatorDark { get { return Color.FromArgb(232, 232, 237); } }
}

// 右下角轻提示：进入 180ms ease-out 上移淡入，退出 140ms 更快（emil-design-eng 不对称时长）；
// 跟随系统深浅色与 DPI，不抢焦点。
public class WbToastForm : Form {
  private string mTitle, mText;
  private Color mBg, mFg, mMuted, mBorder, mAccent;
  private Timer mTimer;
  private float mScale = 1f;
  private int mOriginY;
  private DateTime mStarted;
  private const int EnterMs = 180;
  private const int DefaultHoldMs = 2800;
  private const int ExitMs = 140;
  private bool mClosing;
  private int mHoldMs = DefaultHoldMs;
  public WbToastForm(string title, string text, string tone, bool dark) : this(title, text, tone, dark, DefaultHoldMs) { }
  public WbToastForm(string title, string text, string tone, bool dark, int holdMs) {
    mTitle = title ?? ""; mText = text ?? "";
    if (holdMs > 0) { mHoldMs = holdMs; }
    mScale = WbDraw.ScreenScale();
    mBg = dark ? Color.FromArgb(34, 34, 37) : Color.FromArgb(255, 255, 255);
    mFg = dark ? Color.FromArgb(245, 245, 247) : Color.FromArgb(29, 29, 31);
    mMuted = dark ? Color.FromArgb(142, 142, 147) : Color.FromArgb(110, 110, 115);
    mBorder = dark ? Color.FromArgb(60, 60, 65) : Color.FromArgb(223, 223, 228);
    if (tone == "good") mAccent = dark ? Color.FromArgb(48, 209, 88) : Color.FromArgb(31, 122, 56);
    else if (tone == "warn") mAccent = dark ? Color.FromArgb(255, 159, 10) : Color.FromArgb(166, 82, 0);
    else mAccent = dark ? Color.FromArgb(10, 132, 255) : Color.FromArgb(0, 122, 255);
    FormBorderStyle = FormBorderStyle.None;
    ShowInTaskbar = false;
    TopMost = true;
    StartPosition = FormStartPosition.Manual;
    Width = (int)(320f * mScale);
    Height = (int)(74f * mScale);
    BackColor = mBg;
    DoubleBuffered = true;
    Screen scr = Screen.FromPoint(Cursor.Position);
    Rectangle wa = scr.WorkingArea;
    int x = wa.Right - Width - (int)(16f * mScale);
    mOriginY = wa.Bottom - Height - (int)(14f * mScale);
    Location = new Point(x, mOriginY + (int)(10f * mScale));
    using (GraphicsPath p = WbDraw.Round(new RectangleF(0, 0, Width, Height), 11f * mScale)) {
      Region = new Region(p);
    }
    Opacity = 0;
    mStarted = DateTime.Now;
    mTimer = new Timer();
    mTimer.Interval = 15;
    mTimer.Tick += delegate(object s, EventArgs e) { Tick(); };
    mTimer.Start();
  }
  public void Dismiss() { if (!mClosing) { mClosing = true; Close(); } }
  private void Tick() {
    double ms = (DateTime.Now - mStarted).TotalMilliseconds;
    if (ms < EnterMs) {
      double t = ms / EnterMs;
      double e = 1.0 - Math.Pow(1.0 - t, 3.0); // ease-out cubic
      Opacity = e;
      Location = new Point(Location.X, mOriginY + (int)((1.0 - e) * 10.0 * mScale));
      return;
    }
    if (ms < EnterMs + mHoldMs) {
      Opacity = 1;
      Location = new Point(Location.X, mOriginY);
      return;
    }
    double o = ms - EnterMs - mHoldMs;
    if (o < ExitMs) {
      double t = o / ExitMs;
      double e = t * t; // exit 更快、加速离开
      Opacity = Math.Max(0, 1.0 - e);
      Location = new Point(Location.X, mOriginY + (int)(e * 6.0 * mScale));
      return;
    }
    mTimer.Stop();
    mClosing = true;
    Close();
  }
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams {
    get { CreateParams cp = base.CreateParams; cp.ExStyle |= 0x08000000; cp.ClassStyle |= 0x00020000; return cp; }
  }
  protected override void OnPaint(PaintEventArgs e) {
    Graphics g = e.Graphics;
    g.SmoothingMode = SmoothingMode.AntiAlias;
    float s = mScale;
    using (GraphicsPath p = WbDraw.Round(new RectangleF(0.5f, 0.5f, Width - 1f, Height - 1f), 11f * s)) {
      using (SolidBrush b = new SolidBrush(mBg)) g.FillPath(b, p);
      using (Pen pen = new Pen(mBorder, 1f)) g.DrawPath(pen, p);
    }
    float dot = 7f * s;
    using (SolidBrush b = new SolidBrush(mAccent)) {
      g.FillEllipse(b, 16f * s, 18f * s - dot / 2f, dot, dot);
    }
    float tx = 30f * s;
    using (Font ft = new Font("Microsoft YaHei UI", 9f, FontStyle.Bold)) {
      TextRenderer.DrawText(g, mTitle, ft,
        new Rectangle((int)tx, (int)(9f * s), Width - (int)tx - (int)(14f * s), (int)(20f * s)), mFg,
        TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
    }
    using (Font fb = new Font("Microsoft YaHei UI", 8.25f)) {
      TextRenderer.DrawText(g, mText, fb,
        new Rectangle((int)tx, (int)(31f * s), Width - (int)tx - (int)(14f * s), (int)(32f * s)), mMuted,
        TextFormatFlags.Left | TextFormatFlags.Top | TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix);
    }
  }
}

// 自绘圆角按钮：主按钮实心强调色（按下缩放 0.97 反馈），次按钮描边中性表面。
public class WbButton : Button {
  public bool Primary;
  public bool Dark;
  public Color ParentBg;
  private bool mHover;
  private bool mDown;
  public WbButton() {
    SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
    FlatStyle = FlatStyle.Flat;
    FlatAppearance.BorderSize = 0;
    Cursor = Cursors.Hand;
    TabStop = false;
  }
  protected override void OnMouseEnter(EventArgs e) { mHover = true; Invalidate(); base.OnMouseEnter(e); }
  protected override void OnMouseLeave(EventArgs e) { mHover = false; mDown = false; Invalidate(); base.OnMouseLeave(e); }
  protected override void OnMouseDown(MouseEventArgs e) { mDown = true; Invalidate(); base.OnMouseDown(e); }
  protected override void OnMouseUp(MouseEventArgs e) { mDown = false; Invalidate(); base.OnMouseUp(e); }
  protected override void OnPaint(PaintEventArgs e) {
    Graphics g = e.Graphics;
    g.SmoothingMode = SmoothingMode.AntiAlias;
    float s = WbDraw.Scale(g);
    g.Clear(ParentBg);
    Color accent = Dark ? Color.FromArgb(10, 132, 255) : Color.FromArgb(0, 122, 255);
    Color accentHover = Dark ? Color.FromArgb(45, 149, 255) : Color.FromArgb(0, 102, 214);
    Color accentDown = Dark ? Color.FromArgb(0, 112, 224) : Color.FromArgb(0, 85, 179);
    Color neutral = Dark ? Color.FromArgb(46, 46, 50) : Color.FromArgb(242, 242, 247);
    Color neutralHover = Dark ? Color.FromArgb(56, 56, 61) : Color.FromArgb(232, 232, 237);
    Color neutralDown = Dark ? Color.FromArgb(64, 64, 70) : Color.FromArgb(224, 224, 230);
    Color border = Dark ? Color.FromArgb(66, 66, 72) : Color.FromArgb(214, 214, 220);
    Color fg = Primary ? Color.White : (Dark ? Color.FromArgb(245, 245, 247) : Color.FromArgb(29, 29, 31));
    RectangleF r = new RectangleF(0.5f, 0.5f, Width - 1f, Height - 1f);
    using (GraphicsPath p = WbDraw.Round(r, 7f * s)) {
      Color fill = Primary ? (mDown ? accentDown : (mHover ? accentHover : accent)) : (mDown ? neutralDown : (mHover ? neutralHover : neutral));
      using (SolidBrush b = new SolidBrush(fill)) g.FillPath(b, p);
      if (!Primary) { using (Pen pen = new Pen(border, 1f)) g.DrawPath(pen, p); }
    }
    Rectangle tr = ClientRectangle;
    if (mDown) tr.Offset(0, (int)Math.Max(1f, s));
    using (Font f = new Font("Microsoft YaHei UI", 9f, Primary ? FontStyle.Bold : FontStyle.Regular)) {
      TextRenderer.DrawText(g, Text, f, tr, fg,
        TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix | TextFormatFlags.EndEllipsis);
    }
  }
}

// 与控制台同风格的自绘弹窗（检测更新 / 更新结果 / 错误提示），DPI 自适应。
// 结构：状态图标徽章 + 标题 + 说明 + 可选信息块（键值行）+ 可选脚注 + 右下按钮。
// 进入 200ms ease-out（上移 10 DIP + 淡入），按钮按下即时反馈；Esc = 取消项，Enter = 主按钮。
public class WbDialog : Form {
  private string mTitle, mMessage, mFooter, mIconName;
  private string[] mRowLabels, mRowValues;
  private Color mBg, mFg, mBodyColor, mMuted, mBorder, mInsetBg, mInsetBorder, mAccent, mBadgeBg;
  private float mScale = 1f;
  private Rectangle mTitleRect, mMsgRect, mInsetRect, mFooterRect, mBadgeRect, mIconRect;
  private Rectangle[] mRowLabelRects, mRowValueRects;
  private Font mTitleFont, mBodyFont, mLabelFont, mValueFont, mFooterFont;
  private Timer mTimer;
  private int mTargetY;
  private DateTime mStarted;
  private const int EnterMs = 200;
  public int Choice = 0;

  public WbDialog(string title, string message, string[] rows, string footer, string[] buttons, bool dark, string tone, string icon) {
    mTitle = title ?? "";
    mMessage = message ?? "";
    mFooter = footer ?? "";
    string tn = string.IsNullOrEmpty(tone) ? "info" : tone.ToLowerInvariant();
    mScale = WbDraw.ScreenScale();
    float s = mScale;
    mBg = dark ? Color.FromArgb(34, 34, 37) : Color.FromArgb(255, 255, 255);
    mFg = dark ? Color.FromArgb(245, 245, 247) : Color.FromArgb(29, 29, 31);
    mBodyColor = dark ? Color.FromArgb(174, 174, 178) : Color.FromArgb(66, 66, 69);
    mMuted = dark ? Color.FromArgb(142, 142, 147) : Color.FromArgb(110, 110, 115);
    mBorder = dark ? Color.FromArgb(60, 60, 65) : Color.FromArgb(223, 223, 228);
    mInsetBg = dark ? Color.FromArgb(42, 42, 46) : Color.FromArgb(245, 245, 247);
    mInsetBorder = dark ? Color.FromArgb(52, 52, 56) : Color.FromArgb(232, 232, 237);
    if (tn == "good") {
      mAccent = dark ? Color.FromArgb(48, 209, 88) : Color.FromArgb(31, 122, 56);
      mBadgeBg = dark ? Color.FromArgb(36, 62, 45) : Color.FromArgb(232, 246, 236);
      if (string.IsNullOrEmpty(icon)) icon = "check";
    } else if (tn == "warn") {
      mAccent = dark ? Color.FromArgb(255, 159, 10) : Color.FromArgb(166, 82, 0);
      mBadgeBg = dark ? Color.FromArgb(65, 52, 33) : Color.FromArgb(255, 243, 229);
      if (string.IsNullOrEmpty(icon)) icon = "warn";
    } else if (tn == "fail") {
      mAccent = dark ? Color.FromArgb(255, 69, 58) : Color.FromArgb(201, 32, 27);
      mBadgeBg = dark ? Color.FromArgb(62, 38, 38) : Color.FromArgb(255, 236, 234);
      if (string.IsNullOrEmpty(icon)) icon = "error";
    } else {
      mAccent = dark ? Color.FromArgb(10, 132, 255) : Color.FromArgb(0, 122, 255);
      mBadgeBg = dark ? Color.FromArgb(30, 50, 72) : Color.FromArgb(231, 242, 255);
      if (string.IsNullOrEmpty(icon)) icon = "info";
    }
    mIconName = string.IsNullOrEmpty(icon) ? "info" : icon;
    mTitleFont = new Font("Microsoft YaHei UI", 11f, FontStyle.Bold);
    mBodyFont = new Font("Microsoft YaHei UI", 9f, FontStyle.Regular);
    mLabelFont = new Font("Microsoft YaHei UI", 8f, FontStyle.Regular);
    mValueFont = new Font("Microsoft YaHei UI", 9f, FontStyle.Regular);
    mFooterFont = new Font("Microsoft YaHei UI", 8f, FontStyle.Regular);

    FormBorderStyle = FormBorderStyle.None;
    ShowInTaskbar = false;
    TopMost = true;
    StartPosition = FormStartPosition.Manual;
    AutoScaleMode = AutoScaleMode.None;
    BackColor = mBg;
    DoubleBuffered = true;

    if (buttons == null || buttons.Length == 0) buttons = new string[] { "知道了" };
    Choice = Math.Max(0, buttons.Length - 1);

    int padX = (int)(22f * s);
    int badge = (int)(28f * s);
    int w = (int)(420f * s);
    Width = w;
    int colX = padX + badge + (int)(12f * s);
    int colW = w - colX - padX;
    int headTop = (int)(20f * s);
    mBadgeRect = new Rectangle(padX, headTop, badge, badge);
    int iconSize = (int)(16f * s);
    mIconRect = new Rectangle(padX + (badge - iconSize) / 2, headTop + (badge - iconSize) / 2, iconSize, iconSize);
    mTitleRect = new Rectangle(colX, headTop + (int)(2f * s), colW, (int)(24f * s));

    int msgTop = headTop + badge + (int)(10f * s);
    int contentY;
    if (mMessage.Length > 0) {
      Size msz = TextRenderer.MeasureText(mMessage, mBodyFont, new Size(colW, (int)(220f * s)), TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix);
      int mh = Math.Max((int)(20f * s), Math.Min(msz.Height + (int)(2f * s), (int)(220f * s)));
      mMsgRect = new Rectangle(colX, msgTop, colW, mh);
      contentY = msgTop + mh;
    } else {
      contentY = headTop + badge;
    }

    int rowCount = rows != null ? rows.Length : 0;
    if (rowCount > 0) {
      int insetTop = contentY + (int)(14f * s);
      int insetPadX = (int)(12f * s);
      int insetPadY = (int)(10f * s);
      int insetW = w - padX * 2;
      int labelW = 0;
      mRowLabels = new string[rowCount];
      mRowValues = new string[rowCount];
      for (int i = 0; i < rowCount; i++) {
        string raw = rows[i] ?? "";
        int sep = raw.IndexOf('|');
        string lv = sep >= 0 ? raw.Substring(0, sep).Trim() : "";
        string vv = sep >= 0 ? raw.Substring(sep + 1).Trim() : raw.Trim();
        mRowLabels[i] = lv;
        mRowValues[i] = vv;
        if (lv.Length > 0) {
          Size ls = TextRenderer.MeasureText(lv, mLabelFont, new Size((int)(200f * s), (int)(60f * s)), TextFormatFlags.NoPrefix);
          if (ls.Width > labelW) labelW = ls.Width;
        }
      }
      int maxLabelW = (int)(72f * s);
      if (labelW > maxLabelW) labelW = maxLabelW;
      int labelColW = labelW > 0 ? labelW + (int)(10f * s) : 0;
      int valueX = padX + insetPadX + labelColW;
      int valueW = insetW - insetPadX * 2 - labelColW;
      int rowGap = (int)(8f * s);
      int ry = insetTop + insetPadY;
      mRowLabelRects = new Rectangle[rowCount];
      mRowValueRects = new Rectangle[rowCount];
      for (int i = 0; i < rowCount; i++) {
        Size vs = TextRenderer.MeasureText(mRowValues[i], mValueFont, new Size(valueW, (int)(600f * s)), TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix);
        Size ls = mRowLabels[i].Length > 0
          ? TextRenderer.MeasureText(mRowLabels[i], mLabelFont, new Size(labelW > 0 ? labelW : 1, (int)(200f * s)), TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix)
          : new Size(0, 0);
        int vh = Math.Max((int)(19f * s), vs.Height + (int)(1f * s));
        int lh = Math.Max((int)(17f * s), ls.Height + (int)(1f * s));
        int rowH = Math.Max(vh, lh);
        mRowLabelRects[i] = new Rectangle(padX + insetPadX, ry + (int)(2f * s), labelW, rowH);
        mRowValueRects[i] = new Rectangle(valueX, ry, valueW, rowH);
        ry += rowH + (i < rowCount - 1 ? rowGap : 0);
      }
      int insetH = ry + insetPadY - insetTop;
      mInsetRect = new Rectangle(padX, insetTop, insetW, insetH);
      contentY = insetTop + insetH;
    }

    if (mFooter.Length > 0) {
      int footTop = contentY + (int)(12f * s);
      int footW = w - padX * 2;
      Size fsz = TextRenderer.MeasureText(mFooter, mFooterFont, new Size(footW, (int)(120f * s)), TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix);
      int fh = Math.Max((int)(17f * s), Math.Min(fsz.Height + (int)(2f * s), (int)(120f * s)));
      mFooterRect = new Rectangle(padX, footTop, footW, fh);
      contentY = footTop + fh;
    }

    int bh = (int)(32f * s);
    int btnGap = (int)(8f * s);
    int buttonsTop = contentY + (int)(18f * s);
    int bottomPad = (int)(20f * s);
    int dialogH = buttonsTop + bh + bottomPad;
    Height = dialogH;

    int n = buttons.Length;
    int[] widths = new int[n];
    for (int i = 0; i < n; i++) {
      int tw = 0;
      using (Font measureFont = new Font("Microsoft YaHei UI", 9f, i == 0 ? FontStyle.Bold : FontStyle.Regular)) {
        Size ts = TextRenderer.MeasureText(buttons[i] ?? "", measureFont, new Size((int)(200f * s), bh), TextFormatFlags.NoPrefix);
        tw = ts.Width;
      }
      widths[i] = Math.Max((int)(82f * s), tw + (int)(30f * s));
    }
    int totalW = btnGap * (n - 1);
    for (int i = 0; i < n; i++) totalW += widths[i];
    int bx = w - padX - totalW;
    for (int i = 0; i < n; i++) {
      int idx = i;
      WbButton btn = new WbButton();
      btn.Text = buttons[i] ?? "";
      btn.Primary = i == 0;
      btn.Dark = dark;
      btn.ParentBg = mBg;
      btn.Size = new Size(widths[i], bh);
      btn.Location = new Point(bx, buttonsTop);
      btn.Click += delegate(object sender, EventArgs e) { Choice = idx; Close(); };
      Controls.Add(btn);
      if (i == 0) AcceptButton = btn;
      bx += widths[i] + btnGap;
    }

    using (GraphicsPath p = WbDraw.Round(new RectangleF(0, 0, w, dialogH), 14f * s)) { Region = new Region(p); }
    KeyPreview = true;
    KeyDown += delegate(object sender, KeyEventArgs e) {
      if (e.KeyCode == Keys.Escape) { Choice = Math.Max(0, buttons.Length - 1); Close(); }
    };
    Shown += delegate(object sender, EventArgs e) { StartAnimation(); };
  }

  private void StartAnimation() {
    Rectangle wa = Screen.FromControl(this).WorkingArea;
    mTargetY = wa.Top + (wa.Height - Height) / 2;
    int targetX = wa.Left + (wa.Width - Width) / 2;
    Opacity = 0;
    Location = new Point(targetX, mTargetY + (int)(10f * mScale));
    mStarted = DateTime.Now;
    if (mTimer == null) {
      mTimer = new Timer();
      mTimer.Interval = 15;
      mTimer.Tick += delegate(object s, EventArgs e) { Tick(); };
    }
    mTimer.Start();
    Activate();
  }
  private void Tick() {
    double ms = (DateTime.Now - mStarted).TotalMilliseconds;
    if (ms >= EnterMs) {
      mTimer.Stop();
      Opacity = 1;
      Location = new Point(Location.X, mTargetY);
      return;
    }
    double t = ms / EnterMs;
    double e = 1.0 - Math.Pow(1.0 - t, 3.0);
    Opacity = e;
    Location = new Point(Location.X, mTargetY + (int)((1.0 - e) * 10.0 * mScale));
  }
  protected override CreateParams CreateParams {
    get { CreateParams cp = base.CreateParams; cp.ClassStyle |= 0x00020000; return cp; }
  }
  protected override void OnPaint(PaintEventArgs e) {
    Graphics g = e.Graphics;
    g.SmoothingMode = SmoothingMode.AntiAlias;
    float s = mScale;
    using (GraphicsPath p = WbDraw.Round(new RectangleF(0.5f, 0.5f, Width - 1f, Height - 1f), 14f * s)) {
      using (SolidBrush b = new SolidBrush(mBg)) g.FillPath(b, p);
      using (Pen pen = new Pen(mBorder, 1f)) g.DrawPath(pen, p);
    }
    using (GraphicsPath bp = WbDraw.Round(new RectangleF(mBadgeRect.X, mBadgeRect.Y, mBadgeRect.Width, mBadgeRect.Height), 8f * s)) {
      using (SolidBrush b = new SolidBrush(mBadgeBg)) g.FillPath(b, bp);
    }
    WbRoundedRenderer.DrawIcon(g, mIconName, mIconRect.X, mIconRect.Y, mIconRect.Width, mAccent);

    TextRenderer.DrawText(g, mTitle, mTitleFont, mTitleRect, mFg,
      TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
    if (mMessage.Length > 0) {
      TextRenderer.DrawText(g, mMessage, mBodyFont, mMsgRect, mBodyColor,
        TextFormatFlags.Left | TextFormatFlags.Top | TextFormatFlags.WordBreak | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
    }
    if (mInsetRect.Width > 0) {
      using (GraphicsPath ip = WbDraw.Round(new RectangleF(mInsetRect.X, mInsetRect.Y, mInsetRect.Width, mInsetRect.Height), 10f * s)) {
        using (SolidBrush b = new SolidBrush(mInsetBg)) g.FillPath(b, ip);
        using (Pen pen = new Pen(mInsetBorder, 1f)) g.DrawPath(pen, ip);
      }
      for (int i = 0; i < mRowValues.Length; i++) {
        if (mRowLabels[i].Length > 0) {
          TextRenderer.DrawText(g, mRowLabels[i], mLabelFont, mRowLabelRects[i], mMuted,
            TextFormatFlags.Left | TextFormatFlags.Top | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
        }
        TextRenderer.DrawText(g, mRowValues[i], mValueFont, mRowValueRects[i], mFg,
          TextFormatFlags.Left | TextFormatFlags.Top | TextFormatFlags.WordBreak | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
      }
    }
    if (mFooterRect.Width > 0) {
      TextRenderer.DrawText(g, mFooter, mFooterFont, mFooterRect, mMuted,
        TextFormatFlags.Left | TextFormatFlags.Top | TextFormatFlags.WordBreak | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
    }
  }
  protected override void Dispose(bool disposing) {
    if (disposing) {
      if (mTimer != null) { try { mTimer.Stop(); } catch { } mTimer.Dispose(); }
      if (mTitleFont != null) mTitleFont.Dispose();
      if (mBodyFont != null) mBodyFont.Dispose();
      if (mLabelFont != null) mLabelFont.Dispose();
      if (mValueFont != null) mValueFont.Dispose();
      if (mFooterFont != null) mFooterFont.Dispose();
    }
    base.Dispose(disposing);
  }
  public static int Ask(string title, string message, string[] rows, string footer, string[] buttons, bool dark, string tone, string icon) {
    using (WbDialog d = new WbDialog(title, message, rows, footer, buttons, dark, tone, icon)) {
      d.ShowDialog();
      return d.Choice;
    }
  }
  public static int Ask(string title, string message, string[] buttons, bool dark) {
    return Ask(title, message, null, "", buttons, dark, "info", "");
  }
}
'@ -ReferencedAssemblies System.Windows.Forms, System.Drawing

# PowerShell 宿主默认不是 DPI 感知进程，150% 缩放下整张菜单会被系统位图拉伸（发虚）。
# 在创建任何窗口前声明系统 DPI 感知，自绘渲染器和 DIP 尺寸就能按真实 144 DPI 原生渲染。
try {
  $dpiOk = [WbTrayWin32]::SetProcessDPIAware()
  Write-TrayTrace ('dpi aware=' + $dpiOk + ' scale=' + [WbDraw]::ScreenScale())
} catch { Write-TrayTrace ('dpi aware failed: ' + $_.Exception.Message) }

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

# ---- 与控制台一致的浅色 / 深色主题 + 自绘轻提示 ----
function Test-SystemDarkTheme {
  try {
    $v = (Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize' -Name 'AppsUseLightTheme' -ErrorAction SilentlyContinue).AppsUseLightTheme
    if ($null -ne $v) { return ([int]$v -eq 0) }
  } catch { }
  return $false
}
function Hide-Toast {
  if ($script:toast) {
    try { $script:toast.Dismiss() } catch { }
    try { $script:toast.Dispose() } catch { }
    $script:toast = $null
  }
}
function Show-Toast([string]$Title, [string]$Text, [string]$Tone = 'info', [int]$HoldMs = 2800) {
  try {
    Hide-Toast
    $dark = Test-SystemDarkTheme
    $t = New-Object WbToastForm($Title, $Text, $Tone, $dark, $HoldMs)
    $script:toast = $t
    $t.Show()
  } catch {
    Write-TrayTrace ('toast failed: ' + $_.Exception.Message)
  }
}
# 所有弹窗都走自绘 WbDialog（不用系统 MessageBox / 原生气泡），支持状态色、信息行与脚注。
function Show-Dialog {
  param(
    [string]$Title,
    [string]$Body = '',
    [string[]]$Buttons = @('知道了'),
    [string]$Tone = 'info',
    [string]$Icon = '',
    [string[]]$Rows = $null,
    [string]$Footer = ''
  )
  try {
    return [WbDialog]::Ask($Title, $Body, $Rows, $Footer, $Buttons, (Test-SystemDarkTheme), $Tone, $Icon)
  } catch {
    Write-TrayTrace ('dialog failed: ' + $_.Exception.Message)
    return 0
  }
}
function Format-WbTime([string]$value) {
  if (-not $value) { return '' }
  try { return ([datetimeoffset]::Parse($value)).LocalDateTime.ToString('yyyy-MM-dd HH:mm') } catch { return $value }
}

function Start-Server {
  if (-not (Test-Server)) {
    [void](Invoke-NodeClean -NodeArgs @($Launcher))
  }
}

# 异步跑 node helper（检测更新 / 后台更新 / 服务启停），结果回到 UI 线程的 pollTimer 处理，
# 菜单点击后托盘不会卡死。
$script:pendingJobs = New-Object System.Collections.ArrayList
$script:pollTimer = New-Object System.Windows.Forms.Timer
$script:pollTimer.Interval = 150
$script:pollTimer.add_Tick({
  foreach ($job in @($script:pendingJobs)) {
    $p = $job.proc
    $exited = $false
    try { $exited = $p.HasExited } catch { $exited = $true }
    $timedOut = ((Get-Date) - $job.started).TotalMilliseconds -gt $job.timeout
    if (-not $exited -and -not $timedOut) { continue }
    if ($timedOut -and -not $exited) { try { $p.Kill() } catch { } }
    $out = ''; $err = ''
    try { $out = $p.StandardOutput.ReadToEnd().Trim() } catch { }
    try { $err = $p.StandardError.ReadToEnd().Trim() } catch { }
    [void]$script:pendingJobs.Remove($job)
    try { $p.Dispose() } catch { }
    Write-TrayTrace ('async done: ' + $out.Substring(0, [Math]::Min(400, $out.Length)))
    try { & $job.onDone $out $err } catch { Write-TrayTrace ('async callback failed: ' + $_.Exception.Message) }
  }
  if ($script:pendingJobs.Count -eq 0) { $script:pollTimer.Stop() }
})
function Start-NodeAsync {
  param([string[]]$NodeArgs, [scriptblock]$OnDone, [int]$TimeoutMs = 60000)
  try {
    if (-not $NodeExe -or -not (Test-Path -LiteralPath $NodeExe)) {
      & $OnDone '' '未找到 node.exe'
      return
    }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $NodeExe
    $psi.Arguments = (($NodeArgs | ForEach-Object { if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ } }) -join ' ')
    $psi.WorkingDirectory = $Root
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    try { [void]$psi.EnvironmentVariables.Remove('NODE_OPTIONS') } catch { }
    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    [void]$proc.Start()
    [void]$script:pendingJobs.Add(@{ proc = $proc; onDone = $OnDone; started = (Get-Date); timeout = $TimeoutMs })
    if (-not $script:pollTimer.Enabled) { $script:pollTimer.Start() }
  } catch {
    Write-TrayTrace ('async start failed: ' + $_.Exception.Message)
    & $OnDone '' $_.Exception.Message
  }
}
function Wait-ServerReady([int]$TimeoutMs = 10000) {
  $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
  while ((Get-Date) -lt $deadline) {
    if (Test-PortFast $DashboardPort) { return $true }
    try { [System.Windows.Forms.Application]::DoEvents() } catch { }
    Start-Sleep -Milliseconds 150
  }
  return (Test-PortFast $DashboardPort)
}

function Show-Console {
  $h = Get-AppWindow -Force
  if ($h -ne [IntPtr]::Zero) {
    [void][WbTrayWin32]::ShowWindow($h, [WbTrayWin32]::SW_SHOW)
    [void][WbTrayWin32]::ShowWindow($h, [WbTrayWin32]::SW_RESTORE)
    [void][WbTrayWin32]::SetForegroundWindow($h)
    return
  }
  $wasUp = Test-Server
  if (-not $wasUp) {
    Show-Toast '正在启动控制台' '正在拉起本地服务，请稍候…'
    Start-Server
    if (-not (Wait-ServerReady 10000)) {
      [void](Show-Dialog '控制台启动失败' '控制台服务没有在预期时间内就绪，请检查日志后重试。' @('知道了') -Tone 'fail' -Icon 'error' -Rows @("日志文件|$Root\dashboard\server.err.log"))
      return
    }
  }
  [void](Invoke-NodeClean -NodeArgs @($Actions, 'open'))
}
function Show-Log {
  # 直接用系统 PowerShell 开原生窗口跟踪日志（-NoExit 保证日志文件暂缺时也不闪退）；
  # 立刻给轻提示，点下去不是「没反应」。
  Write-TrayTrace 'log via Start-Process'
  $logPath = Join-Path $Root 'dashboard\server.log'
  $logEsc = $logPath.Replace("'", "''")
  $cmd = "`$Host.UI.RawUI.WindowTitle='WorkBuddy Bridge - Live Log'; " +
    "Write-Host 'WorkBuddy 本地桥实时日志' -ForegroundColor Cyan; Write-Host '$logPath' -ForegroundColor DarkGray; " +
    "if (Test-Path -LiteralPath '$logEsc') { Get-Content -LiteralPath '$logEsc' -Wait -Encoding UTF8 -Tail 40 } " +
    "else { Write-Host '日志文件尚未生成，等待写入…' -ForegroundColor Yellow; while (-not (Test-Path -LiteralPath '$logEsc')) { Start-Sleep -Milliseconds 500 }; Get-Content -LiteralPath '$logEsc' -Wait -Encoding UTF8 -Tail 40 }"
  try {
    [void](Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-NoExit', '-ExecutionPolicy', 'Bypass', '-Command', $cmd) -WorkingDirectory $Root -WindowStyle Normal)
    Show-Toast '实时日志已打开' '在独立 PowerShell 窗口查看 · Ctrl+C 可停止跟踪'
  } catch {
    Write-TrayTrace ('log open failed: ' + $_.Exception.Message)
    Show-Toast '无法打开日志窗口' $_.Exception.Message 'warn'
  }
}

# ---------------- detect upstream updates (on demand, from tray) ----------------
function Open-CommitUrl([string]$url) {
  if (-not $url) { return }
  [void](Invoke-NodeClean -NodeArgs @($Actions, 'open-url', $url))
}

function Handle-UpdateCheckResult {
  param([string]$out, [string]$err)
  Hide-Toast
  $info = $null
  if ($out) { try { $info = $out | ConvertFrom-Json } catch { $info = $null } }
  if (-not $info) {
    $detail = if ($out) { $out } elseif ($err) { $err } else { '控制台服务未就绪或返回数据无法解析。' }
    $ans = Show-Dialog '检测更新失败' $detail @('重试', '知道了') -Tone 'fail' -Icon 'error' -Footer '请先点「重启服务」后重试。'
    if ($ans -eq 0) { Check-Updates }
    return
  }
  $disc = [string]$info.disclaimer
  if (-not $info.ok) {
    $msg = if ($info.error) { [string]$info.error } else { '未知错误' }
    $ans = Show-Dialog '检测更新失败' $msg @('重试', '知道了') -Tone 'fail' -Icon 'error' -Footer $disc
    if ($ans -eq 0) { Check-Updates }
    return
  }
  if ($info.hasUpdate -and ($info.commit -or ($info.commits -and $info.commits.Count -gt 0))) {
    $list = @()
    if ($info.commits) { $list = @($info.commits | Where-Object { $_ -and $_.sha }) }
    if ($list.Count -eq 0 -and $info.commit) { $list = @($info.commit) }
    $total = $list.Count
    $truncated = [bool]$info.commitsTruncated
    $lead = if ($truncated) { "至少 $total" } else { "$total" }
    $title = if ($truncated) { "发现至少 $total 个新提交" } elseif ($total -gt 1) { "发现 $total 个新提交" } else { '发现上游新提交' }
    $message = if ($truncated) { "main 分支新增至少 $total 个提交，拉取并重启服务即可更新。" } else { "main 分支新增 $total 个提交，拉取并重启服务即可更新。" }
    # 最多列 10 条提交（最新在前，与控制台弹窗一致），其余在脚注说明；避免弹窗过高超出屏幕
    $shown = [Math]::Min(10, $total)
    $rows = @()
    for ($i = 0; $i -lt $shown; $i++) {
      $c = $list[$i]
      $sha = [string]$c.sha
      if ($sha.Length -gt 7) { $sha = $sha.Substring(0, 7) }
      $when = Format-WbTime ([string]$c.date)
      $shortWhen = if ($when.Length -ge 16) { $when.Substring(5) } else { $when }
      $msg = if ($c.message) { ([string]$c.message).Split("`n")[0].Trim() } else { '（无提交说明）' }
      if ($msg.Length -gt 46) { $msg = $msg.Substring(0, 46) + '…' }
      $val = if ($shortWhen) { "$shortWhen  $msg" } else { $msg }
      $rows += ("$sha|$val")
    }
    $footParts = @()
    if ($total -gt $shown) { $footParts += "仅展示最近 $shown 个提交，共 $lead 个。" }
    elseif ($truncated) { $footParts += "上游仅返回最近 $total 个提交，可能还有更早的新提交。" }
    if ($disc) { $footParts += $disc }
    $footer = $footParts -join "`n"
    $ans = Show-Dialog $title $message @('立即更新', '查看提交', '稍后') -Tone 'info' -Icon 'update' -Rows $rows -Footer $footer
    if ($ans -eq 0) { Start-UpdateAsync }
    elseif ($ans -eq 1) { Open-CommitUrl ([string]$list[0].url) }
    return
  }
  $sha = ''
  if ($info.commit -and $info.commit.sha) {
    $sha = ([string]$info.commit.sha).Substring(0, [Math]::Min(8, ([string]$info.commit.sha).Length))
  }
  $when = Format-WbTime ([string]$info.checkedAt)
  $rows = @(
    ("最近提交|" + $(if ($sha) { $sha } else { '未知' })),
    ("检查时间|" + $(if ($when) { $when } else { '未知' }))
  )
  [void](Show-Dialog '已是最新版本' '当前代码与上游仓库一致，无需更新。' @('知道了') -Tone 'good' -Icon 'check' -Rows $rows -Footer $disc)
}
function Handle-UpdateResult {
  param([string]$out, [string]$err)
  Hide-Toast
  $upd = $null
  if ($out) { try { $upd = $out | ConvertFrom-Json } catch { $upd = $null } }
  if ($upd -and $upd.ok -and $upd.started) {
    [void](Show-Dialog '后台更新已开始' '正拉取最新代码并重启控制台与桥 · 稍后刷新页面' @('知道了') -Tone 'good' -Icon 'update')
  } elseif ($upd -and $upd.ok -and $upd.updated) {
    $to = [string]$upd.to
    if ($to.Length -gt 8) { $to = $to.Substring(0, 8) }
    [void](Show-Dialog '更新完成' ('已更新到 ' + $to + ' · 控制台与桥正在重启') @('知道了') -Tone 'good' -Icon 'check')
  } elseif ($upd -and $upd.ok -and $upd.upToDate) {
    [void](Show-Dialog '已是最新版本' '当前无需更新' @('知道了') -Tone 'good' -Icon 'check')
  } else {
    $e = if ($upd -and $upd.error) { [string]$upd.error } elseif ($out) { $out } elseif ($err) { $err } else { '未知错误' }
    $ans = Show-Dialog '更新失败' $e @('重试', '知道了') -Tone 'fail' -Icon 'error'
    if ($ans -eq 0) { Start-UpdateAsync }
  }
}
function Start-UpdateAsync {
  Show-Toast '正在更新' '正在后台拉取并重启控制台与桥…' 'info' 60000
  Start-NodeAsync @($Actions, 'update') { param($o, $e) Handle-UpdateResult $o $e } 45000
}
function Check-Updates {
  # 不再同步阻塞 UI：先给轻提示，node helper 在后台查，结果经 pollTimer 回到 UI 线程。
  # 检测可能经历 curl 重试 + git 兜底（最长 ~35s），轻提示要一直留到结果弹窗出现。
  Show-Toast '正在检测更新' '正在检查上游仓库的新提交…' 'info' 45000
  if (-not (Test-Server)) {
    Start-Server
    if (-not (Wait-ServerReady 10000)) {
      Hide-Toast
      [void](Show-Dialog '检测更新失败' '控制台服务启动失败，暂时无法检查更新。' @('知道了') -Tone 'fail' -Icon 'error' -Rows @("日志文件|$Root\dashboard\server.err.log"))
      return
    }
  }
  Start-NodeAsync @($Actions, 'check-update') { param($o, $e) Handle-UpdateCheckResult $o $e } 70000
}
function Handle-ServiceResult {
  param([string]$action, [string]$out, [string]$err)
  $info = $null
  if ($out) { try { $info = $out | ConvertFrom-Json } catch { $info = $null } }
  Update-StatusItems
  if ($info -and $info.ok) {
    $title = '服务已启动'
    if ($action -eq 'stop') { $title = '服务已停止' }
    elseif ($action -eq 'restart') { $title = '服务已重启' }
    $c = if ($info.console) { '运行中' } else { '已停止' }
    $b = if ($info.bridge) { '运行中' } else { '已停止' }
    Show-Toast $title ("控制台 $c · API 桥 $b") 'good'
  } else {
    $e = if ($info -and $info.error) { [string]$info.error } elseif ($out) { $out } elseif ($err) { $err } else { '未知错误' }
    Show-Toast '服务操作失败' $e 'warn'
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

# ---------------- tray icon + context menu (console-matched aesthetic) ----------------
# 尺寸统一用 DIP，再按屏幕 DPI 换算成像素：自绘渲染器按 DPI 缩放，字体按 pt 缩放，
# 菜单宽高 / Padding 必须同步缩放，否则高 DPI 下图标、文字和右侧提示会错位或被裁掉。
$script:uiScale = [WbDraw]::ScreenScale()
function Get-MenuPx([double]$Dip) { return [int][Math]::Round($Dip * $script:uiScale) }
$script:menuRenderer = New-Object WbRoundedRenderer
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$menu.Renderer = $script:menuRenderer
$menu.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9)
$menu.ShowImageMargin = $false
$menu.ShowCheckMargin = $false
$script:menuPad = Get-MenuPx 4
$menu.Padding = New-Object System.Windows.Forms.Padding(0, $script:menuPad, 0, $script:menuPad)
$script:menuMinW = Get-MenuPx 252
$menu.MinimumSize = New-Object System.Drawing.Size($script:menuMinW, 0)
$menu.DropShadowEnabled = $true
$script:rgnApplied = $false
$script:subRgnApplied = $false

function New-MenuItem {
  param(
    [System.Windows.Forms.ToolStripDropDownMenu]$Owner,
    [string]$Text,
    [string]$Icon = '',
    [string]$Hint = '',
    [int]$Width = 252,
    [int]$Height = 32
  )
  $it = New-Object System.Windows.Forms.ToolStripMenuItem($Text)
  $it.AutoSize = $false
  $it.Width = (Get-MenuPx $Width)
  $it.Height = (Get-MenuPx $Height)
  $it.Padding = New-Object System.Windows.Forms.Padding(0)
  $it.Tag = New-Object WbMenuItemTag($Icon, $Hint)
  $Owner.Items.Add($it) | Out-Null
  return $it
}
function Add-MenuSeparator([System.Windows.Forms.ToolStripDropDownMenu]$Owner, [int]$Width = 252) {
  $sep = New-Object System.Windows.Forms.ToolStripSeparator
  $sep.AutoSize = $false
  $sep.Width = (Get-MenuPx $Width)
  $sep.Height = (Get-MenuPx 7)
  $Owner.Items.Add($sep) | Out-Null
  return $sep
}
function Set-MenuPaddingIfPossible($strip, [int]$Width = 232) {
  try {
    $strip.Padding = New-Object System.Windows.Forms.Padding(0, $script:menuPad, 0, $script:menuPad)
    $minW = Get-MenuPx $Width
    $strip.MinimumSize = New-Object System.Drawing.Size($minW, 0)
    $strip.ShowImageMargin = $false
    $strip.ShowCheckMargin = $false
    $strip.Font = $menu.Font
    $strip.Renderer = $script:menuRenderer
  } catch { }
}

# 顶部标题（状态点 + 名称 + 副标题服务摘要）—— 与对应控制台卡片一致的中性配色。
$script:itemHeader = New-MenuItem $menu 'WorkBuddy 本地 API 桥' '' '正在检查服务…' 252 48
$script:itemHeader.Name = 'wbHeader'
$script:itemHeader.Enabled = $false

$itemOpen = New-MenuItem $menu '打开控制台' 'console'
$itemOpen.add_Click({ Show-Console })
$itemLog = New-MenuItem $menu '查看实时日志' 'log'
$itemLog.add_Click({ Show-Log })
$itemUpdate = New-MenuItem $menu '检测更新' 'update'
$itemUpdate.add_Click({ Check-Updates })

[void](Add-MenuSeparator $menu)

# 服务状态：父项右侧 hint 显示整体状态；子菜单展示控制台 / 桥详情与启停操作。
$script:itemStatus = New-MenuItem $menu '服务状态' 'server' '检查中…'
$sub = $script:itemStatus.DropDown
Set-MenuPaddingIfPossible $sub 232
$script:itemConsole = New-MenuItem $sub '控制台服务' '' '检查中…' 232 28
$script:itemConsole.Enabled = $false
$script:itemBridge = New-MenuItem $sub 'API 桥' '' '检查中…' 232 28
$script:itemBridge.Enabled = $false
[void](Add-MenuSeparator $sub 232)

$itemStart2 = New-MenuItem $sub '启动服务' 'play' '' 232 30
$itemStart2.add_Click({
  Show-Toast '正在启动服务' '正在启动控制台与 API 桥…'
  Start-NodeAsync @($Actions, 'start-services') { param($o, $e) Handle-ServiceResult 'start' $o $e } 45000
})
$itemRestart2 = New-MenuItem $sub '重启服务' 'restart' '' 232 30
$itemRestart2.add_Click({
  Show-Toast '正在重启服务' '正在重启控制台与 API 桥…'
  Start-NodeAsync @($Actions, 'restart-services') { param($o, $e) Handle-ServiceResult 'restart' $o $e } 45000
})
$itemStop2 = New-MenuItem $sub '停止服务' 'stop' '' 232 30
$itemStop2.add_Click({
  Show-Toast '正在停止服务' '正在停止控制台与 API 桥…'
  Start-NodeAsync @($Actions, 'stop-services') { param($o, $e) Handle-ServiceResult 'stop' $o $e } 30000
})

function Update-StatusItems {
  $srvUp = Test-PortFast $DashboardPort
  $brUp  = Test-PortFast $BridgePort
  $srv = if ($srvUp) { '运行中' } else { '已停止' }
  $br = if ($brUp) { '运行中' } else { '已停止' }
  $sum = if ($srvUp -and $brUp) { '运行中' } elseif (-not $srvUp -and -not $brUp) { '已停止' } else { '部分停止' }
  $script:itemHeader.Tag.Icon = if ($srvUp -and $brUp) { 'ok' } elseif ($srvUp -or $brUp) { 'warn' } else { '' }
  $script:itemHeader.Tag.Hint = "控制台 $srv · API 桥 $br"
  $script:itemStatus.Tag.Hint = $sum
  $script:itemConsole.Tag.Hint = if ($srvUp) { "$srv · $DashboardPort" } else { $srv }
  $script:itemBridge.Tag.Hint = if ($brUp) { "$br · $BridgePort" } else { $br }
}

[void](Add-MenuSeparator $menu)

# 直接显示状态的开关（右侧 hint 已开启 / 未开启）：自绘菜单不画系统勾选标记，
# 状态放右侧对用户最直观，切换后立即更新并给轻提示。
function Update-AutoStartItem {
  if (Test-AutoStartEnabled) {
    $script:itemAutoStart.Tag.Hint = '已开启'
  } else {
    $script:itemAutoStart.Tag.Hint = '未开启'
  }
}
$script:itemAutoStart = New-MenuItem $menu '开机自动启动' 'power' '未开启'
$script:itemAutoStart.add_Click({
  try {
    $currently = Test-AutoStartEnabled
    if (-not $currently) {
      $cmd = Get-AutoStartCommand
      if (-not $cmd) {
        Show-Toast '无法开启开机自启动' '未找到 Node.js 或启动脚本' 'warn'
        Update-AutoStartItem
        return
      }
      if (-not (Test-Path -LiteralPath $script:RunKeyPath)) { New-Item -Path $script:RunKeyPath -Force | Out-Null }
      Set-ItemProperty -LiteralPath $script:RunKeyPath -Name $script:RunValueName -Value $cmd -Type String
      Write-TrayTrace ('autostart enabled: ' + $cmd)
      Show-Toast '已开启开机自动启动' '下次登录 Windows 会在后台自动启动控制台与托盘' 'good'
    } else {
      Remove-ItemProperty -LiteralPath $script:RunKeyPath -Name $script:RunValueName -ErrorAction SilentlyContinue
      Write-TrayTrace 'autostart disabled'
      Show-Toast '已关闭开机自动启动' '下次登录 Windows 不再自动启动，需要时可双击 启动.cmd' 'info'
    }
    Update-AutoStartItem
  } catch {
    Write-TrayTrace ('autostart toggle failed: ' + $_.Exception.Message)
    Show-Toast '开机自动启动设置失败' ('原因：' + $_.Exception.Message) 'warn'
    Update-AutoStartItem
  }
})

$itemRefresh = New-MenuItem $menu '刷新状态' 'refresh'
$itemRefresh.add_Click({
  Update-StatusItems
  $srvUp = Test-PortFast $DashboardPort
  $brUp = Test-PortFast $BridgePort
  $s = if ($srvUp) { '运行中' } else { '已停止' }
  $b = if ($brUp) { '运行中' } else { '已停止' }
  Show-Toast '状态已刷新' "控制台 $s · API 桥 $b" 'good'
})

[void](Add-MenuSeparator $menu)

$itemExit = New-MenuItem $menu '退出托盘' 'exit' '服务继续运行'
$itemExit.add_Click({
  $script:tray.Visible = $false
  $script:tray.Dispose()
  $script:timer.Stop()
  if ($script:pollTimer) { $script:pollTimer.Stop() }
  if ($script:toast) { try { $script:toast.Dismiss() } catch { } }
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
# Refresh status + theme every time menu opens (fast port probes, no WMI).
$script:menuDia = Get-MenuPx 20
$sub.add_Opening({
  if (-not $script:subRgnApplied) {
    try {
      $h = $sub.Handle
      if ($h -ne [IntPtr]::Zero -and $sub.Width -gt 0 -and $sub.Height -gt 0) {
        $rgn = [WbTrayWin32]::CreateRoundRectRgn(0, 0, $sub.Width, $sub.Height, $script:menuDia, $script:menuDia)
        [void][WbTrayWin32]::SetWindowRgn($h, $rgn, $true)
        $script:subRgnApplied = $true
      }
    } catch { }
  }
})
$menu.add_Opening({
  $dark = Test-SystemDarkTheme
  $script:menuRenderer.Dark = $dark
  $pane = if ($dark) { [System.Drawing.Color]::FromArgb(34, 34, 37) } else { [System.Drawing.Color]::FromArgb(255, 255, 255) }
  $menu.BackColor = $pane
  $sub.BackColor = $pane
  Update-StatusItems
  Update-AutoStartItem
  if (-not $script:rgnApplied) {
    try {
      $h = $menu.Handle
      if ($h -ne [IntPtr]::Zero -and $menu.Width -gt 0 -and $menu.Height -gt 0) {
        $rgn = [WbTrayWin32]::CreateRoundRectRgn(0, 0, $menu.Width, $menu.Height, $script:menuDia, $script:menuDia)
        [void][WbTrayWin32]::SetWindowRgn($h, $rgn, $true)
        $script:rgnApplied = $true
        Write-TrayTrace ('menu rounded region applied ' + $menu.Width + 'x' + $menu.Height + ' scale=' + $script:uiScale)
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
# 首次可见时给一条轻提示（自绘、跟随控制台审美）：托盘图标常被 Windows 收进「^」隐藏区
Show-Toast 'WorkBuddy 桥已在后台运行' '双击托盘图标打开控制台 · 右键查看更多'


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
