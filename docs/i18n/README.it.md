# repo-radar

Piano 365 Open Source #027 · Una dashboard locale che tiene d'occhio tutti i tuoi repo Git e ti mostra quali hanno bisogno di te.

[⬇ Scarica per Windows · macOS · Linux](https://github.com/rockbenben/repo-radar/releases/latest)

<details>
<summary>🌐 Altre lingue</summary>

[English](../../README.md) · [简体中文](../../README.zh.md) · [繁體中文](README.zh-Hant.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Português](README.pt.md) · [Русский](README.ru.md) · **Italiano** · [العربية](README.ar.md) · [हिन्दी](README.hi.md) · [বাংলা](README.bn.md) · [ไทย](README.th.md) · [Türkçe](README.tr.md) · [Tiếng Việt](README.vi.md) · [Bahasa Indonesia](README.id.md)

</details>

<p align="center">
  <img src="../../docs/images/board-en.jpg" width="900" alt="Plancia di repo·radar: spie di allerta in alto, coda «richiede intervento» sotto e una scheda per repo con branch, stato dell'albero di lavoro ed editor / terminale / cartella in un clic" />
</p>

Hai più repo Git di quanti tu ne possa tenere a mente. repo-radar li sorveglia tutti e ti mostra i pochi che ti servono adesso — gli altri puoi togliterli dalla testa.

Fa emergere ciò che altrimenti dimenticheresti di controllare:

- **Lavoro lasciato a metà** — modifiche non committate, non pushate o in stash, segnalate prima che tu le perda.
- **GitHub che ti aspetta** — PR aperte, issue e CI rossa, letti tramite il tuo `gh` già autenticato.
- **Progetti che si raffreddano** — non toccati da troppo tempo, o con una release in ritardo.
- **Repo persi di vista** — tutti su una schermata, cercabili, aperti con un clic.

Ciò che richiede un intervento sale in cima come coda: una voce per repo, per urgenza. Scarta con ✓ e resta fuori finché qualcosa non cambia davvero — con un'eccezione: uno stash scartato ricompare dopo 30 giorni, perché uno davvero dimenticato non scompaia per sempre.

## Compatibilità

| Aspetto | Windows | macOS | Linux |
| --- | --- | --- | --- |
| Installazione | installer `.exe` | `.dmg` | `.AppImage` |
| Chiusura della finestra | va nella tray | va nella tray | esce — usa **Avvia all'accesso** per tenerlo attivo |
| Monitoraggio delle modifiche | tutti i repo sotto una directory di scansione | idem | fino a 200 repo — prima i preferiti, poi i più attivi di recente (il limite si alza o si toglie nelle impostazioni) |

È richiesto **macOS 13 (Ventura) o successivo**: Electron 44 ha abbandonato macOS 12 e questa build include Electron 45.

Tutto gira sulla tua macchina e usa il `git` che hai già — nessun account, nessuna telemetria, niente viene caricato. La colonna GitHub (PR, issue, CI) è opzionale e legge tramite la [CLI `gh`](https://cli.github.com/) con cui sei già autenticato; senza, il resto funziona lo stesso.

## Installazione

Prendi il file per la tua piattaforma dalle [Releases](https://github.com/rockbenben/repo-radar/releases) — niente Node.js. L'app non è firmata, quindi ogni sistema avvisa al primo avvio:

- **Windows** — al prompt SmartScreen, *Ulteriori informazioni → Esegui comunque*.
- **macOS** — la prima volta clic destro → Apri. Se macOS la dà per danneggiata: `xattr -cr /Applications/repo-radar.app`.
- **Linux** — prima `chmod +x repo-radar-*.AppImage`.

Preferisci non fidarti di un binario? [Compilalo tu](../development.md) — è `npm install && npm start`.

Al primo avvio premi **Aggiungi directory da scansionare** e punta alla cartella che *contiene* i tuoi repo — una `~/Progetti`, non ogni repo uno per uno. Scende fino a 6 livelli cercando qualsiasi cosa con un `.git`, e la plancia si riempie. Niente JSON, niente riavvio.

## La plancia

Una scheda per repo — colore di salute, branch, dettaglio dell'albero di lavoro, ahead/behind, ultimo commit, tag — con **editor / terminale / cartella** in un clic.

- **Trovarlo** — cerca, oppure filtra per linguaggio, `#tag` o spia. ⌘/Ctrl-K apre un launcher.
- **Salvare una vista** — qualsiasi filtro + ordinamento + raggruppamento, con un nome e riutilizzabile.
- **Agire in blocco** — fetch / pull / push sui repo selezionati, o uno stesso comando shell in tutti. Un repo che fallisce non ferma mai gli altri.
- **Lavorare sul posto** — il pannello di dettaglio committa con diff dal vivo, cambia branch, scarta modifiche, ripulisce i branch già mergiati e recupera PR e CI di GitHub su richiesta.
- **Creare e spostare repo** — **+ Nuovo** crea un repo e lo mette subito in plancia; export / import del manifest porta la lista dei repo — percorsi, remote, gruppi, tag — su un'altra macchina. In fase di import, i repo già sotto una directory di scansione risultano già tracciati invece di essere aggiunti di nuovo.

Le spie in alto sono i tipi di allerta — nessun remote, HEAD distaccata, non pushato, non committato, indietro rispetto al remote, stash residuo. Spegni quelle che non ti interessano in ⚙ Impostazioni.

Altre due schede: **Statistiche** (heatmap dei commit su un anno, repo più e meno attivi) e **Diario di lavoro** (filtra per autore e copia un intervallo di date come report settimanale in Markdown; l'ultimo intervallo e autore vengono ricordati e, se il filtro per autore nasconde tutti i commit, viene spiegato).

Tema scuro da plancia strumentale, localizzato in 18 lingue, contrasto del testo tarato su WCAG AA sia in chiaro sia in scuro.

## Restare aggiornati

Di default: una riscansione di riserva ogni 30 minuti più quella manuale della barra. La plancia mostra lo stato Git locale appena la scansione termina.

La scansione automatica tramite monitoraggio dei file è **disattivata di default** e si attiva dalle impostazioni. È anch'essa solo locale, ma con più progetti che compilano insieme il buffer di notifiche del kernel va in overflow di continuo, e un overflow significa eventi persi di cui non ci si può più fidare — l'unica risposta sicura è un'altra riscansione, limitata con backoff esponenziale a una ogni 30 minuti al massimo. Anche così, un prezzo fisso troppo alto per uno strumento con cui dai un'occhiata a cosa è cambiato. Attivata, i repo aggiunti, eliminati o rinominati compaiono in pochi secondi.

Rinomina o sposta un repo e mantiene tag, preferito, stato di archivio e note. repo-radar riconosce un repo da ciò che contiene, non da dove si trova: una cartella spostata resta lo stesso progetto, non uno nuovo.

Le scansioni complete leggono lo stato Git locale. Imposta un **Intervallo di aggiornamento remoto (minuti)** separato per mantenere aggiornate le informazioni a monte durante il lavoro. L'**Auto-pull** può anche avanzare rapidamente (fast-forward) i rami puliti dopo un aggiornamento pianificato. I dettagli del repository consentono di sovrascrivere l'auto-pull per quel repository.

La colonna GitHub legge PR, issue e CI con la CLI locale `gh`. Un controllo in background gira ogni 30 minuti e dopo ogni riscansione, e interroga solo i repository i cui risultati mancano o il cui ultimo aggiornamento riuscito risale a più di 28 minuti fa. Le copie locali dello stesso repository GitHub condividono una query per ciclo. Le query fallite mantengono il risultato precedente e riprovano più tardi; l'aggiornamento manuale nel pannello può riprovare subito e avvisa se `gh` manca o non hai effettuato l'accesso.

## Gira in silenzio in background

Chiudere la finestra ripone repo-radar nella tray **su Windows e macOS**, così riscansioni, monitoraggio e avvisi GitHub continuano; su Linux la finestra chiude l'app, perché lì la tray non è affidabile. Su Windows e Linux un clic sull'icona richiama la plancia; su macOS l'icona apre il suo menu, dove quell'azione è la prima voce — e dove sta Esci su tutte le piattaforme.

All'uscita attende fino a 10 secondi il lavoro git già in corso — un pull di gruppo, uno stash scartato — perché nulla venga troncato a metà scrittura lasciando un `.git/index.lock` vecchio. Se non basta esce comunque e lo scrive nel log.

Attiva **Avvia all'accesso** e parte senza finestra insieme alla tua sessione. Le notifiche desktop sono opzionali e scattano solo quando qualcosa di *nuovo* arriva nel tuo «in attesa da te» su GitHub — una PR, una issue o una CI fallita, mai al primo caricamento.

## Configurazione

Directory da scansionare, cartelle escluse e comandi di apertura si modificano da ⚙ Impostazioni → Scansione e comandi di apertura. Il resto sta in `~/.repo-radar/config.json`, che raramente devi aprire; le scelte puramente estetiche (viste salvate, tema, lingua, registro attività, intervallo di date e autore del diario di lavoro) vivono nell'archiviazione del browser. L'elenco completo dei campi, i file di cache accanto e le variabili d'ambiente per una seconda istanza sono nel [riferimento di configurazione](../configuration.md).

## Limiti noti

- **Gli aggiornamenti in-app sono facoltativi, mai imposti.** Il controllo all'avvio è disattivato per impostazione predefinita; se lo attivi, chiede solo a GitHub qual è l'ultima versione. Download e installazione richiedono entrambi la tua conferma. Su macOS resta manuale finché non arriva la firma: scarica il nuovo installer da Releases.
- **Uno spostamento che sfugge alla scansione che riconosce lascia un indizio, non una perdita silenziosa.** Quando il riconoscimento automatico non riesce, la nuova scheda offre *«probabilmente una copia spostata del vecchio percorso»* — clicca **Migra** e tag, stella e note seguono il repo. Compare solo per repo scansionati almeno una volta su questa installazione (il registro deve aver visto il loro remote) e mai per una destinazione che non hai aggiunto come directory di scansione.
- **Linux non ha una tray affidabile**, quindi chiudere la finestra chiude l'app.
- **I repo aggiunti uno a uno, fuori da una directory di scansione, non vengono riconosciuti così** — se ne sposti uno, il nuovo percorso lo indichi tu.
- **Scartare le modifiche non tocca submodule e repo git annidati**, e lo dice invece di dichiarare pulizia completa.

## Informazioni sul 365 Open Source Plan

Progetto **#027** del [365 Open Source Plan](https://github.com/rockbenben/365opensource) — una persona + l'IA, oltre 300 progetti open source in un anno.

[Proponi la tua idea →](https://365.aishort.top/) · [Discord](https://discord.gg/PZTQfJ4GjX) · [Telegram](https://t.me/aishort_top)
