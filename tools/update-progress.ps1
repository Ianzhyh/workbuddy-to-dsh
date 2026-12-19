# WorkBuddy Bridge - update progress window (zero dependencies, LOCAL-ONLY).
# Polls a progress-state JSON file written by apply-update.mjs / helper and
# renders a live WinForms progress bar while services are being restarted.
# All UI strings come from the state file (Node escapes non-ASCII as \uXXXX),
# so this .ps1 stays pure ASCII and is immune to GBK/UTF-8 mojibake.
param([string]$StateFile)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$form = New-Object System.Windows.Forms.Form
$form.Text = 'WorkBuddy Bridge'
$form.Width = 470
$form.Height = 230
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.TopMost = $true

$lblStage = New-Object System.Windows.Forms.Label
$lblStage.Left = 20; $lblStage.Top = 16; $lblStage.Width = 424; $lblStage.Height = 26
$lblStage.Text = ''
$form.Controls.Add($lblStage)

$bar = New-Object System.Windows.Forms.ProgressBar
$bar.Left = 20; $bar.Top = 46; $bar.Width = 424; $bar.Height = 22
$bar.Minimum = 0; $bar.Maximum = 100; $bar.Value = 0
$bar.Style = 'Continuous'
$form.Controls.Add($bar)

$lblDetail = New-Object System.Windows.Forms.Label
$lblDetail.Left = 20; $lblDetail.Top = 78; $lblDetail.Width = 424; $lblDetail.Height = 82
$lblDetail.Text = ''
$form.Controls.Add($lblDetail)

$btn = New-Object System.Windows.Forms.Button
$btn.Text = 'Done'
$btn.Left = 354; $btn.Top = 162; $btn.Width = 90; $btn.Height = 28
$btn.Enabled = $false
$btn.Add_Click({ $form.Close() })
$form.Controls.Add($btn)

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 250
$script:doneAt = $null

$timer.Add_Tick({
  $st = $null
  try {
    if (Test-Path -LiteralPath $StateFile) {
      $raw = [System.IO.File]::ReadAllText($StateFile)
      if ($raw) { $st = $raw | ConvertFrom-Json }
    }
  } catch { }
  if (-not $st) { return }

  try { $form.Text = [string]$st.title } catch { }
  try { $lblStage.Text = [string]$st.stage } catch { }
  try { $lblDetail.Text = [string]$st.detail } catch { }
  try { if ($st.btnText) { $btn.Text = [string]$st.btnText } } catch { }

  $pct = 0
  try { $pct = [int]$st.pct } catch { $pct = 0 }
  if ($pct -lt 0) { $pct = 0 }
  if ($pct -gt 100) { $pct = 100 }
  try { $bar.Value = $pct } catch { }

  $s = [string]$st.state
  if ($s -eq 'done' -or $s -eq 'error') {
    $btn.Enabled = $true
    if ($s -eq 'done') { try { $bar.Value = 100 } catch { } }
    if (-not $script:doneAt) { $script:doneAt = Get-Date }
    if (((Get-Date) - $script:doneAt).TotalSeconds -ge 12) { $form.Close() }
  }
})

$timer.Start()
[void]$form.ShowDialog()
