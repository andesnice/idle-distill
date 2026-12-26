@echo off
cd /d "%~dp0"
echo Starting STATUS trim panel... (browser will open)
echo Keep this window open. Close it to stop the panel.
echo.
node server.js
echo.
echo Panel stopped. If you see an error above, take a screenshot.
pause
