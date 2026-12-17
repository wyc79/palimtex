@echo off
rem The palimtex CLI shipped with PalimTeX (resources\bin), run by the app's own Node.
setlocal
set ELECTRON_RUN_AS_NODE=1
"%~dp0..\..\PalimTeX.exe" "%~dp0..\cli\palimtex.mjs" %*
