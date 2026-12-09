' Avvio silenzioso di AgentCenter: nessuna console. Si apre la finestra; chiudendola AgentCenter si spegne.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)
sh.Run "node --max-old-space-size=96 --max-semi-space-size=2 """ & here & "\server\main.mjs"" --quiet", 0, False
