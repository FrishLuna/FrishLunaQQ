# FrishLuna 1C —— 成品 DLL 离线自检（不碰 QQ）
# 做法：把 dll LoadLibrary 进当前 PowerShell 进程 -> 它自建 frishluna.<pid>.evt/.cmd 管道 ->
#       走一遍 {cmd:"kop",op:"gate"} 往返，验证「编出来的 dll 真的能跑封送层」。
# 用法： powershell -NoProfile -ExecutionPolicy Bypass -File tools\dll-selfcheck.ps1 [dll路径]
#       注入后用 live 模式查 tramp 是否可执行：
#       powershell ... -File tools\dll-selfcheck.ps1 payload\frishluna-payload-1c2.dll -LivePid <QQ的pid>
param(
  [string]$Dll = "$PSScriptRoot\..\payload\frishluna-payload-1c.dll",
  [int]$LivePid = 0
)

# ---------------- live 模式：查 DLL 自己回执的 tramp exec 位 ----------------
# 硬断言（docs/prompt-1c-tramp-fix.md §3）：会被 cast 成函数指针的静态地址必须落在
# EXECUTE 页。判据取自 DLL 自己打的 `selfcheck tramp=... exec=` 行，不靠 PowerShell 猜。
if ($LivePid -gt 0) {
  $log = Join-Path (Split-Path -Parent (Resolve-Path $Dll).Path) 'frishluna-debug.log'
  if (!(Test-Path $log)) { Write-Host "FAIL log 不存在: $log"; exit 6 }
  $lines = Get-Content $log -Tail 800
  $armed   = @($lines | Where-Object { $_ -match 'impl detour armed' })
  $selfck  = @($lines | Where-Object { $_ -match 'selfcheck tramp=' })
  $noexec  = @($lines | Where-Object { $_ -match 'tramp not executable' })
  Write-Host ("lines={0} armed={1} selfcheck={2} not-exec={3}" -f $lines.Count, $armed.Count, $selfck.Count, $noexec.Count)
  if ($armed.Count -gt 0) { Write-Host ("armed: " + $armed[-1].Trim()) }
  if ($selfck.Count -gt 0) { Write-Host ("selfcheck: " + $selfck[-1].Trim()) }
  if ($noexec.Count -gt 0) { Write-Host ("not-exec: " + $noexec[-1].Trim()) }

  $exec1 = $false
  if ($selfck.Count -gt 0 -and $selfck[-1] -match 'exec=1') { $exec1 = $true }
  elseif ($armed.Count -gt 0 -and $armed[-1] -match 'exec=1') { $exec1 = $true }
  $okLive = $exec1 -and ($noexec.Count -eq 0)
  Write-Host ("CHECK tramp-executable={0}" -f $okLive)
  if ($okLive) { Write-Host "DLL-LIVE-SELFCHECK PASS (pid=$LivePid)"; exit 0 }
  Write-Host "DLL-LIVE-SELFCHECK FAIL"
  exit 7
}

$ErrorActionPreference = 'Stop'
if (!(Test-Path $Dll)) { Write-Host "dll 不存在: $Dll"; exit 2 }
$Dll = (Resolve-Path $Dll).Path

Add-Type -Namespace W -Name Nat -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
public static extern IntPtr LoadLibraryW(string path);
'@

$h = [W.Nat]::LoadLibraryW($Dll)
if ($h -eq [IntPtr]::Zero) { Write-Host ("LoadLibrary 失败 err=" + [Runtime.InteropServices.Marshal]::GetLastWin32Error()); exit 3 }
Write-Host ("LoadLibrary OK h=0x{0:x} pid={1}" -f $h.ToInt64(), $PID)

$evtName = "\\.\pipe\frishluna.$PID.evt"
$cmdName = "\\.\pipe\frishluna.$PID.cmd"

function Read-Frame([System.IO.Stream]$s) {
  $hdr = New-Object byte[] 4
  $got = 0
  while ($got -lt 4) { $n = $s.Read($hdr, $got, 4 - $got); if ($n -le 0) { return $null }; $got += $n }
  $len = [BitConverter]::ToUInt32($hdr, 0)
  if ($len -le 0 -or $len -gt 16MB) { return $null }
  $buf = New-Object byte[] $len
  $got = 0
  while ($got -lt $len) { $n = $s.Read($buf, $got, $len - $got); if ($n -le 0) { return $null }; $got += $n }
  return [Text.Encoding]::UTF8.GetString($buf)
}

