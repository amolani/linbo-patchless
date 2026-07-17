# Windows-Treiberfluss der Native-Portierung

## Zielbild und aktueller Status

Die Portierung trennt die Treiberbereitstellung vom Golden Image. Das Image
enthält einmalig nur den vertrauenswürdigen Windows-Startup-Task mit Runner,
Marker und geschützten Verzeichnissen. Die eigentlichen Treiber liegen unter
`/srv/linbo/drivers` auf dem linuxmuster-Server, werden anhand des Clientmodells
ausgewählt und erst beim LINBO-Sync in die konkrete Windows-Installation
kopiert.

Damit entfällt die manuelle Treiberinstallation pro Gerät und die Pflege eines
eigenen Golden Images für jedes Hardwaremodell. Beliebig viele
Hardwareprofile können demselben Image zugeordnet werden; jeder Client wählt
anhand seiner eigenen DMI-Werte.

Der aktuelle Native-Overlay implementiert in `linuxmuster-tools` Inventar,
Profil- und Matchverwaltung, Image-Zuordnung sowie transaktionale
`.driverpostsync`-Erzeugung. `linuxmuster-api` stellt dafür dünne,
authentifizierte Routen bereit. Archivimport, Hintergrundjobs und die native
WebUI sind noch nicht Teil dieses Stands. Die künftige WebUI delegiert aus
autorisierten Ajenti-Handlern direkt an `LinboDriverManager`, nicht durch die
API. Bis eine Importfunktion hinzukommt,
muss eine vorbereitete, signierte INF-Payload kontrolliert in das Profil auf
dem Server gelegt werden.

Die Native-Portierung wurde inzwischen auf dem zurückgesetzten Referenzserver
als reversibler Overlay in die vorhandenen Tools-/API-Paketpfade transplantiert.
Manager, Authentifizierung, Inventar, Profil-CRUD und der vollständige
Hook-Lebenszyklus in einem isolierten Dateibaum sind bestätigt. Der historische
End-to-End-Lauf mit v1.1.1 validiert den früheren kompatiblen Windows-
Datenvertrag; der aktuelle Standalone-Pilot ist `v1.1.2+lm73.1`. Ein erneuter
realer `Sync + Start` mit echter Payload und Image-Zuweisung bleibt Teil der
nativen Abnahme.

Der Referenzserver-Smoke lief noch auf Tools 7.4.6/API 7.4.3 und einem früheren
Overlay-Commit. Der heutige Phase-0-Stand muss zusätzlich frisch gegen Tools
7.4.9 (`935c40f`) und API 7.4.5 (`3d5583d`) transplantiert und paketiert werden.
Lokal ist der Hook nicht nur syntaktisch geprüft: Er wird unter `/bin/sh` mit
Mock-rsync/DMI für das kanonische und das Legacy-Task-/Markerpaar ausgeführt.
Der aktuelle Gesamtstand umfasst 112 Tools-, 52 API- und sechs Windows-Tests
(170), einschließlich eines zusätzlichen Legacy-Wrappertests.

## Warum Windows einmal vorbereitet werden muss

LINBO kann Dateien in ein offline gemountetes Windows kopieren, aber nicht den
laufenden Windows-Plug-and-Play-Dienst ersetzen. Das sichere Hinzufügen zum
Windows Driver Store und das Binden an vorhandene Geräte übernimmt das native
Windows-Werkzeug `pnputil`.

Dafür wird
[Install-LinboDriverTask.ps1](../windows/Install-LinboDriverTask.ps1)
einmal mit Administratorrechten im Golden Image ausgeführt. Das Skript
installiert keinen Gerätetreiber. Es schafft nur den kontrollierten
Ausführungspfad:

- persistenter Task `LINBO-Driver-Install`, Trigger `AtStartup`
- Ausführung als `SYSTEM` mit höchster Ausführungsstufe
- fest hinterlegter, nur von SYSTEM und Administratoren änderbarer Runner
- geschützte Verzeichnisse `C:\Drivers` und
  `C:\ProgramData\LINBO\Drivers`
- Projektmarker `startup-task-ready` mit dem Wert
  `LINBO SYSTEM driver startup task v1` erst nach erfolgreicher Taskprüfung

