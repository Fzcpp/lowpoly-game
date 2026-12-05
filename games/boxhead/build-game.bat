@echo off
cd /d "%~dp0"
call npm run build
echo.
echo 游戏原型已打包: demo\game-demo.js
pause
