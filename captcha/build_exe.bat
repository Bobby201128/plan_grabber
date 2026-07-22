@echo off
chcp 65001 >nul
REM ============================================================
REM  一键打包 ddddocr_server_win.py 为单文件 exe
REM  产物：dist\glm-captcha-server.exe
REM ============================================================
setlocal

cd /d "%~dp0"

echo [1/3] 检查依赖...
python -c "import PyInstaller" 2>nul
if errorlevel 1 (
    echo PyInstaller 未安装，正在安装...
    pip install pyinstaller || (echo 安装 PyInstaller 失败 & exit /b 1)
)

echo [2/3] 开始打包（首次较慢，约 2-5 分钟）...
python -m PyInstaller ^
    --onefile ^
    --name glm-captcha-server ^
    --collect-all ddddocr ^
    --collect-all onnxruntime ^
    --hidden-import urllib.request ^
    --hidden-import urllib.error ^
    --exclude-module PyQt5 ^
    --exclude-module PyQt6 ^
    --exclude-module matplotlib ^
    --exclude-module tkinter ^
    --exclude-module PySide2 ^
    --exclude-module PySide6 ^
    --console ^
    --clean ^
    --noconfirm ^
    ddddocr_server_win.py

if errorlevel 1 (
    echo.
    echo [失败] 打包出错，请查看上方日志
    exit /b 1
)

echo.
echo [3/3] 打包完成！
echo 产物：%cd%\dist\glm-captcha-server.exe
echo.
echo 运行方式：
echo   双击 glm-captcha-server.exe   （默认 127.0.0.1:9898）
echo   或命令行：glm-captcha-server.exe --port 9000
echo.
endlocal
