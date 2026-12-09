param(
  [int]$Port = 3717,
  [switch]$OpenFirewall,
  [switch]$NonInteractive
)

$ErrorActionPreference = 'Continue'

Write-Host '==============================================================' -ForegroundColor Cyan
Write-Host "  KIEM TRA KET NOI MANG, TAILSCALE & FIREWALL (PORT $Port)" -ForegroundColor Cyan
Write-Host '==============================================================' -ForegroundColor Cyan
Write-Host ''

# 1. Kiem tra giao dien mang & IP Tailscale
Write-Host '[1/5] Dia chi IPv4 tren may:' -ForegroundColor Yellow
$ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object { $_.IPAddress -ne '127.0.0.1' -and $_.IPAddress -notlike '169.254.*' }
$tailscaleIp = $null

foreach ($ip in $ips) {
  $oct = $ip.IPAddress.Split('.') | ForEach-Object { [int]$_ }
  $isTs = ($ip.InterfaceAlias -match 'Tailscale') -or ($oct[0] -eq 100 -and $oct[1] -ge 64 -and $oct[1] -le 127)
  if ($isTs) {
    $tailscaleIp = $ip.IPAddress
    Write-Host ("  [TAILSCALE] {0,-16} ({1}) -> http://{0}:{2}" -f $ip.IPAddress, $ip.InterfaceAlias, $Port) -ForegroundColor Green
  } else {
    Write-Host ("  [LAN]       {0,-16} ({1}) -> http://{0}:{2}" -f $ip.IPAddress, $ip.InterfaceAlias, $Port) -ForegroundColor Gray
  }
}

if (-not $tailscaleIp) {
  Write-Host '  [CANH BAO] Khong tim thay IP Tailscale (100.64.0.0/10). Hay kiem tra Tailscale da bat chua.' -ForegroundColor Red
}

# 2. Kiem tra Network Profile cua Tailscale
Write-Host ''
Write-Host '[2/5] Phan loai mang (Network Profile):' -ForegroundColor Yellow
Get-NetConnectionProfile -ErrorAction SilentlyContinue | ForEach-Object {
  Write-Host ("  - {0,-15} | Interface: {1,-15} | Profile: {2}" -f $_.Name, $_.InterfaceAlias, $_.NetworkCategory)
}

# 3. Kiem tra Server co dang lang nghe tren cong khong
Write-Host ''
Write-Host "[3/5] Kiem tra QR Server tren cong $Port :" -ForegroundColor Yellow
$listeners = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($listeners) {
  foreach ($l in $listeners) {
    $procName = (Get-Process -Id $l.OwningProcess -ErrorAction SilentlyContinue).ProcessName
    Write-Host ("  [OK] Dang lang nghe tai {0}:{1} (PID {2} - {3})" -f $l.LocalAddress, $l.LocalPort, $l.OwningProcess, $procName) -ForegroundColor Green
    if ($l.LocalAddress -eq '127.0.0.1' -or $l.LocalAddress -eq '::1') {
      Write-Host '  [LOI] Server chi dang bind 127.0.0.1! Hay dat HOST=0.0.0.0 trong file .env' -ForegroundColor Red
    }
  }

  # Thu goi /healthz qua localhost va Tailscale IP
  try {
    $rLocal = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/healthz" -TimeoutSec 3
    Write-Host "  [OK] http://127.0.0.1:$Port/healthz -> $($rLocal.status)" -ForegroundColor Green
  } catch {
    Write-Host "  [LOI] Khong goi duoc localhost:$Port/healthz: $($_.Exception.Message)" -ForegroundColor Red
  }

  if ($tailscaleIp) {
    try {
      $rTs = Invoke-RestMethod -Uri "http://${tailscaleIp}:$Port/healthz" -TimeoutSec 3
      Write-Host "  [OK] http://${tailscaleIp}:$Port/healthz (tu chinh may nay) -> $($rTs.status)" -ForegroundColor Green
    } catch {
      Write-Host "  [LOI] Khong goi duoc http://${tailscaleIp}:$Port/healthz: $($_.Exception.Message)" -ForegroundColor Red
    }
  }
} else {
  Write-Host "  [CHUA CHAY] Khong co server nao dang lang nghe o cong $Port." -ForegroundColor Red
  Write-Host '  -> Hay chay start.bat truoc roi kiem tra lai.' -ForegroundColor Gray
}

