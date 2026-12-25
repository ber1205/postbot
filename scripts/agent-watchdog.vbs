' Launch StreamX Agent watchdog completely hidden (conhost --headless avoids Windows Terminal window)
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
cmd = "conhost.exe --headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & dir & "\agent-watchdog.ps1"""
sh.Run cmd, 0, False
