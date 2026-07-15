# Windows-Treiberfluss

## Zielbild

LINBO Patchless trennt die Treiberbereitstellung vom Golden Image. Projektseitig
enthält das Image einmalig nur den vertrauenswürdigen Windows-Startup-Task mit
Runner, Marker und geschützten Verzeichnissen. Die eigentlichen Treiber liegen
auf dem linuxmuster-Server, werden anhand des Clientmodells ausgewählt und erst
beim LINBO-Sync in die konkrete Windows-Installation kopiert.

Damit entfällt die manuelle Treiberinstallation pro Gerät und die Pflege eines
eigenen Golden Images für jedes Hardwaremodell. Beliebig viele
Hardwareprofile können demselben Image zugeordnet werden; jeder Client wählt
anhand seiner eigenen DMI-Werte. Ein neues oder aktualisiertes Treiberpaket
erfordert normalerweise nur:

1. Profil bzw. Paket auf dem Server anlegen oder aktualisieren.
2. Profil dem gewünschten Windows-Image zuweisen.
3. Auf einem Testclient in LINBO „Sync + Start“ ausführen.
4. Treiberlog und Gerätemanager prüfen und einen von Windows angeforderten
   Neustart durchführen.

## Warum Windows einmal vorbereitet werden muss

LINBO kann Dateien in ein offline gemountetes Windows kopieren, aber nicht den
laufenden Windows-Plug-and-Play-Dienst ersetzen. Das sichere Hinzufügen zum
Windows Driver Store und das Binden an vorhandene Geräte übernimmt das native
Windows-Werkzeug `pnputil`.

Dafür wird
[Install-LinboPatchlessTask.ps1](../windows/Install-LinboPatchlessTask.ps1)
einmal mit Administratorrechten im Golden Image ausgeführt. Das Skript
installiert keinen Gerätetreiber. Es schafft nur den kontrollierten
Ausführungspfad:

- persistenter Task `LINBO-Patchless-Driver-Install`, Trigger `AtStartup`
- Ausführung als `SYSTEM` mit höchster Ausführungsstufe
- fest hinterlegter, nur von SYSTEM und Administratoren änderbarer Runner
- geschützte Verzeichnisse `C:\Drivers` und
  `C:\ProgramData\LINBO-Patchless`
- Projektmarker erst nach erfolgreicher Taskprüfung

Diese Registrierung muss im laufenden Windows erfolgen und anschließend in
das LINBO-Image übernommen werden. Danach ist weder eine Benutzeranmeldung
noch ein erneuter manueller Windows-Schritt für jedes Treiberpaket nötig.

Der LINBO-Hook kann im offline gemounteten Windows nur Taskdatei und exakten
Projektmarker sehen. Er kann nicht prüfen, ob der Task später in Windows
deaktiviert oder verändert wurde. Der Bootstrap verifiziert die Registrierung
zum Erstellungszeitpunkt; der reale Testrollout muss ihren Zustand erneut
kontrollieren.

## Automatischer Ablauf

1. LINBO stellt sein Hardwareinventar auf dem Server bereit.
2. Ein Administrator erstellt daraus ein DMI-basiertes Treiberprofil und legt
   signierte INF-Treiber darin ab.
3. Alle Hardwareprofile dürfen demselben Image zugewiesen werden. Jede
   Zuweisung aktualisiert den gemeinsamen nativen `<image>.driverpostsync`-Hook.
4. Beim Sync mountet LINBO Windows unter `/mnt` und lädt zunächst ausschließlich
   die kleinen `match.conf`-Dateien der zugeordneten Profile.
5. Der Client prüft DMI-Hersteller und Produkt und lädt nur die vollständig
   passenden Treiberpayloads atomisch in seinen Cache. Nicht passende große
   Pakete werden nicht übertragen.
6. Der Hook ersetzt `C:\Drivers\LINBO` und erzeugt dort
   `pnputil-install.cmd`.
7. Beim nächsten Windows-Start prüft der geschützte Runner Eigentümer und ACLs
   und startet den Batch als `SYSTEM`.
8. Der Batch führt sinngemäß
   `pnputil /add-driver C:\Drivers\LINBO\*.inf /subdirs /install` aus.
9. Bei Erfolg (`0`), ausstehendem bzw. bereits eingeleitetem Neustart (`3010`
   bzw. `1641`) oder wenn kein Gerät passt bzw. bereits einen besseren Treiber
   nutzt (`259`), entfernt sich der Batch selbst. Nur bei einem echten,
   unbekannten Fehler bleibt er für den nächsten Start erhalten.

Ein normaler weiterer Windows-Neustart startet den permanenten Task zwar kurz,
aber ohne Batch endet dessen Runner sofort und `pnputil` wird nicht erneut
ausgeführt. Ein erneuter LINBO-Sync stellt das zugewiesene Treiberpaket bewusst
erneut bereit und erzeugt damit auch einen neuen einmaligen Batch. PnPUtil ist
dabei idempotent; Code `259` beendet diesen Durchlauf sauber, wenn kein Gerät
passt oder bereits ein besserer bzw. neuerer Treiber aktiv ist.

