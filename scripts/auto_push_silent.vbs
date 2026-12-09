Set WshShell = CreateObject("WScript.Shell")
WshShell.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File ""C:\Users\ATE088\Documents\daily-price-calc\scripts\auto_push.ps1""", 0, False
