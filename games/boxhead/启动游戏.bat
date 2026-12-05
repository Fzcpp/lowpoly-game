@echo off
chcp 65001 >nul
cd /d "%~dp0"

where python >nul 2>nul
if %errorlevel%==0 goto UsePython
start "Boxhead local server" /min cmd /c "py -3 -m http.server 8765 --bind 127.0.0.1"
goto Launched
:UsePython
start "Boxhead local server" /min cmd /c "python -m http.server 8765 --bind 127.0.0.1"
:Launched

timeout /t 2 /nobreak >nul
start "" http://127.0.0.1:8765/game.html

echo.
echo 3D 复刻已在浏览器中打开。用完可在任务管理器中结束
echo "Boxhead local server" 对应的 cmd 进程。
echo.
pause
