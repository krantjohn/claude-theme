@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0..\.."
title Claude Theme
where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未找到 Node.js，请先安装 Node.js 20+：https://nodejs.org/
  pause
  exit /b 1
)
echo 正在启动 Claude Theme 桌面应用（关闭窗口即退出）...
call npm start
pause
