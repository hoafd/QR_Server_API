@echo off
setlocal EnableExtensions EnableDelayedExpansion
title QR Server - Kiem tra Mang, Tailscale & Firewall

cd /d "%~dp0"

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

set "INPUT_PORT="
set /p "INPUT_PORT=Nhap cong can kiem tra [Enter de dung !DEFAULT_PORT!]: "
if defined INPUT_PORT set "INPUT_PORT=!INPUT_PORT: =!"
if not defined INPUT_PORT (
    set "CHK_PORT=!DEFAULT_PORT!"
) else (
    set "CHK_PORT=!INPUT_PORT!"
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\check-network.ps1" -Port !CHK_PORT!
echo.
pause
