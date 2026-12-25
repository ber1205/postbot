' Launch StreamX daily ops hidden (conhost --headless avoids console window)
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
mode = "morning"
If WScript.Arguments.Count > 0 Then mode = WScript.Arguments(0)
cmd = "conhost.exe --headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & dir & "\ops-task.ps1"" " & mode
sh.Run cmd, 0, False