Diese Registrierung muss im laufenden Windows erfolgen und anschließend in
das LINBO-Image übernommen werden. Danach ist weder eine Benutzeranmeldung
noch ein erneuter manueller Windows-Schritt für jedes Treiberpaket nötig.

`Install-LinboPatchlessTask.ps1` bleibt nur als Wrapper für bestehende
Abläufe. Der kanonische Installer entfernt nach erfolgreicher Einrichtung den
alten Task/Marker; vorhandene Golden Images mit den Legacy-Namen werden vom
Hook weiterhin lesend erkannt.

Der LINBO-Hook kann im offline gemounteten Windows nur Taskdatei und exakten
Projektmarker sehen. Er kann nicht prüfen, ob der Task später in Windows
deaktiviert oder verändert wurde. Das Bootstrap-Skript verifiziert die
Registrierung zum Erstellungszeitpunkt; der reale Testrollout muss ihren
Zustand erneut kontrollieren.

## Zuständigkeiten

```text
linuxmuster-api
    authentifiziert Administratoren und validiert HTTP-Eingaben
        |
        v
LinboDriverManager in linuxmuster-tools
    verwaltet Profile und Image-Zuordnungen
    erzeugt <image>.driverpostsync atomisch
        |
        v
/srv/linbo/drivers und /srv/linbo/images
        |
        v
LINBO Sync + Start
    gleicht DMI ab und kopiert nur passende Treiber
        |
        v
Windows SYSTEM-Task
    führt den einmaligen pnputil-Batch aus
```

Die `.driverpostsync`-Datei wird somit von der Fachlogik in
`linuxmuster-tools` erzeugt. Die API schreibt den Hook nicht selbst, sondern
delegiert Zuweisung und Reconciliation an `LinboDriverManager`.