# 4. Kiem tra Windows Defender Firewall
Write-Host ''
Write-Host "[4/5] Kiem tra Windows Defender Firewall (Inbound TCP $Port):" -ForegroundColor Yellow
$fwProfiles = Get-NetFirewallProfile -ErrorAction SilentlyContinue
foreach ($fp in $fwProfiles) {
  Write-Host ("  - Profile {0,-8}: Enabled={1,-5} | DefaultInbound={2}" -f $fp.Name, $fp.Enabled, $fp.DefaultInboundAction)
}

$ruleName = "QR-Server-TCP-$Port"
$existingPortRule = Get-NetFirewallRule -Direction Inbound -Enabled True -Action Allow -ErrorAction SilentlyContinue |
  Where-Object {
    $_.DisplayName -eq $ruleName -or
    ($_ | Get-NetFirewallPortFilter -ErrorAction SilentlyContinue | Where-Object { $_.Protocol -eq 'TCP' -and $_.LocalPort -contains "$Port" })
  }

if ($existingPortRule) {
  Write-Host "  [OK] Da co quy tac Firewall cho phep TCP cong $Port :" -ForegroundColor Green
  $existingPortRule | ForEach-Object { Write-Host ("       - {0} (Profile: {1})" -f $_.DisplayName, $_.Profile) -ForegroundColor Green }
} else {
  Write-Host "  [NGUYEN NHAN CHINH] CHUA CO quy tac Windows Firewall cho phep TCP cong $Port!" -ForegroundColor Red
  Write-Host '  -> Dien thoai / may khac qua Tailscale se bi Windows Firewall chan ket noi vao.' -ForegroundColor Red
}

# 5. Kiem tra Tailscale CLI & goi y HTTPS
Write-Host ''
Write-Host '[5/5] Kiem tra Tailscale CLI & HTTPS cho Camera dien thoai:' -ForegroundColor Yellow
if (Get-Command tailscale -ErrorAction SilentlyContinue) {
  $tsStatus = tailscale status 2>&1 | Select-Object -First 8
  $tsStatus | ForEach-Object { Write-Host "  $_" -ForegroundColor Gray }
  Write-Host ''
  Write-Host '  [MEO HAY NHAT CHO DIEN THOAI]:' -ForegroundColor Cyan
  Write-Host "  Chay lenh sau de co link HTTPS that (dung duoc Camera tren dien thoai, KHONG can mo Firewall):" -ForegroundColor Cyan
  Write-Host "    tailscale serve --bg $Port" -ForegroundColor White
} else {
  Write-Host '  Khong tim thay lenh tailscale trong PATH.' -ForegroundColor Gray
}

# Tuy chon tu dong mo Windows Firewall (yeu cau xac nhan UAC Admin)
function Add-QrFirewallRule {
  param([int]$TargetPort)
  $name = "QR-Server-TCP-$TargetPort"
  $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator
  )
  $cmd = "if (Get-NetFirewallRule -DisplayName '$name' -ErrorAction SilentlyContinue) { Remove-NetFirewallRule -DisplayName '$name' }; New-NetFirewallRule -DisplayName '$name' -Direction Inbound -Protocol TCP -LocalPort $TargetPort -Action Allow -Profile Private,Domain | Out-Null; Write-Host '[OK] Da mo Windows Firewall cho cong TCP $TargetPort (Private,Domain)!' -ForegroundColor Green"
  if ($isAdmin) {
    Invoke-Expression $cmd
  } else {
    Write-Host ''
    Write-Host 'Dang mo hop thoai xin quyen Administrator (UAC) de them quy tac Firewall...' -ForegroundColor Cyan
    Start-Process powershell -Verb RunAs -Wait -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', "$cmd; Start-Sleep -Seconds 2"
  }
}

if ($OpenFirewall) {
  Add-QrFirewallRule -TargetPort $Port
  exit 0
}

if (-not $NonInteractive -and -not $existingPortRule) {
  Write-Host ''
  $ans = Read-Host "Ban co muon tu dong mo Windows Firewall cho cong TCP $Port (mang Private/Tailscale) ngay bay gio khong? (Y/N)"
  if ($ans -match '^[Yy]') {
    Add-QrFirewallRule -TargetPort $Port
  }
}
