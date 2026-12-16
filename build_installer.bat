@echo off
chcp 65001 >nul 2>&1
setlocal
cd /d "%~dp0"
where python >nul 2>&1
if errorlevel 1 (
    echo [ERROR] 未找到 Python，请确认 Python 已添加到系统 PATH。
    echo 按任意键关闭窗口...
    pause >nul
    exit /b 1
)
python -B "%~dp0build\build_installer.py" %*
set "BUILD_RESULT=%ERRORLEVEL%"
if "%~1"=="" (
    echo.
    if "%BUILD_RESULT%"=="0" (
        echo 打包流程已全部完成，请按任意键关闭窗口...
    ) else (
        echo 打包失败（错误码: %BUILD_RESULT%），请检查上方日志，按任意键关闭窗口...
    )
    pause >nul
)
exit /b %BUILD_RESULT%
