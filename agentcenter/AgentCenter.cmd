@echo off
rem AgentCenter con console visibile (utile per vedere i log). Per l'avvio silenzioso usa AgentCenter.vbs o il collegamento.
setlocal
where node >nul 2>nul || (echo Node.js non trovato nel PATH. Installa Node 20 o superiore: winget install OpenJS.NodeJS.LTS & pause & exit /b 1)
rem Heap piccolo e semispace ridotto: AgentCenter tiene in memoria solo i metadati.
node --max-old-space-size=96 --max-semi-space-size=2 "%~dp0server\main.mjs" %*
