@echo off
setlocal EnableDelayedExpansion
chcp 65001 >nul
title QR Server Studio - Khoi dong nhanh

cd /d "%~dp0"

echo ========================================================
echo   QR SERVER STUDIO - API ^& HYBRID WEB DASHBOARD
echo ========================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
    echo [LOI] May cua ban chua cai Node.js!
    echo Vui long tai va cai dat Node.js LTS tai: https://nodejs.org/
    pause
    exit /b 1
)

if not exist ".env" (
    if exist ".env.example" (
        echo [1/4] Dang tu dong tao file cau hinh .env tu .env.example...
        copy ".env.example" ".env" >nul
    )
) else (
    echo [1/4] Da tim thay file cau hinh .env.
)

if not exist "node_modules" (
    echo [2/4] Dang cai dat thu vien lan dau (mat khoang 20-30 giay)...
    call npm install --no-audit --no-fund
    if errorlevel 1 (
        echo [LOI] Cai dat thu vien that bai. Vui long kiem tra ket noi mang.
        pause
        exit /b 1
    )
) else (
    echo [2/4] Thu vien da san sang.
)

REM Doc port mac dinh tu .env (neu khong co thi dung 3717)
set "DEFAULT_PORT=3717"
if exist ".env" (
    for /f "usebackq tokens=1,* delims==" %%A in (".env") do (
        if /I "%%A"=="PORT" if not "%%B"=="" set "DEFAULT_PORT=%%B"
    )
)

echo.
:ASK_PORT
set "INPUT_PORT="
set /p "INPUT_PORT=[3/4] Nhap cong (Port) muon chay [nhan Enter de dung mac dinh !DEFAULT_PORT!]: "
if "!INPUT_PORT!"=="" (
    set "RUN_PORT=!DEFAULT_PORT!"
) else (
    set "RUN_PORT=!INPUT_PORT!"
)

REM Kiem tra port la so hop le 1..65535
for /f "delims=0123456789" %%C in ("!RUN_PORT!") do (
    echo [LOI] Port "!RUN_PORT!" khong hop le. Vui long nhap so tu 1 den 65535.
    goto ASK_PORT
)
if !RUN_PORT! LSS 1 (
    echo [LOI] Port phai lon hon 0.
    goto ASK_PORT
)
if !RUN_PORT! GTR 65535 (
    echo [LOI] Port khong duoc vuot qua 65535.
    goto ASK_PORT
)

set "PORT=!RUN_PORT!"

echo.
echo [4/4] Dang khoi dong QR Server Studio tren cong !RUN_PORT!...
echo.
echo   - Giao dien Web:  http://localhost:!RUN_PORT!
echo   - Swagger Docs:   http://localhost:!RUN_PORT!/docs
echo   - Nhan Ctrl+C de dung server.
echo.

start "" "http://localhost:!RUN_PORT!"
call npm start -- --port !RUN_PORT!
pause