$evt = New-Object System.IO.Pipes.NamedPipeClientStream('.', "frishluna.$PID.evt", [System.IO.Pipes.PipeDirection]::In)
$evt.Connect(5000)
$hello = Read-Frame $evt
Write-Host "evt hello: $hello"

$cmd = New-Object System.IO.Pipes.NamedPipeClientStream('.', "frishluna.$PID.cmd", [System.IO.Pipes.PipeDirection]::Out)
$cmd.Connect(5000)
$req = '{"cmd":"kop","op":"gate","seq":11}'
$bytes = [Text.Encoding]::UTF8.GetBytes($req)
$cmd.Write($bytes, 0, $bytes.Length); $cmd.Flush()
Write-Host "cmd -> $req"

$reply = $null
$deadline = (Get-Date).AddSeconds(5)
while ((Get-Date) -lt $deadline) {
  $f = Read-Frame $evt
  if ($null -eq $f) { break }
  if ($f -match '"kop-ok"' -or $f -match '"kop-err"') { $reply = $f; break }
}
if ($null -eq $reply) { Write-Host "FAIL 没收到 kop 回执"; exit 4 }
Write-Host "evt <- $reply"

# 校验 1：gate 回执形状 + seq 回带 + 闸门初始关闭
$okShape = $reply -match '"evt":"kop-ok"' -and $reply -match '"op":"gate"' -and $reply -match '"seq":11'
$okGate  = $reply -match '"probePass":0' -and $reply -match '"genericOpen":false'
Write-Host ("CHECK gate-shape={0} gate-0of100={1}" -f $okShape, $okGate)

# 校验 2：未知 op 必须 kop-err 而不是崩
$cmd2 = '{"cmd":"kop","op":"nonsense","seq":12}'
$bytes = [Text.Encoding]::UTF8.GetBytes($cmd2); $cmd.Write($bytes, 0, $bytes.Length); $cmd.Flush()
$reply2 = $null
$deadline = (Get-Date).AddSeconds(5)
while ((Get-Date) -lt $deadline) {
  $f = Read-Frame $evt
  if ($null -eq $f) { break }
  if ($f -match '"kop-err"') { $reply2 = $f; break }
}
Write-Host "evt <- $reply2"
$okErr = $null -ne $reply2 -and $reply2 -match '"why":"unknown op"'
Write-Host ("CHECK unknown-op-rejected={0}" -f $okErr)

$evt.Dispose(); $cmd.Dispose()

# 校验 3：坏签名 probe 必须返回 no-instance 而不是崩（不是 QQ 进程，扫不到真实例）
$evt = New-Object System.IO.Pipes.NamedPipeClientStream('.', "frishluna.$PID.evt", [System.IO.Pipes.PipeDirection]::In)
$evt.Connect(5000); $null = Read-Frame $evt
$cmd = New-Object System.IO.Pipes.NamedPipeClientStream('.', "frishluna.$PID.cmd", [System.IO.Pipes.PipeDirection]::Out)
$cmd.Connect(5000)
$cmd3 = '{"cmd":"kop","op":"probe","vt":"0x1234","seq":13}'
$bytes = [Text.Encoding]::UTF8.GetBytes($cmd3); $cmd.Write($bytes, 0, $bytes.Length); $cmd.Flush()
$reply3 = $null
$deadline = (Get-Date).AddSeconds(10)
while ((Get-Date) -lt $deadline) {
  $f = Read-Frame $evt
  if ($null -eq $f) { break }
  if ($f -match '"kop-err"') { $reply3 = $f; break }
}
Write-Host "evt <- $reply3"
$okNoInst = $null -ne $reply3 -and ($reply3 -match 'no instance' -or $reply3 -match 'unreadable')
Write-Host ("CHECK bad-signature-safe-reject={0}" -f $okNoInst)

if ($okShape -and $okGate -and $okErr -and $okNoInst) { Write-Host "DLL-SELFCHECK PASS"; exit 0 }
Write-Host "DLL-SELFCHECK FAIL"
exit 5
