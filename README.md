# LINBO Patchless

Automatische, modellspezifische Windows-Treiberintegration für
[linuxmuster.net](https://linuxmuster.net/) und `linuxmuster-linbo7` – ohne
Änderung am LINBO-Kern.

Das Projekt nutzt den nativen `<image>.driverpostsync`-Hook von LINBO. Beim
Sync lädt der Client nur die dem Image zugeordneten Treiberprofile, gleicht
Hersteller und Modell mit der lokalen DMI-Information ab und kopiert passende
Treiber nach `C:\Drivers\LINBO`. Beim nächsten Windows-Start installiert
ein einmalig im Golden Image vorbereiteter Scheduled Task alle gefundenen
INF-Treiber mit `pnputil` als `SYSTEM`.

> Das Projekt ist noch jung. Vor dem Einsatz in produktiven Schulen sollten
> Backup, Testimage und ein gestufter Rollout eingeplant werden.

## Funktionsumfang

- vorhandene LINBO-Inventare aus
  `/var/log/linuxmuster/linbo/<hostname>_hwinfo.gz` als primäre Hardwarequelle
- DMI-, PCI- und USB-Erkennung samt Windows-Hardware-IDs
- optionaler Live-SSH-Scan mit Zielnetz-Allowlist und gepinntem LINBO-Hostkey
- Treiberprofile mit `match.conf`, Datei-Upload und ZIP-/7z-/EXE-Extraktion
- Image-Zuweisung und automatische, atomische `.driverpostsync`-Generierung
- persistenter SYSTEM-Startup-Task mit protokolliertem, wiederholbarem Installer
- Bereinigung alter Client-Caches, Treiberziele und alter `RunOnce`-Einträge
- API-Key-geschützte REST-API und vollständige Weboberfläche
- gehärteter systemd-Dienst, Readiness-/Liveness-Checks, strukturierte Logs
- Unit-/API-Tests und GitHub-Actions-CI

## Ablauf

```text
LINBO-Client -> *_hwinfo.gz auf Server -> Treiberprofil -> Image-Zuweisung
      -> <image>.driverpostsync -> LINBO-Sync -> DMI-Match -> Windows pnputil
```

Das Serverinventar wird von LINBO automatisch erzeugt, wenn im Client-Cache
noch kein `hwinfo.gz` liegt. Deshalb zeigt die Oberfläche Alter und
„veraltet“-Status an. Live-SSH ist ein bewusster Fallback, nicht mehr der
Standardweg.

## Was „patchless“ konkret bedeutet

Die Treiber müssen nicht mehr von Hand in jedem Windows-System und auch nicht
vorab im Golden Image installiert werden. Ein vorbereitetes Golden Image kann
auf unterschiedliche Hardware ausgerollt werden; LINBO legt beim Sync nur die
für das jeweilige Modell passenden Pakete in das offline gemountete Windows.
Windows übernimmt sie beim nächsten Start automatisch in den Driver Store und
bindet passende Geräte ein.

| Phase | Häufigkeit | Aufgabe |
|---|---|---|
| Golden Image vorbereiten | einmal pro Windows-Image | Das PowerShell-Skript registriert und schützt den SYSTEM-Startup-Task. Es installiert noch keinen Gerätetreiber. |
| Profil verwalten | bei neuen oder aktualisierten Treibern | Paket in der Weboberfläche ablegen und einem Image zuweisen. |
| LINBO-Sync | pro Client/Rollout | DMI-Profil auswählen und Treiber samt Installer nach `C:\Drivers\LINBO` kopieren. |
| Windows-Start | automatisch | Der vorbereitete Task ruft `pnputil` als `SYSTEM` auf; eine Benutzeranmeldung ist nicht nötig. |

Das funktioniert für normale, zum Gerät und zur Windows-Version passende,
signierte INF-/Plug-and-Play-Treiber. Ein Hersteller-EXE kann als Archivquelle
dienen, muss aber tatsächlich INF-Dateien enthalten; dessen Setup-Programm,
Zusatzsoftware, Firmware-Updater oder Lizenzdialoge werden nicht ausgeführt.
Windows muss außerdem bereits ohne das neue Paket bis zum Task Scheduler
starten können. Bootkritische Storage-Treiber bleiben daher ein eigener
Offline-DISM- bzw. Golden-Image-Fall.

Warum der einmalige Windows-Schritt notwendig ist und welche Grenzen gelten,
beschreibt [docs/WINDOWS-DRIVER-FLOW.md](docs/WINDOWS-DRIVER-FLOW.md).

## Kompatibilität

- `linuxmuster-linbo7 >= 4.3.33-0` stellt den nativen Hook bereit; serverseitig
  geprüft ist derzeit LINBO/linuxmuster 7.4.5
- Node.js 20 oder neuer
- Ubuntu 26.04 für den Host-Installer
- 7-Zip 25.01 oder neuer für 7z-/EXE-Pakete; ZIP wird intern verarbeitet

Ältere LINBO-Versionen gelten bis zur realen Testmatrix als experimentell. Der
Installer warnt entsprechend, statt diese Kombination still als geprüft
auszugeben. Auch für 7.4.5 steht der vollständige End-to-End-Nachweis mit
echtem Windows-Start, NTFS-ACLs und `pnputil` noch aus. Ubuntu 22.04/24.04
werden derzeit nicht angeboten, weil ihre Standardpakete keine hinreichend
neue 7-Zip-Version bereitstellen.

Der reale Pfad und Hook-Ablauf wurden read-only gegen einen frischen
linuxmuster-/LINBO-7.4.5-Server auf Ubuntu 26.04 geprüft. Verwendet wird:

```text
/srv/linbo/images/<image>/<image>.driverpostsync
/srv/linbo/drivers/<profil>/
```

Ein Image wird nur angeboten, wenn `<image>.qcow2` im gleichnamigen
Verzeichnis existiert. Der Image-Basisname darf keinen Punkt enthalten, weil
LINBO Companion-Dateien sonst nicht verlässlich demselben Image zuordnet.
Die vollständigen Befunde stehen in
[docs/REFERENCE-SERVER.md](docs/REFERENCE-SERVER.md).

## Installation

Auf dem linuxmuster-Server:

```bash
sudo ./install.sh
```

Der Installer arbeitet idempotent und:

- installiert die benötigten Systempakete einschließlich `7zz`/`7z` und
  `innoextract`,
- installiert reproduzierbar aus `package-lock.json`,
- erstellt einen eigenen API-Key und einen eigenen Ed25519-Client-Key,
- übernimmt dessen Public Key mit `update-linbofs` in den LINBO-Client und
  verifiziert das Key-Material anschließend direkt in `/srv/linbo/linbofs64`,
- pinnt den gemeinsamen Ed25519-Dropbear-Hostkey der LINBO-Clients,
- richtet Rechte, ACLs und den systemd-Dienst ein,
- prüft abschließend `/health`.

Der API-Key wird absichtlich nicht ausgegeben. Er liegt in:

```text
/etc/linbo-patchless/api-key
```

Der Dienst lauscht sicherheitsbewusst nur auf `http://127.0.0.1:3001/`. Für
einen einzelnen Administrationszugriff genügt ein SSH-Tunnel:

```bash
ssh -L 3001:127.0.0.1:3001 root@<server>
```

Danach ist die Oberfläche lokal unter `http://127.0.0.1:3001/` erreichbar. Für
den dauerhaften Mehrbenutzerbetrieb ist ein HTTPS-Reverse-Proxy vorgesehen;
eine gehärtete Vorlage steht in
[docs/REVERSE-PROXY.md](docs/REVERSE-PROXY.md). Der Installer migriert den
früheren impliziten Wildcard-Bind `0.0.0.0` auf localhost. Eine erneute
Klartextfreigabe erfordert die bewusste Bestätigung
`PATCHLESS_ALLOW_PLAINTEXT_REMOTE=true` und wird nicht empfohlen.

## Bedienung

### Windows-Golden-Image einmalig vorbereiten

Vollautomatische Installation ohne Benutzeranmeldung funktioniert erst, wenn
der persistente SYSTEM-Task im Windows-Golden-Image registriert wurde. Das
Skript steht im Repository als
[Install-LinboPatchlessTask.ps1](windows/Install-LinboPatchlessTask.ps1) und
außerdem ohne Repository-Zugriff in der Weboberfläche bzw. unter
`/downloads/Install-LinboPatchlessTask.ps1` bereit. Es wird einmal in einer
**als Administrator gestarteten Windows PowerShell** ausgeführt:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\Install-LinboPatchlessTask.ps1

Get-ScheduledTask -TaskName LINBO-Patchless-Driver-Install
Get-Content C:\ProgramData\LINBO-Patchless\startup-task-ready
icacls C:\Drivers
```

Erst danach die Installation in das LINBO-Image übernehmen. Das Skript:

- installiert selbst **keine** Gerätetreiber und muss nicht für jedes
  Treiberpaket oder jeden Client erneut ausgeführt werden,
- registriert einen persistenten `AtStartup`-Task als `SYSTEM` mit höchster
  Ausführungsstufe,
- schützt Runner und `C:\Drivers` so, dass normale Benutzer den später als
  SYSTEM ausgeführten Batch nicht verändern können,
- verifiziert Trigger, Principal, Enabled-State und Action,
- schreibt erst nach erfolgreicher Prüfung den Marker
  `C:\ProgramData\LINBO-Patchless\startup-task-ready`.

Neue Treiber werden danach nur noch serverseitig bereitgestellt und einem
Image zugewiesen. Nach LINBO-Sync und Windows-Start verarbeitet derselbe Task
die jeweils mitgelieferten INF-Dateien. Das Bootstrap-Skript muss nur erneut
ausgeführt werden, wenn der Task entfernt, beschädigt oder durch eine neuere
Projektversion bewusst aktualisiert wurde; es ist idempotent und kann zur
Reparatur erneut laufen.

Der LINBO-Hook vertraut nur auf die Kombination aus registrierter Taskdatei und
exaktem Projektmarker. Fehlt eines davon, bleibt aus Kompatibilitätsgründen ein
`!LinboDriverInstall`-RunOnce-Fallback aktiv. Dieser wird erst bei der Anmeldung
eines Administrators ausgeführt und ist deshalb **kein unbeaufsichtigter
Automatikpfad**. Die Offline-Prüfung kann nicht erkennen, ob ein zuvor korrekt
registrierter Task später in Windows deaktiviert oder verändert wurde. Der
Taskstatus muss deshalb beim Testrollout erneut kontrolliert werden.

### Treiber verwalten

1. API-Key in der Weboberfläche eingeben.
2. „Neues Profil“ wählen und einen vorhandenen LINBO-Inventareintrag auswählen.
3. Treiberpaket hochladen oder entpacken.
4. `match.conf` prüfen und bei Bedarf mehrere `product`-Zeilen ergänzen.
5. Das Profil einem Windows-Image zuweisen.
6. Einen Testclient synchronisieren und anschließend Windows starten.
7. Clientlog unter `/cache/linbo-driverpostsync.log`, persistentes Windows-Log
   unter `C:\ProgramData\LINBO-Patchless\driver-install.log` und den
   Gerätemanager prüfen.

Beispiel für `match.conf`:

```ini
[match]
vendor = Dell Inc.
product = Latitude 5520
product = Latitude 5530
```

`vendor` ist verpflichtend und wird einschließlich Groß-/Kleinschreibung exakt
verglichen; nur `vendor = *` trifft alle Hersteller. Fehlt eine `product`-Zeile
oder lautet sie `product = *`, trifft das Profil alle Produkte des gewählten
Herstellers. Andere `product`-Werte werden einschließlich
Groß-/Kleinschreibung als Teilstring des DMI-Produktnamens verglichen. Ein
fehlender `[match]`-Abschnitt, ein vertippter Schlüssel oder ein leerer Vendor
wird abgelehnt bzw. auf dem Client sicher übersprungen.

## Wichtige API-Endpunkte

Alle `/api/*`-Routen benötigen `X-API-Key: <key>`.

| Methode | Pfad | Zweck |
|---|---|---|
| `GET` | `/health/live` | reine Prozess-Liveness |
| `GET` | `/health` | Readiness mit Pfad-, qcow2-Verzeichnis-, Key- und SSH-Prüfung |
| `GET` | `/api/v1/drivers/hwinfo/server` | vorhandene LINBO-Serverinventare |
| `GET` | `/api/v1/drivers/hwinfo/server?details=true` | Inventare einschließlich PCI-/USB-Details |
| `POST` | `/api/v1/drivers/create-profile-from-inventory` | Profil aus `{ "hostname": "..." }` |
| `POST` | `/api/v1/drivers/create-profile` | Live-SSH-Fallback aus `{ "hostIp": "..." }` |
| `GET` | `/api/v1/drivers/profiles` | Profile auflisten |
| `GET/DELETE` | `/api/v1/drivers/profiles/:name` | Profil lesen/löschen |
| `GET/PUT` | `/api/v1/drivers/profiles/:name/match-conf` | Matching lesen/ändern |
| `GET/DELETE` | `/api/v1/drivers/profiles/:name/files` | Dateien auflisten/löschen |
| `POST` | `/api/v1/drivers/profiles/:name/upload` | einzelne Datei hochladen |
| `POST` | `/api/v1/drivers/profiles/:name/extract` | ZIP, 7z oder EXE sicher entpacken |
| `PUT/DELETE` | `/api/v1/drivers/profiles/:name/image` | Image zuweisen/entfernen |
| `GET` | `/api/v1/drivers/available-images` | gültige LINBO-Images auflisten |

Beispiel:

```bash
KEY="$(sudo cat /etc/linbo-patchless/api-key)"
curl -H "X-API-Key: $KEY" \
  http://127.0.0.1:3001/api/v1/drivers/hwinfo/server
```

## Konfiguration

Produktive Einstellungen liegen in `/etc/linbo-patchless/env`; eine vollständige
Vorlage steht in [.env.example](.env.example).

Besonders wichtig:

| Variable | Standard/Zweck |
|---|---|
| `PATCHLESS_HOST` | `127.0.0.1`; Zugriff per Tunnel oder HTTPS-Proxy |
| `PATCHLESS_ALLOW_PLAINTEXT_REMOTE` | ausdrückliche Installer-Bestätigung für einen unsicheren Remote-Bind |
| `DRIVERS_BASE` | `/srv/linbo/drivers` |
| `LINBO_DIR` | `/srv/linbo` |
| `LINBO_HWINFO_DIR` | `/var/log/linuxmuster/linbo` |
| `LINBO_DEVICES_CSV` | Sophomorix-Hostzuordnung |
| `HWINFO_STALE_HOURS` | Inventaralter bis Warnung, Standard 168 |
| `SSH_ALLOWED_CIDRS` | erlaubte Zielnetze für privilegierte Live-Scans |
| `SSH_STRICT_HOST_KEY` | standardmäßig strikt; Installer setzt Fingerprint |
| `SEVEN_ZIP_BIN` | automatisch erkanntes `7zz` oder `7z`, mindestens 25.01 |

## Betrieb und Diagnose

```bash
systemctl status linbo-patchless
journalctl -u linbo-patchless -f
curl -fsS http://127.0.0.1:3001/health
```

Die Image-Verzeichnisse behalten ihre linuxmuster-Eigentümer. Der Dienst erhält
auf vorhandenen Image-Verzeichnissen benannte ACLs zum atomischen Ersetzen der
Hookdateien sowie eine vererbte ACL am Image-Root. Wird ein neues Verzeichnis
mit Modus `0755` angelegt, kann dessen ACL-Maske das vererbte Schreibrecht jedoch
auf `r-x` begrenzen. `/health` prüft deshalb jedes gültige qcow2-Verzeichnis und
wird in diesem Fall `degraded`; anschließend den Installer erneut ausführen.
Auch Restore oder Austausch von `/srv/linbo/images` kann ACL-Metadaten entfernen.

Profil- und Image-Mutationen werden prozessintern serialisiert. Schlägt das
atomische Publizieren eines Hooks fehl, werden `image.conf` bzw. ein zum Löschen
vorgemerktes Profil zurückgerollt. Beim Dienststart werden vorhandene
Zuweisungen und bereits publizierte Hooks neu abgeglichen; verwaiste Hooks
werden als Cleanup-Tombstone erhalten. Unterbrochene Archivtransaktionen und
Profil-Löschungen werden über private Workspaces bzw. Commit-Journale
kontrolliert wiederhergestellt oder abgeschlossen.

Auf dem Client wird jedes Profil zunächst in ein Staging-Verzeichnis geladen
und erst nach erfolgreichem `rsync` atomisch aktiviert. Bei einem Netzfehler
bleibt der letzte vollständige Cache erhalten. Der Hook beendet sich zudem vor
jedem Cache-, Registry- oder Zielzugriff, wenn unter `/mnt` kein Windows-System
erkannt wird.

Der Task kann nur Treiber installieren, nachdem Windows bereits bis zum
Systemstart gelangt ist. Bootkritische Storage-/Massenspeichertreiber, ohne die
Windows nicht startet, benötigen weiterhin ein vorbereitetes Image oder einen
zukünftigen Offline-DISM-Workflow; sie sind kein geeigneter Patchless-Fall.

Der Container in `docker-compose.yml` bindet Port 3001 standardmäßig nur an
`127.0.0.1` und ist für Entwicklung und API-Tests gedacht.
Er ersetzt keine Installation auf dem linuxmuster-Server, solange die realen
LINBO-Pfade, Inventare und Schlüssel nicht gezielt eingebunden werden.

## Entwicklung

```bash
npm ci
npm test
docker compose config
docker compose up --build
```

Details zu Sicherheitsgrenzen stehen in [SECURITY.md](SECURITY.md), priorisierte
Weiterentwicklungen in [docs/ROADMAP.md](docs/ROADMAP.md).

## Lizenz

[GNU General Public License v3.0 only](LICENSE)
