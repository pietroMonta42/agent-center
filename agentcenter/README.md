# AgentCenter

Centro di controllo per la configurazione di Claude Code: vedi tutto quello che l'agente carica, da dove arriva, quanto pesa, quanto si usa davvero, e sistemalo senza aprire dieci cartelle. Prima implementazione della fase 1 (lente) con pezzi delle fasi 2–5 dell'IDEA.

## Avvio

Serve solo Node.js 20 o superiore. Niente `npm install`: zero dipendenze.

**macOS / Linux:**

```bash
npm start               # avvia sulla tua configurazione ~/.claude (porta 47821)
npm run dev             # resta attivo anche dopo la chiusura della finestra (--stay --no-window)
```

**Windows:**

```powershell
# una volta: crea il collegamento nel menu Start (e sul desktop con -Desktop)
powershell -ExecutionPolicy Bypass -File .\install-shortcut.ps1 -Desktop

# oppure direttamente
.\AgentCenter.cmd            # con console e log
wscript .\AgentCenter.vbs    # silenzioso
```

Per provarlo senza toccare la tua configurazione reale c'è una configurazione finta completa di problemi:

```powershell
npm run dev:fixture     # apre AgentCenter su dev/fixture, porta 47822
npm test                # 30 controlli end-to-end, compreso lo spegnimento automatico
```

## Acceso solo quando serve

AgentCenter non è un servizio: è un processo che vive finché la sua finestra è aperta.

Il server Node apre la finestra con Edge (o Chrome) in modalità app e con un profilo dedicato in `%LOCALAPPDATA%\AgentCenter\window-profile`. Il profilo dedicato fa sì che la finestra sia un albero di processi suo: chiudendola, Edge non resta in background con lo "startup boost". La pagina tiene aperta una connessione SSE verso il server; quando l'ultima si chiude il server aspetta 4 secondi (per sopravvivere a un ricaricamento) e poi esce. Se nessuna finestra si collega entro 60 secondi esce comunque. Lanciarlo di nuovo mentre è aperto non crea un secondo server: riapre la finestra su quello esistente.

A riposo quindi AgentCenter occupa zero RAM e zero CPU. Acceso, il server sta sui 40–65 MB (heap limitato a 96 MB con `--max-old-space-size`) e la finestra Edge con un solo renderer di solito tra 100 e 180 MB. Il valore del server è sempre visibile in basso a sinistra, accanto al pulsante Spegni.

Per stare leggero il server tiene in memoria solo i metadati (nome, description, percorso, righe, token stimati, hash): il contenuto di un file si legge quando lo apri. I transcript `~/.claude/projects/**/*.jsonl` si leggono a blocchi da 1 MB con un prefiltro sulle righe, e la volta successiva si riparte dall'ultimo byte letto, perché sono file che crescono solo in coda. Gli aggregati per file finiscono in una cache su disco ricostruibile; dopo l'indicizzazione resta in RAM solo la vista unita. Il watcher è quello nativo del sistema operativo su `~/.claude` (escluse le cartelle rumorose come `projects` e `todos`) e sulle cartelle `.claude` dei repo registrati.

## Velocità e uso con la tastiera

Avvio sotto il secondo (280 ms sul fixture, compresa la prima scansione), scansione completa in decine di millisecondi, UI senza build e senza framework: moduli ES serviti in locale.

| Tasto | Azione |
|---|---|
| Ctrl K oppure / | Cerca elementi e azioni |
| 0 | Claude |
| 1 2 3 4 5 | Home, Catalogo, Uso, Ambienti, Flussi |
| N | Chiedi a Claude di creare una skill |
| R | Rileggi tutti i file |
| J K o frecce, Invio | Muoversi nel catalogo e aprire |
| F | Filtrare il catalogo |
| Ctrl S | Rivedi e salva nell'editor |
| Esc | Chiude l'ultima cosa aperta |

## Cosa fa

**Home.** Il titolo è il riassunto: "5 cose rotte, 5 rischi e 2 doppioni da sistemare". Sotto, i problemi con la correzione proposta, il contesto caricato all'avvio nell'ambiente corrente, cosa c'è per tipo e l'uso delle ultime due settimane.

**Catalogo.** Tutti gli elementi, filtrabili per tipo, fonte, ambiente e "mai usati in 30 giorni". Tre viste: tabella ordinabile, schede, e la mappa peso × uso, dove in basso a destra finiscono gli elementi che costano token a ogni avvio e non si usano mai.

**Uso.** Dai transcript locali: token per giorno, per modello, per progetto, quota letta dalla cache, elementi più usati, mai usati, tool più chiamati, ed elementi che compaiono nei transcript ma non sono installati.

**Ambienti.** Per ogni repo, cosa vede davvero l'agente e perché: livello utente, plugin abilitati con lo scope che li abilita, file del repo, versioni sostituite da una con precedenza più alta. Budget di contesto, abilita e disabilita plugin con la CLI ufficiale, confronto tra due ambienti.

