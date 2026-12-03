@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
set "NODE_BIN="
if defined UNDERSTAND_BOOK_BUILD_EXE (
  for %%I in ("%UNDERSTAND_BOOK_BUILD_EXE%") do (
    if exist "%%~dpIresources\build\node.exe" set "NODE_BIN=%%~dpIresources\build\node.exe"
  )
)
if not defined NODE_BIN (
  for /f "delims=" %%N in ('where node.exe 2^>nul') do (
    if not defined NODE_BIN set "NODE_BIN=%%N"
  )
)
if not defined NODE_BIN (
  1>&2 echo Understand Book Executor MCP bridge requires UNDERSTAND_BOOK_BUILD_EXE ^(with adjacent resources\build\node.exe^) or node.exe on PATH.
  exit /b 2
)
"%NODE_BIN%" "%SCRIPT_DIR%executor-mcp-bridge.mjs"
exit /b %ERRORLEVEL%
