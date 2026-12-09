# Crea il collegamento "AgentCenter" nel menu Start (e opzionalmente sul desktop).
# Uso:  powershell -ExecutionPolicy Bypass -File .\install-shortcut.ps1 [-Desktop]
param([switch]$Desktop)
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "Node.js non trovato. Installa Node 20+ (winget install OpenJS.NodeJS.LTS) e riprova." -ForegroundColor Yellow
  exit 1
}
$targets = @([Environment]::GetFolderPath('Programs'))
if ($Desktop) { $targets += [Environment]::GetFolderPath('Desktop') }
$ws = New-Object -ComObject WScript.Shell
foreach ($dir in $targets) {
  # Il vecchio collegamento punta a Quadro.vbs, che non esiste più.
  $old = Join-Path $dir 'Quadro.lnk'
  if (Test-Path $old) { Remove-Item $old; Write-Host "Rimosso $old" }
  $lnk = $ws.CreateShortcut((Join-Path $dir 'AgentCenter.lnk'))
  $lnk.TargetPath = "$env:WINDIR\System32\wscript.exe"
  $lnk.Arguments = "`"$here\AgentCenter.vbs`""
  $lnk.WorkingDirectory = $here
  $lnk.Description = 'AgentCenter, centro di controllo per agenti AI'
  $edge = "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
  if (Test-Path $edge) { $lnk.IconLocation = "$edge,0" }
  $lnk.Save()
  Write-Host "Creato $dir\AgentCenter.lnk"
}
