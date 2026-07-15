# Sicherheit

## Geltungsbereich

Dieses Dokument beschreibt den nativen Upstream-Integrationsstand in
`linuxmuster-tools` und `linuxmuster-api`. Der Branch startet keinen eigenen
HTTP-Dienst, öffnet keinen zusätzlichen Port und führt keine eigene
Benutzerdatenbank oder Patchless-API-Schlüssel.

Die frühere Standalone-Ausgabe ist nur noch eine
[historische Referenz](https://github.com/amolani/linbo-patchless/tree/v1.1.1)
und gehört nicht zum hier beschriebenen Laufzeitmodell.

## Schwachstellen melden

Bitte keine ausnutzbaren Details, realen Schullogs oder Zugangsdaten in einem
öffentlichen Issue veröffentlichen. Nutze nach Möglichkeit eine private
[GitHub Security Advisory](https://github.com/amolani/linbo-patchless/security/advisories/new).

Eine Meldung sollte betroffenen Commit, Voraussetzungen,
Reproduktionsschritte, Auswirkung und – falls möglich – einen minimalen
Proof-of-Concept ohne personenbezogene oder produktive Daten enthalten.

## Vertrauensmodell

```text
globaler linuxmuster-Administrator
              │ bestehende API-Authentifizierung
              ▼
linuxmuster-api + RoleChecker("G")
              │ Methodenaufruf
              ▼
LinboDriverManager
      │                         │
      ▼                         ▼
/srv/linbo/drivers       Image-Verzeichnis + Hook
      │                         │
      └──────── LINBO/rsync ────┘
                    │
                    ▼
       offline gemountetes Windows
                    │
                    ▼
        geschützter SYSTEM-Task
```

Das Modell vertraut dem linuxmuster-Server, dessen globalen Administratoren,
dem Paketcode aus `linuxmuster-tools` und dem LINBO-Client. Ein kompromittierter
Serveradministrator kann ohnehin Images, Bootumgebung und Clientdaten ändern;
die Treiberverwaltung erweitert diese bestehende Vertrauensstellung nicht um
eine zweite Remote-Schnittstelle.

## Authentifizierung und Autorisierung

Alle implementierten HTTP-Routen verwenden die vorhandenen Mechanismen von
`linuxmuster-api`:

- den dort authentifizierten `AuthenticatedUser`;
- `RoleChecker("G")` für globale Administratoren;
- den bereits konfigurierten API-Listener und dessen bestehende
  Transportabsicherung.

Es gibt keinen zusätzlichen Patchless-API-Key. Die native API darf nicht unter
Umgehung der regulären linuxmuster-Authentifizierung eingebunden werden.
Insbesondere darf ein Reverse-Proxy die Authentifizierungsheader nicht selbst
erfinden oder ungeprüft von extern weiterreichen.

`LinboDriverManager` selbst ist eine lokale Python-Fassade und besitzt bewusst
keine Benutzerprüfung. Direkte CLI-, Worker- oder WebUI-Aufrufer müssen daher
bereits in einem vertrauenswürdigen administrativen Kontext laufen. Eine
zukünftige Delegation an Schuladministratoren erfordert ein ausdrücklich
definiertes Mandanten- und Eigentumsmodell; bis dahin bleibt der Zugriff globalen
Administratoren vorbehalten.

## Dateisystemgrenzen auf dem Server

Der Manager verarbeitet standardmäßig folgende Pfade:

```text
/srv/linbo/drivers
/srv/linbo/images/<image>/<image>.driverpostsync
/var/log/linuxmuster/linbo/<hostname>_hwinfo.gz
/etc/linuxmuster/sophomorix/default-school/devices.csv
```

Der ausführende Upstream-Dienst benötigt nur die dafür erforderlichen Rechte:

- Inventar und `devices.csv` lesen;
- Profile unter `/srv/linbo/drivers` verwalten;
- ausschließlich die verwalteten Companion-Hooks in gültigen
  Image-Verzeichnissen ersetzen.

Pauschale Schreibrechte auf weitere Serverbereiche sind nicht erforderlich.
Die konkrete Benutzer-/Gruppen- und Paketkonfiguration muss im jeweiligen
Upstream-PR festgelegt und auf dem Zielsystem getestet werden. Profilverzeichnisse
müssen zugleich für das read-only-rsync-Modul des LINBO-Clients les- und
traversierbar sein, ohne normalen Benutzern Schreibrechte zu geben.

Die Implementierung validiert Profil- und Imagenamen, lehnt Symlinkziele ab,
begrenzt gelesene Steuerdateien und verwendet atomare Ersetzung sowie einen
prozessübergreifenden Lock. Diese Maßnahmen schützen vor versehentlichen
Pfadwechseln und konkurrierenden nativen Schreibern, ersetzen aber keine
korrekten Unix-Rechte und keine Sicherung des Imagebaums.

Vor einer Migration oder einem umfassenden Reconcile sind mindestens
`/srv/linbo/drivers` und bestehende `.driverpostsync`-Dateien zu sichern.

## Hook-Eigentum und Transaktionen

`<image>.driverpostsync` ist ausführbarer Code im LINBO-Syncpfad. Der native
Publisher versieht eigene Hooks mit einer eindeutigen `Managed-By`-Kennung und
verweigert das Überschreiben eines fremden Hooks oder Symlinks. Auch die
Bereinigung der letzten Zuweisung erfolgt über einen kontrollierten Tombstone,
weil eine bereits im Clientcache liegende Companion-Datei nicht zuverlässig
durch bloßes Löschen auf dem Server verschwindet.

Für ein Image existiert nur ein Companion-Dateiname. Wenn eine andere Funktion
diesen bereits verwendet, darf die Schutzprüfung nicht deaktiviert werden.
Stattdessen braucht es vor dem Merge eine gemeinsame, überprüfbare
Hook-Komposition oder eine eindeutige Ownership-Entscheidung in
`linuxmuster-linbo7`.

Profilzuweisung, `image.conf` und betroffene Hooks werden als eine
Transaktion behandelt. Bei Fehlern versucht der Manager den vorherigen Zustand
wiederherzustellen und meldet auch fehlgeschlagene Rollbacks. Solche Fehler
sind administrativ zu untersuchen; ein blinder erneuter Reconcile kann einen
vorhandenen Konflikt nicht sicher lösen.

Die frühere Standalone-Anwendung und der native Manager dürfen niemals
gleichzeitig als Writer aktiv sein. Ihr Locking ist nicht miteinander
koordiniert.

## Matchregeln und Inventardaten

Eine gültige kanonische `match.conf` erlaubt ausschließlich:

```ini
[match]
vendor = HERSTELLER
product = MODELL_A
product = MODELL_B
```

Fehlender Abschnitt, unbekannte Schlüssel, mehrere Hersteller, leere Werte,
mehrdeutige Mischformate und überschrittene Größenlimits führen zu einem
geschlossenen Fehler. Lesbare ältere Aliase werden nur serverseitig akzeptiert
und unter Lock in das kanonische Format migriert, bevor ein Hook veröffentlicht
wird. Der Clientparser bleibt kanonisch und kann deshalb keine erfolgreiche,
aber wirkungslose Legacy-Zuweisung vortäuschen.

DMI-Matching ist eine Auswahlregel, keine kryptografische Identität. Falsche
Firmwaredaten oder zu breite Produktmuster können einem Client ein unpassendes
Paket zuordnen. Jede neue Hardwareklasse und jede Regeländerung benötigt daher
einen Testclient und einen gestuften Rollout. Ein zukünftiger Abgleich der
INF-Hardware-IDs kann diese Grenze weiter reduzieren.

Inventare enthalten DMI-, PCI- und USB-Kennungen sowie optionale Hostmetadaten.
API-, Journal- und Backupzugriffe darauf sind wie andere
linuxmuster-Inventardaten zu schützen. Reale Inventare, Seriennummern, MACs und
vollständige Schullogs gehören nicht in Issues, Testfixtures oder Commits.

## Treiberpayload und Windows-SYSTEM-Grenze

Der Server stellt die ausgewählten Dateien dem LINBO-Client bereit. Der Hook
kopiert sie in ein offline gemountetes Windows und erzeugt
`C:\Drivers\LINBO\pnputil-install.cmd`. Beim nächsten Windows-Start führt der
vorbereitete Scheduled Task diesen festen Pfad als `SYSTEM` aus. Damit gehören
Profilpayload, Hook und Golden-Image-Bootstrap zu einer gemeinsamen hohen
Vertrauenszone.

Das Golden Image muss einmalig einen verifizierten Task
`LINBO-Patchless-Driver-Install`, den exakten Readiness-Marker und geschützte
ACLs enthalten. Der Bootstrap beschränkt `C:\Drivers` und
`C:\ProgramData\LINBO-Patchless` auf SYSTEM und lokale Administratoren. Sein
Runner prüft Eigentümer und Allow-Regeln erneut und bricht bei einer unsicheren
ACL vor dem Batchstart ab.

Nach einem echten Restore/Sync sind mindestens zu prüfen:

```powershell
Get-ScheduledTask -TaskName LINBO-Patchless-Driver-Install
Get-ScheduledTaskInfo -TaskName LINBO-Patchless-Driver-Install
icacls C:\Drivers
Get-Content C:\ProgramData\LINBO-Patchless\driver-install.log
```

Nur vertrauenswürdige, zur Windows-Version und Architektur passende,
herstellerseitig signierte INF-Treiber sollen bereitgestellt werden. Eine
gültige Signatur beweist nicht, dass ein Paket für die eigene Umgebung
geeignet ist. Hersteller-Setup-Programme, Firmware-Updater und Zusatzsoftware
sind nicht Teil dieses Flusses und dürfen nicht automatisch als SYSTEM
ausgeführt werden.

Der Startup-Task kann keine bootkritischen Storage-Treiber nachreichen, wenn
Windows ohne sie den Task Scheduler nicht erreicht. Solche Treiber benötigen
einen getrennten, besonders geprüften Offline-DISM- oder Golden-Image-Prozess.

Der permanente Task startet bei jedem Boot, führt `pnputil` aber nur aus, wenn
der einmalige Batch vorhanden ist. Ein erfolgreicher oder terminal
idempotenter Lauf entfernt den Batch; unbekannte Fehler lassen ihn für eine
kontrollierte Wiederholung bestehen. Taskresultat, Windows-Log und
`/cache/linbo-driverpostsync.log` sind gemeinsam auszuwerten.

## Nicht implementierte Angriffsflächen

Archiv-Upload, Extraktion, persistente Jobs und eine native WebUI sind in diesem
Branch noch nicht implementiert. Sie dürfen nicht als einfacher FastAPI-
Background-Task oder durch das ungeprüfte Ausführen eines Hersteller-Setups
ergänzt werden. Der spätere Entwurf benötigt unter anderem:

- feste Upload-, Entpack-, Datei- und Speicherlimits;
- Schutz gegen Traversal, Symlinks, Hardlinks und Archivbomben;
- atomische Aktivierung und Recovery nach Prozess- oder Serverabbruch;
- dauerhafte Jobzustände statt ausschließlich prozesslokaler Tasks;
- eine schmale Berechtigungsgrenze zwischen Upload/Extraktion und Hook-Writer.

Bis diese Schicht upstream umgesetzt und geprüft ist, dürfen Treiberpayloads
nur über einen kontrollierten administrativen Serverprozess bereitgestellt
werden.

## Betriebs- und Reviewregeln

- Änderungen an Matching, Hook-Rendering oder Windows-Runner benötigen Tests
  der Fehler- und Rollbackpfade.
- Ein Reconcile wird zuerst auf einer Sicherung bzw. einem Stagingsystem und
  danach mit genau einem entbehrlichen Client geprüft.
- Eine Zuweisung gilt erst nach `Sync + Start`, Windows-Log und Gerätemanager
  als bestätigt.
- Direkte manuelle Änderungen an einem verwalteten Hook können beim nächsten
  Reconcile ersetzt werden und gehören deshalb entweder in den Generator oder
  in einen offiziell definierten Kompositionspunkt.
- Secrets, private Schlüssel, Tokens und produktive Daten dürfen weder in
  Profilpayloads noch in Repository, Logs oder Diagnoseanhänge gelangen.
