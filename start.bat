@echo off
setlocal EnableExtensions EnableDelayedExpansion
title QR Server Studio

cd /d "%~dp0"

echo ========================================================
echo   QR SERVER STUDIO - API ^& HYBRID WEB DASHBOARD
echo ========================================================
echo.

where node >nul 2>&1
if errorlevel 1 (
    echo [LOI] May cua ban chua cai Node.js!
    echo Vui long tai Node.js LTS tai: https://nodejs.org/
    pause
    exit /b 1
)

for /f "delims=" %%V in ('node -v') do set "NODE_VER=%%V"
echo [OK] Phat hien Node.js !NODE_VER!

REM 1. Tu dong tao .env tu .env.example neu chua co
if not exist ".env" (
    if exist ".env.example" (
        echo [1/4] Dang tu dong tao file .env tu .env.example...
        copy /Y ".env.example" ".env" >nul
        if errorlevel 1 (
            echo [CANH BAO] Khong the copy .env.example, server se dung cau hinh mac dinh.
        )
    ) else (
        echo [1/4] Khong co .env.example, server se dung cau hinh mac dinh.
    )
) else (
    echo [1/4] Da co san file .env.
)

REM 2. Kiem tra va tu dong cai dat node_modules
if not exist "node_modules\fastify\package.json" (
    echo [2/4] Dang cai dat thu vien lan dau ^(mat khoang 15-30 giay^)...
    call npm install --no-audit --no-fund
    if errorlevel 1 (
        echo.
        echo [LOI] Cai dat thu vien that bai! Vui long kiem tra ket noi mang.
        pause
        exit /b 1
    )
    echo [OK] Cai dat thu vien hoan tat.
) else (
    echo [2/4] Thu vien node_modules da san sang.
)

REM 3. Doc cong mac dinh tu .env (fallback 3717)
set "DEFAULT_PORT=3717"
if exist ".env" (
    for /f "usebackq tokens=1,* delims==" %%A in (".env") do (
        set "K=%%~A"
        set "V=%%~B"
        if /I "!K!"=="PORT" (
            if defined V (
                set "V=!V: =!"
                if defined V set "DEFAULT_PORT=!V!"
            )
        )
    )
)

echo.
:ASK_PORT
set "INPUT_PORT="
set /p "INPUT_PORT=[3/4] Nhap cong (Port) muon chay [nhan Enter de dung !DEFAULT_PORT!]: "
if defined INPUT_PORT set "INPUT_PORT=!INPUT_PORT: =!"
if not defined INPUT_PORT (
    set "RUN_PORT=!DEFAULT_PORT!"
) else (
    set "RUN_PORT=!INPUT_PORT!"
)

REM Kiem tra port bang Node de tranh loi cu phap cmd khi nhap ky tu la
node -e "const p=Number(process.argv[1]); process.exit(Number.isInteger(p) && p>=1 && p<=65535 ? 0 : 1)" "!RUN_PORT!" >nul 2>&1
if errorlevel 1 (
    echo [LOI] Port "!RUN_PORT!" khong hop le. Vui long nhap so nguyen tu 1 den 65535.
    goto ASK_PORT
)

set "PORT=!RUN_PORT!"

echo.
echo [4/4] Dang khoi dong QR Server Studio tren cong !RUN_PORT!...
echo.
echo   - Giao dien Web : http://localhost:!RUN_PORT!
echo   - Swagger Docs  : http://localhost:!RUN_PORT!/docs
echo   - Nhan Ctrl+C de dung server.
echo.

REM Chi mo trinh duyet sau khi server thuc su san sang (/healthz tra ve 200)
if /I not "%QR_NO_BROWSER%"=="1" (
    start "" /b node -e "const url='http://127.0.0.1:!RUN_PORT!/healthz'; const openUrl='http://localhost:!RUN_PORT!'; const cp=require('node:child_process'); (async()=>{ for(let i=0;i<60;i++){ try{ const r=await fetch(url); if(r.ok){ cp.spawn('cmd',['/c','start','',openUrl],{detached:true,stdio:'ignore'}).unref(); return; } }catch{} await new Promise(r=>setTimeout(r,300)); } })()"
)

REM Kiem tra nhanh xem Windows Firewall da mo cong cho Tailscale/LAN chua
powershell -NoProfile -Command "$p='!RUN_PORT!'; $ok = Get-NetFirewallRule -Direction Inbound -Enabled True -Action Allow -ErrorAction SilentlyContinue | Get-NetFirewallPortFilter -ErrorAction SilentlyContinue | Where-Object { $_.Protocol -eq 'TCP' -and $_.LocalPort -contains $p }; if (-not $ok) { Write-Host '[LUU Y MANG] Windows Firewall chua mo cong TCP ' -NoNewline -ForegroundColor Yellow; Write-Host $p -ForegroundColor Yellow; Write-Host '             Neu dien thoai/Tailscale khong vao duoc, hay chay check-network.bat' -ForegroundColor Yellow; Write-Host ('             Hoac dung HTTPS Tailscale: tailscale serve --bg ' + $p) -ForegroundColor Cyan }"

node src/server.js --port !RUN_PORT!
set "EXIT_CODE=!ERRORLEVEL!"
echo.
if not "!EXIT_CODE!"=="0" (
    echo [LOI] Server da dung voi ma loi !EXIT_CODE!.
)
pause
exit /b !EXIT_CODE!
