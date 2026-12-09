@echo off
chcp 65001 >nul
title QR Server Studio - Khoi dong nhanh

cd /d "%~dp0"

echo ========================================================
echo   QR SERVER STUDIO - API & HYBRID WEB DASHBOARD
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
        echo [1/3] Dang tao file cau hinh .env tu .env.example...
        copy ".env.example" ".env" >nul
    )
)

if not exist "node_modules" (
    echo [2/3] Dang cai dat thu vien lan dau (mat khoang 20-30 giay)...
    call npm install --no-audit --no-fund
    if errorlevel 1 (
        echo [LOI] Cai dat thu vien that bai. Vui long kiem tra ket noi mang.
        pause
        exit /b 1
    )
) else (
    echo [2/3] Thu vien da san sang.
)

echo [3/3] Dang khoi dong QR Server Studio...
echo.
echo   - Giao dien Web:  http://localhost:3000
echo   - Swagger Docs:   http://localhost:3000/docs
echo   - Nhan Ctrl+C de dung server.
echo.

start "" http://localhost:3000
call npm start
pause
