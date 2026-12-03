# 房产土地信息系统 —— Windows 系统托盘
# 右键菜单：停止/开启系统、关闭系统、重启系统；双击托盘图标打开系统页面。
# 不依赖任何第三方组件，只使用 Windows 自带的 PowerShell / WinForms。
param([switch]$SelfTest)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$IconPath = Join-Path $PSScriptRoot 'icon.ico'
$PortFile = Join-Path $Root 'data\active-port.txt'
$LogFile = Join-Path $PSScriptRoot 'tray.log'

# 单实例：同一项目 + 同一用户会话只允许一个托盘进程。
# mutex 名必须带项目标识：house-land-system 与 estate-admin 可能同机安装，
# 若共用同一个名字，先启动的会占锁，导致另一个项目的托盘静默无法启动。
$createdNew = $false
$sessionId = (Get-Process -Id $PID).SessionId
$rootKey = [System.BitConverter]::ToString(
  [System.Security.Cryptography.MD5]::Create().ComputeHash(
    [System.Text.Encoding]::UTF8.GetBytes($Root.ToLowerInvariant())
  )
).Replace('-', '').Substring(0, 12)
$mutexName = 'Local\HouseLandSystemTray_' + $rootKey + '_' + $sessionId
$mutex = New-Object System.Threading.Mutex($true, $mutexName, [ref]$createdNew)
if (-not $createdNew) {
  if ($mutex) { $mutex.Close() }
  exit 0
}

function Write-Log([string]$msg) {
  try { Add-Content -Path $LogFile -Value ((Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + '  ' + $msg) -Encoding UTF8 }
  catch { }
}

function Get-Port {
  $p = 9001
  try {
    if (Test-Path $PortFile) {
      $v = (Get-Content $PortFile -ErrorAction Stop | Select-Object -First 1).Trim()
      $n = 0
      if ([int]::TryParse($v, [ref]$n) -and $n -gt 0) { $p = $n }
    }
  } catch { }
  return $p
}

function Test-Running {
  $port = Get-Port
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $iar = $client.BeginConnect('127.0.0.1', $port, $null, $null)
    if ($iar.AsyncWaitHandle.WaitOne(400)) { $client.EndConnect($iar); return $true }
    return $false
  } catch { return $false }
  finally { $client.Close() }
}

function Run-Bat([string]$name, [string]$arguments) {
  $bat = Join-Path $Root $name
  if (-not (Test-Path $bat)) { throw ('找不到脚本：' + $bat) }
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = 'cmd.exe'
  $psi.Arguments = '/c "' + $bat + '" ' + $arguments
  $psi.WorkingDirectory = $Root
  $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
  $psi.UseShellExecute = $false
  $p = [System.Diagnostics.Process]::Start($psi)
  $p.WaitForExit(240000) | Out-Null
  return [int]$p.ExitCode
}

function Open-System {
  $url = 'http://127.0.0.1:{0}/?_tray={1}' -f (Get-Port), (Get-Random)
  Start-Process $url
}

function Stop-System {
  Write-Log '停止系统'
  Run-Bat '停止系统.bat' '' | Out-Null
}

function Start-System {
  Write-Log '开启系统'
  # 启动系统.bat 检测到 WB_RESTART 时不弹浏览器、不停留等待按键
  $old = $env:WB_RESTART
  $env:WB_RESTART = '1'
  try { Run-Bat '启动系统.bat' '' | Out-Null }
  finally { $env:WB_RESTART = $old }
  Open-System
}

function Restart-System {
  Write-Log '重启系统'
  Run-Bat '重启系统.bat' '--no-browser --no-pause' | Out-Null
  Open-System
}

$tray = $null
$menu = $null
$toggleItem = $null

function Refresh-Tray {
  if (-not $tray -or -not $toggleItem) { return }
  $running = Test-Running
  $toggleItem.Text = if ($running) { '停止系统' } else { '开启系统' }
  $tray.Text = '房产土地信息系统 - ' + $(if ($running) { '运行中' } else { '已停止' })
}

function Safe-Action([scriptblock]$fn, [string]$what) {
  try { & $fn; Refresh-Tray }
  catch {
    Write-Log ($what + ' 失败：' + $_.Exception.Message)
    if ($tray) { $tray.ShowBalloonTip(4000, '房产土地信息系统', ($what + '失败：' + $_.Exception.Message), [System.Windows.Forms.ToolTipIcon]::Error) }
  }
}

if ($SelfTest) {
  Write-Output ('root=' + $Root)
  Write-Output ('port=' + (Get-Port))
  Write-Output ('icon=' + (Test-Path $IconPath))
  Write-Output ('stopBat=' + (Test-Path (Join-Path $Root '停止系统.bat')))
  Write-Output ('startBat=' + (Test-Path (Join-Path $Root '启动系统.bat')))
  Write-Output ('restartBat=' + (Test-Path (Join-Path $Root '重启系统.bat')))
  Write-Output ('running=' + (Test-Running))
  exit 0
}

try {
  $tray = New-Object System.Windows.Forms.NotifyIcon
  $tray.Icon = New-Object System.Drawing.Icon($IconPath)
  $tray.Visible = $true

  $menu = New-Object System.Windows.Forms.ContextMenuStrip

  $toggleItem = New-Object System.Windows.Forms.ToolStripMenuItem
  $toggleItem.add_Click({ Safe-Action { if (Test-Running) { Stop-System } else { Start-System } } '操作' })
  $menu.Items.Add($toggleItem) | Out-Null

  $closeItem = New-Object System.Windows.Forms.ToolStripMenuItem
  $closeItem.Text = '关闭系统（停止并退出托盘）'
  $closeItem.add_Click({
      Safe-Action { Stop-System } '关闭系统'
      if ($tray) { $tray.Visible = $false; $tray.Dispose(); $tray = $null }
      if ($menu) { $menu.Dispose(); $menu = $null }
      if ($mutex) { $mutex.Close(); $mutex = $null }
      [System.Windows.Forms.Application]::Exit()
      exit 0
    })
  $menu.Items.Add($closeItem) | Out-Null

  $restartItem = New-Object System.Windows.Forms.ToolStripMenuItem
  $restartItem.Text = '重启系统'
  $restartItem.add_Click({ Safe-Action { Restart-System } '重启系统' })
  $menu.Items.Add($restartItem) | Out-Null

  $menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null
  $openItem = New-Object System.Windows.Forms.ToolStripMenuItem
  $openItem.Text = '打开系统页面'
  $openItem.add_Click({ Safe-Action { Open-System } '打开页面' })
  $menu.Items.Add($openItem) | Out-Null

  $tray.ContextMenuStrip = $menu
  $menu.add_Opening({ param($sender, $e) Refresh-Tray })
  $tray.add_DoubleClick({ Safe-Action { Open-System } '打开页面' })

  Refresh-Tray
  Write-Log '托盘已启动'

  # NotifyIcon 必须在创建它的线程上派发消息
  while ($true) {
    [System.Windows.Forms.Application]::DoEvents()
    Start-Sleep -Milliseconds 200
  }
}
catch {
  Write-Log ('托盘启动失败：' + $_.Exception.Message)
  exit 1
}
finally {
  if ($tray) { try { $tray.Visible = $false; $tray.Dispose() } catch { } }
  if ($menu) { try { $menu.Dispose() } catch { } }
  if ($mutex) { try { $mutex.Close() } catch { } }
}