**Flussi.** Un processo è una striscia di passi: avvio, piano, skill, subagente, comando shell, blocco. Si compila in file nativi (un comando slash, i subagenti nuovi, uno script di blocco e l'hook `PreToolUse` unito al `settings.json`). Il template dev-flow blocca `git commit` finché quel preciso diff staged non ha una review approvata. Si può modificare anche a voce.

**Claude.** Una chat con la tua CLI `claude -p`, con il modello e il provider che hai già configurato (Bedrock compreso). Chiedi a parole di creare, modificare o togliere qualcosa; i pulsanti sopra il campo inseriscono solo un inizio di frase. Claude ha solo i tool di lettura (Read, Glob, Grep): legge i file da solo e risponde con un piano di modifiche (file nuovi, modifiche, cartelle da eliminare, comandi `claude mcp remove` e `claude plugin …`). Le proposte si accumulano in "Da applicare"; AgentCenter le ricontrolla, mostra i diff e le applica solo quando confermi, con un backup unico e "Annulla tutto". Ci si arriva anche da Ctrl K scrivendo una frase, da "Sistema" accanto a ogni problema in Home e da "Chiedi a Claude" nella scheda di un elemento.

**Editor.** A tutto schermo, con controlli live del frontmatter, conteggio righe e token, "modifica a voce" con diff prima di applicare.

**Sicurezza delle scritture.** Si scrive solo dentro `~/.claude`, i repo noti e i marketplace. Ogni scrittura passa da un diff da approvare, poi da un controllo che il file non sia cambiato nel frattempo, poi dalla validazione, e infine lascia un backup in `%LOCALAPPDATA%\AgentCenter\backups`. I file nella cache dei plugin e `~/.claude.json` sono in sola lettura. Il server ascolta solo su 127.0.0.1, rifiuta host estranei e richieste di scrittura senza l'header dell'app.

### Controlli di salute

Rotto: hook verso file inesistenti, plugin abilitati ma non installati, frontmatter mancante o incompleto, JSON non validi, variabili d'ambiente MCP non impostate. Doppione: stessa skill, agente o comando in più fonti, indicando se il contenuto è identico. Gonfio: CLAUDE.md oltre 200 righe, skill oltre 500. Rischio: elementi di terze parti con Bash senza restrizioni, MCP via npx o uvx senza versione, marketplace senza ref fissato. Note: description troppo corte, regole di stile che un linter può applicare (lint leakage), elementi mai usati. Le soglie si cambiano in `%LOCALAPPDATA%\AgentCenter\config.json`.

## Lo stile: "Stampa"

L'idea viene da una tipografia risograph. Carta grigio-azzurra da giornale, inchiostro blu navy per il testo, e un inchiostro fluorescente per ogni tipo di elemento: blu per le skill, rosa per i subagenti, verde acqua per i comandi, arancio per gli hook, verde per gli MCP, viola per le regole, giallo per la memoria. Gli inchiostri si sovrappongono in moltiplicazione come su carta, i grafici usano retini a punti invece di sfumature. L'unico gesto forte è il fuori registro: la seconda lastra rosa leggermente spostata sotto i titoli e sotto lo stato attivo, che al primo avvio scivola in posizione. Il tema scuro, "camera oscura", stampa gli stessi inchiostri su cartoncino blu notte.

Il carattere è Bahnschrift, il DIN variabile che Windows include già: le larghezze strette per i titoli, quella normale per il testo, Cascadia Mono per codice e percorsi. Niente font da scaricare.

## Struttura

```text
server/   main.mjs (http, SSE, ciclo di vita) · scan.mjs (inventario e ambienti) · health.mjs
          usage.mjs (transcript) · writer.mjs (diff, backup, validazione) · ai.mjs (claude -p)
          window.mjs (finestra Edge) · frontmatter.mjs · config.mjs · util.mjs
ui/       index.html · css/app.css · js/ (main, lib, drawer, editor, palette, views/*)
dev/      make-fixture.mjs · with-fixture.mjs · selftest.mjs
```

Variabili utili: `AGENTCENTER_CLAUDE_DIR`, `AGENTCENTER_CLAUDE_JSON`, `AGENTCENTER_DATA_DIR`, `AGENTCENTER_PORT`, `AGENTCENTER_BROWSER`. Le vecchie `QUADRO_*` funzionano ancora. Al primo avvio la cartella `%LOCALAPPDATA%\Quadro` viene spostata in `%LOCALAPPDATA%\AgentCenter` (repo registrati, backup e flussi salvati restano). Opzioni: `--port`, `--no-window`, `--stay` (non si spegne mai), `--grace <ms>`, `--quiet`.

## Limiti noti di questa prima versione

I token sono stimati a 4 caratteri per token; per gli MCP il peso all'avvio dipende dai tool del server e non è ancora misurato. La struttura dei transcript cambia tra versioni di Claude Code, quindi il parser è tollerante ma va provato sui tuoi file reali. Il nome con cui un plugin registra skill e comandi nei transcript è dedotto (`plugin:nome`), da verificare. L'editor è un'area di testo con numeri di riga, non ancora CodeMirror. I flussi sono lineari, senza rami. Mancano eval A/B, flusso di promozione verso il marketplace aziendale ed export multi-tool (fasi 4–6). Il passaggio a Tauri resta possibile: il server è già separato dalla UI.