Transport und Ausführung dieses Hooks sind seit dem gemergten
[`linuxmuster-linbo7`-PR #149](https://github.com/linuxmuster/linuxmuster-linbo7/pull/149)
bereits vorhanden.

## Automatischer Ablauf

1. LINBO legt sein Hardwareinventar unter
   `/var/log/linuxmuster/linbo/<hostname>_hwinfo.gz` auf dem Server ab.
2. Ein Administrator erstellt daraus ein DMI-basiertes Treiberprofil und legt
   eine vorbereitete, signierte INF-Payload darin ab.
3. Mehrere Hardwareprofile dürfen demselben Image zugewiesen werden. Jede
   Zuweisung lässt `LinboDriverManager` den gemeinsamen
   `<image>.driverpostsync`-Hook atomisch aktualisieren.
4. Beim Sync mountet LINBO Windows unter `/mnt` und lädt zunächst
   ausschließlich die kleinen `match.conf`-Dateien der zugeordneten Profile.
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
fehlender Abschnitt oder ein leerer bzw. mehrfacher Hersteller machen das
Profil ungültig. Der Client überspringt ein solches Profil, statt eine
möglicherweise zu breite Treiberzuordnung anzunehmen. Kommentarzeilen mit `#`
oder `;` bleiben erlaubt.

Auch ein Hersteller ohne Produkt ist ungültig. Mindestens ein konkretes Modell
ist Pflicht; nur `product = *` bedeutet bewusst "alle Produkte dieses
Herstellers".

Die Diagnose bleibt über Neustarts hinweg unter
`C:\ProgramData\LINBO\Drivers\driver-install.log` erhalten. Der LINBO-Teil
protokolliert zusätzlich nach `/cache/linbo-driverpostsync.log`.

## Was automatisch funktioniert

- signierte INF-/Plug-and-Play-Treiber für die eingesetzte Windows-Version und
  Architektur
- Netzwerk-, Grafik-, Audio-, Chipsatz- und ähnliche Gerätetreiber, sofern
  Windows bereits starten kann
- mehrere INF-Dateien und Unterverzeichnisse innerhalb eines Profils
- ein Golden Image mit vielen DMI-basierten Hardwareprofilen
- selektiver Transfer nur der zu diesem Client passenden großen Profilordner
- Aktualisierungen durch Austausch der serverseitigen Payload und erneuten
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
- **Hersteller-Setup statt INF:** Der aktuelle Native-Stand importiert oder
  startet keine EXE-Pakete. Auch eine spätere Extraktionsschicht darf ein
  darin enthaltenes Hersteller-Setup nicht ungeprüft ausführen. Ohne
  extrahierbare INF-Datei gibt es nichts für `pnputil` zu installieren.
- **Zusatzanwendungen und Firmware:** Control Center, Tray-Tools, Dienste,
  Firmware-Updater, Lizenzdialoge und andere OEM-Software sind nicht Teil des
  INF-Treiberflusses.
- **Falsches DMI-Profil:** Das heutige Matching wählt Pakete nach Hersteller
  und Modell. Ein zukünftiger INF-/Hardware-ID-Abgleich soll Fehlzuordnungen
  noch früher erkennen; bis dahin gehört ein Testclient zum Rollout.
- **Fehlender SYSTEM-Task:** Der Kompatibilitätsfallback über `RunOnce` wird
  erst bei einer Administratoranmeldung ausgeführt und ist kein vollständig
  unbeaufsichtigter Pfad.

## Bestätigter Referenzlauf und offene Native-Abnahme

Der kompatible Datenvertrag wurde historisch auf linuxmuster/LINBO 7.4.5 mit
einem Windows-Client `LENOVO 21L4S00P00` und dem Referenzstand v1.1.1 vollständig
bestätigt. Nach „Sync + Start“ lief die Installation als `SYSTEM`; `pnputil`
erkannte 156 Pakete und fügte 143 hinzu. Der einmalige Batch wurde entfernt.
Nach dem angeforderten Neustart beendete sich der weiterhin vorhandene
Startup-Task ohne erneuten `pnputil`-Lauf mit `LastTaskResult : 0`.

Vor einem breiten Rollout der Native-Portierung sind zusätzlich erforderlich:

1. Tools- und API-Overlay in die vorgesehenen Upstream-Pakete transplantieren.
2. Profile und gerenderten Hook mit dem bekannten Referenzstand vergleichen.
3. Zuweisungen einmal über `LinboDriverManager` reconciliieren.
4. Auf einem entbehrlichen Client einen neuen `Sync + Start` ausführen.
5. Taskzustand, Treiberlog, Gerätemanager und erneuten Neustart kontrollieren.

Im vorbereiteten Golden Image:

```powershell
Get-ScheduledTask -TaskName LINBO-Driver-Install
Get-Content C:\ProgramData\LINBO\Drivers\startup-task-ready
icacls C:\Drivers
```

Nach Sync und erstem Windows-Start auf einem Testclient:

```powershell
$task = Get-ScheduledTask -TaskName LINBO-Driver-Install
$task | Select-Object State
$task.Principal | Format-List UserId, RunLevel
$task.Actions | Format-List Execute, Arguments
Get-ScheduledTaskInfo -TaskName LINBO-Driver-Install |
    Format-List LastRunTime, LastTaskResult

icacls C:\Drivers
if (Test-Path C:\Drivers\LINBO\pnputil-install.cmd) {
    icacls C:\Drivers\LINBO\pnputil-install.cmd
}
Get-Content C:\ProgramData\LINBO\Drivers\driver-install.log
pnputil /enum-drivers
```

Nur zur Diagnose eines noch nicht migrierten historischen Golden Images gelten
die Legacy-Befehle:

```powershell
Get-ScheduledTask -TaskName LINBO-Patchless-Driver-Install
Get-Content C:\ProgramData\LINBO-Patchless\startup-task-ready
Get-Content C:\ProgramData\LINBO-Patchless\driver-install.log
```

Der Runner beendet sich bei einer unsicheren Eigentümer-/ACL-Situation mit
Code `5`, noch bevor der Batch und damit das Windows-Treiberlog gestartet wird.
In diesem Fall sind `LastTaskResult`, `icacls` und das LINBO-Log die
entscheidenden Diagnosen. Erst nach einer erfolgreichen Native-Abnahme sollte
das Profil auf weitere Geräte oder Räume ausgerollt werden.