Die Matchregeln werden geschlossen ausgewertet. Im Abschnitt `[match]` sind
nur `vendor` und `product` zulässig; unbekannte oder vertippte Schlüssel, ein
fehlender Abschnitt oder ein leerer bzw. mehrfacher Hersteller machen das Profil ungültig.
Der Client überspringt ein solches Profil, statt eine möglicherweise zu breite
Treiberzuordnung anzunehmen. Kommentarzeilen mit `#` oder `;` bleiben erlaubt.

Die Diagnose bleibt über Neustarts hinweg unter
`C:\ProgramData\LINBO-Patchless\driver-install.log` erhalten. Der LINBO-Teil
protokolliert zusätzlich nach `/cache/linbo-driverpostsync.log`.

## Was automatisch funktioniert

- signierte INF-/Plug-and-Play-Treiber für die eingesetzte Windows-Version und
  Architektur
- Netzwerk-, Grafik-, Audio-, Chipsatz- und ähnliche Gerätetreiber, sofern
  Windows bereits starten kann
- mehrere INF-Dateien und Unterverzeichnisse innerhalb eines Pakets
- ein Golden Image mit vielen DMI-basierten Hardwareprofilen
- selektiver Transfer nur der zu diesem Client passenden großen Profilordner
- Aktualisierungen durch Austausch des serverseitigen Profils und erneuten
  Sync, ohne das Bootstrap-Skript erneut auszuführen

Ob Windows einen Treiber tatsächlich bindet, entscheidet weiterhin anhand von
Hardware-ID, Kompatibilität, Rangfolge und Signatur. Die Bereitstellung eines
Pakets ist daher keine Garantie, dass ein unpassender oder unsignierter Treiber
installiert wird.

## Bewusste Grenzen

- **Bootkritische Storage-Treiber:** Wenn Windows ohne den Treiber nicht bis
  zum Task Scheduler startet, kommt der Startup-Task zu spät. Diese Treiber
  müssen bereits im Golden Image vorhanden sein oder später über einen
  getrennten Offline-DISM-Workflow eingebunden werden.
- **Hersteller-Setup statt INF:** EXE-Pakete werden nur sicher entpackt. Ein
  darin enthaltenes Hersteller-Setup wird nicht ausgeführt. Ohne extrahierbare
  INF-Datei gibt es nichts für `pnputil` zu installieren.
- **Zusatzanwendungen und Firmware:** Control Center, Tray-Tools, Dienste,
  Firmware-Updater, Lizenzdialoge und andere OEM-Software sind nicht Teil des
  INF-Treiberflusses.
- **Falsches DMI-Profil:** Das heutige Matching wählt Pakete nach Hersteller und
  Modell. Ein zukünftiger INF-/Hardware-ID-Abgleich soll Fehlzuordnungen noch
  früher erkennen; bis dahin gehört ein Testclient zum Rollout.
- **Fehlender SYSTEM-Task:** Der Kompatibilitätsfallback über `RunOnce` wird
  erst bei einer Administratoranmeldung ausgeführt und ist kein vollständig
  unbeaufsichtigter Pfad.

## Prüfung vor dem Rollout

Der Ablauf wurde auf linuxmuster/LINBO 7.4.5 mit einem Windows-Client
`LENOVO 21L4S00P00` vollständig bestätigt. Nach „Sync + Start“ lief die
Installation als `SYSTEM`; `pnputil` erkannte 156 Pakete und fügte 143 hinzu.
Der einmalige Batch wurde entfernt. Nach dem angeforderten Neustart beendete
sich der weiterhin vorhandene Startup-Task ohne erneuten `pnputil`-Lauf mit
`LastTaskResult : 0`.

Im vorbereiteten Golden Image:

```powershell
Get-ScheduledTask -TaskName LINBO-Patchless-Driver-Install
Get-Content C:\ProgramData\LINBO-Patchless\startup-task-ready
icacls C:\Drivers
```

Nach Sync und erstem Windows-Start auf einem Testclient:

```powershell
$task = Get-ScheduledTask -TaskName LINBO-Patchless-Driver-Install
$task | Select-Object State
$task.Principal | Format-List UserId, RunLevel
$task.Actions | Format-List Execute, Arguments
Get-ScheduledTaskInfo -TaskName LINBO-Patchless-Driver-Install |
    Format-List LastRunTime, LastTaskResult

icacls C:\Drivers
if (Test-Path C:\Drivers\LINBO\pnputil-install.cmd) {
    icacls C:\Drivers\LINBO\pnputil-install.cmd
}
Get-Content C:\ProgramData\LINBO-Patchless\driver-install.log
pnputil /enum-drivers
```

Der Runner beendet sich bei einer unsicheren Eigentümer-/ACL-Situation mit
Code `5`, noch bevor der Batch und damit das Windows-Treiberlog gestartet wird.
In diesem Fall sind `LastTaskResult`, `icacls` und das LINBO-Log die
entscheidenden Diagnosen. Zusätzlich Gerätemanager und Treiberbestand prüfen.
Erst danach sollte das Profil auf weitere Geräte oder Räume ausgerollt werden.
