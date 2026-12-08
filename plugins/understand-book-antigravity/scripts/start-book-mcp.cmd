@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
set "MCP_BIN=%UNDERSTAND_BOOK_MCP_BIN%"
if not defined MCP_BIN (
  if defined UNDERSTAND_BOOK_BUILD_EXE (
    for %%I in ("%UNDERSTAND_BOOK_BUILD_EXE%") do (
      if exist "%%~dpIbook-mcp-x86_64-pc-windows-msvc.exe" set "MCP_BIN=%%~dpIbook-mcp-x86_64-pc-windows-msvc.exe"
    )
  )
)
if defined MCP_BIN (
  if exist "%MCP_BIN%" (
    "%MCP_BIN%" %*
    exit /b %ERRORLEVEL%
  )
)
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
if defined NODE_BIN (
  "%NODE_BIN%" "%SCRIPT_DIR%book-mcp-bridge.mjs"
  exit /b %ERRORLEVEL%
)
1>&2 echo This local maintenance MCP needs UNDERSTAND_BOOK_MCP_BIN. For cloud reading MCP, use the account's remote MCP connection.
exit /b 2
