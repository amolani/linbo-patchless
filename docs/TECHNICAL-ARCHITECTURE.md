# Technische Architektur, Ablauf und Upstream-Integrationsplan

> **Stand:** 16. Juli 2026
>
> **Dokumentierter Ist-Stand:** LINBO Patchless 1.1.2+lm73.1
>
> **Referenzsysteme:** linuxmuster.net 7.4/LINBO 7.4.5 auf Ubuntu 26.04
> sowie der Paketpfad für linuxmuster.net 7.3 auf Ubuntu 24.04
>
> **Zweck:** technische Grundlage für Review, Upstream-Abstimmung und
> aufeinander aufbauende Pull Requests in die linuxmuster-Repositories

Dieses Dokument erklärt den vollständigen Weg eines Treiberpakets: vom
LINBO-Inventar über das Hardwareprofil und den LINBO-Sync bis zur einmaligen
Installation durch Windows. Es trennt dabei strikt zwischen:

- **IST** – heute implementiert und auf dem Referenzsystem beziehungsweise im
  Windows-End-to-End-Lauf geprüft,
- **ZIEL** – empfohlene Integration in die offizielle linuxmuster-Architektur,
- **OPTION** – mögliche spätere Erweiterung, die heute noch nicht existiert.

Diese Trennung ist für Pull Requests wichtig. Ein PR sollte nicht gleichzeitig
den bewährten Datenpfad, eine neue API, die WebUI und eine neue
Windows-Provisionierung einführen. Kleine, prüfbare Verträge lassen sich
upstream wesentlich sauberer diskutieren und reviewen.

---

## 1. Das System in einem Bild

Die kürzeste korrekte Beschreibung lautet:

> Der Patchless-Dienst ist die **Verwaltungs- und Erzeugungsebene**. Er legt
> Profile, Treiberdateien und LINBO-Hooks unter `/srv/linbo` ab. Beim späteren
> Client-Sync läuft der Node-Dienst **nicht im Datenpfad**. LINBO lädt die
> Dateien über seinen vorhandenen rsync-Weg, wählt auf dem Client anhand der
> DMI-Daten die passenden Profile aus und legt deren INF-Dateien in das offline
> gemountete Windows. Beim nächsten Windows-Start übernimmt ein generischer,
> einmalig im Golden Image vorbereiteter SYSTEM-Task die INF-Dateien mit
> `pnputil` in den Windows Driver Store.

```mermaid
flowchart LR
    Admin["Administrator<br/>WebUI oder REST"]

    subgraph Server["linuxmuster-Server"]
        Service["LINBO Patchless<br/>Control Plane"]
        Inventory["LINBO-Inventare<br/>*_hwinfo.gz"]
        Profiles["/srv/linbo/drivers<br/>Profile und Payloads"]
        Images["/srv/linbo/images<br/>QCOW2 und driverpostsync"]
        Rsync["vorhandener LINBO-rsync-Dienst<br/>Read-only für Clients"]
    end

    subgraph ClientLinbo["Client in LINBO"]
        Sync["linbo_sync"]
        DMI["lokale DMI-Daten"]
        Select["Match prüfen und nur<br/>passende Payloads laden"]
        OfflineWin["Windows unter /mnt<br/>C:\\Drivers\\LINBO"]
    end

    subgraph ClientWindows["Client in Windows"]
        Task["persistenter SYSTEM-Task"]
        PnP["pnputil /add-driver /subdirs /install"]
        Store["Windows Driver Store<br/>und Gerätebindung"]
    end

    Admin --> Service
    Inventory --> Service
    Service --> Profiles
    Service --> Images
    Profiles --> Rsync
    Images --> Rsync
    Rsync --> Sync
    DMI --> Select
    Sync --> Select
    Select --> OfflineWin
    OfflineWin --> Task
    Task --> PnP
    PnP --> Store
```

### Die drei entscheidenden Grenzen

1. **Der Dienst verändert das QCOW2-Image nicht.** Er schreibt eine
   `<image>.driverpostsync`-Begleitdatei und verwaltet separate Treiberprofile.
2. **LINBO installiert keinen Windows-Treiber.** LINBO selektiert und kopiert
   Dateien in das offline gemountete Windows.
3. **Nur Windows kann den normalen Plug-and-Play-Abschluss zuverlässig
   durchführen.** Dafür läuft `pnputil` beim Systemstart mit SYSTEM-Rechten.

---

## 2. Was der Dienst macht – und was ausdrücklich nicht

| Bereich | Aufgabe des heutigen Dienstes | Kein Bestandteil des Dienstes |
|---|---|---|
| Inventar | vorhandene LINBO-Inventare aus `*_hwinfo.gz` und `devices.csv` auswerten | Clients live abfragen, in Sophomorix anlegen oder `devices.csv` ändern |
| Profile | DMI-Regeln, Treiberpayload und Image-Zuordnung verwalten | feste Liste von 400 einzelnen Hosts pflegen |
| Pakete | ZIP, 7z und geeignete EXE-Dateien sicher entpacken | OEM-Setup-Programme ausführen |
| LINBO | `.driverpostsync` für jedes Image erzeugen und aktuell halten | selbst „Sync + Start“ auslösen oder Daten als Proxy übertragen |
| Auswahl | dem Hook alle Profile des Images mitteilen | am Server vorab entscheiden, welcher einzelne Client welche Datei erhält |
| Windows | einen einmaligen Batch für den vorbereiteten SYSTEM-Task bereitstellen | das Golden Image patchen oder den Task ohne vorbereiteten Windows-Mechanismus registrieren |
| Treiber | signierte INF-Pakete für `pnputil` bereitstellen | Windows Driver Rank, Signaturprüfung oder Gerätebindung ersetzen |
| Zustand | dateibasiert, transaktional und beim Start teilweise reparierbar arbeiten | Datenbank, Audit-Log, Job-Queue oder Profilversionen bereitstellen |

Die Hardwarezuordnung ist **regelbasiert**, nicht hostbasiert. Ein Profil
`LENOVO_21L4S00P00` kann daher automatisch für einen, zehn oder vierhundert
Clients gelten, solange deren DMI-Hersteller und -Produkt zur `match.conf`
passen.

---

## 3. Vier Laufzeitphasen

```mermaid
flowchart TD
    P0["Phase 0 – einmalige Paketinstallation<br/>Dienst, Rechte, private Laufzeiten"]
    P1["Phase 1 – Verwaltung<br/>Inventar, Profile, Archive, Image-Zuordnung"]
    P2["Phase 2 – LINBO Sync<br/>Match und selektiver Dateitransfer"]
    P3["Phase 3 – Windows-Start<br/>pnputil als SYSTEM"]
    P4["Normalbetrieb<br/>kein Batch bedeutet keine erneute Installation"]

    P0 --> P1
    P1 -->|"neues oder geändertes Profil"| P2
    P2 -->|"Sync + Start"| P3
    P3 --> P4
    P4 -->|"späterer normaler Neustart"| P4
    P4 -->|"neuer LINBO-Sync"| P2
```

### Phase 0: Installation des Serverpakets

Das `.deb` installiert eine native Node-Anwendung mit systemd. Es wird **kein
Container** erzeugt. Der Paketkonfigurator erledigt unter anderem:

1. Prüfung von Ubuntu 24.04/26.04 und `linuxmuster-linbo7 >= 4.3.33-0`,
2. Anlage des unprivilegierten Benutzers `linbo-patchless`,
3. Anlage und Absicherung des Konfigurationsverzeichnisses und der
   Treiberablage,
4. Prüfung der paketinternen Laufzeiten Node.js 24.18.0 und 7-Zip 26.02,
5. read-only-Zugriff auf LINBO-Inventare und gezielte Schreibrechte für
   Profile und Image-Hooks,
6. Erkennung der internen Server-IP,
7. Einrichtung und Start des systemd-Dienstes.

Eine frische Installation erzeugt **keinen** Client-Schlüssel und verändert
`linbofs64` nicht. Nur ein Upgrade von einer Version bis einschließlich 1.1.1
kann einmalig den damals eingebetteten, eindeutig als Patchless-eigen
verifizierten Public Key entfernen und anschließend `linbofs64` neu bauen.
Diese Migration widerruft Altzugriff; sie ist keine Laufzeitfunktion.

```mermaid
sequenceDiagram
    autonumber
    actor Admin
    participant APT
    participant Postinst as Paketkonfigurator
    participant FS as Server-Dateisystem
    participant Runtime as paketinterne Laufzeiten
    participant Linbofs as linbofs64
    participant Systemd

    Admin->>APT: apt install ./linbo-patchless_*.deb
    APT->>Postinst: postinst / configure-host
    Postinst->>Postinst: Ubuntu und LINBO-Version prüfen
    Postinst->>Runtime: Node 24.18.0 und 7-Zip 26.02 verifizieren
    Postinst->>FS: Benutzer, Verzeichnisse und ACLs anlegen
    alt Upgrade mit sicher identifiziertem Legacy-Key
        Postinst->>FS: alten Patchless-Public-Key entfernen
        Postinst->>Linbofs: einmalig update-linbofs ausführen
        Linbofs-->>Postinst: Altzugriff widerrufen
        Postinst->>FS: altes Keymaterial und Live-Cache löschen
    else Frische Installation
        Note over Postinst,Linbofs: kein Client-Key und keine Änderung an linbofs64
    end
    Postinst->>FS: /etc/linbo-patchless/env schreiben
    Postinst->>Systemd: enable und restart
    Systemd-->>Admin: Dienst aktiv oder Installationsfehler
```

### Phase 1: Control Plane

Die Weboberfläche und die REST-API verändern ausschließlich den Zustand auf
dem Server. Der Dienst erzeugt daraus deterministische Artefakte für LINBO.

### Phase 2: LINBO Data Plane

LINBO lädt den Hook und die Profildaten direkt über seinen vorhandenen
rsync-Dienst. Der Patchless-Prozess wird dabei nicht angerufen. Bereits
erzeugte Artefakte funktionieren deshalb grundsätzlich auch dann weiter, wenn
die Weboberfläche gerade gestoppt ist.

### Phase 3: Windows Executor

Der permanente Task im Golden Image prüft, ob ein neuer einmaliger Batch
vorliegt. Nur dann wird `pnputil` gestartet. Nach einem terminal behandelten
Ergebnis löscht sich der Batch selbst.

---

## 4. Komponenten- und Deployment-Architektur

```mermaid
flowchart TB
    subgraph HTTP["HTTP-Prozess – Benutzer linbo-patchless"]
        Index["src/index.js<br/>HTTP-Grenzen, Health, UI, Startup-Recovery"]
        Routes["routes/drivers.js<br/>REST und Uploadannahme"]
        DriverSvc["drivers.service.js<br/>Domänenlogik und Hook-Generator"]
        InvSvc["server-hwinfo.service.js<br/>serverseitiges Inventar"]
        Atomic["atomic-write.js und Pfadvalidatoren"]
    end

    subgraph ServerState["Persistenter Serverzustand"]
        Config["/etc/linbo-patchless"]
        Drivers["/srv/linbo/drivers"]
        ImageDirs["/srv/linbo/images/*"]
        LinboInv["/var/log/linuxmuster/linbo"]
        Devices["devices.csv"]
    end

    Browser["Browser oder curl"] --> Index
    Index --> Routes
    Routes --> DriverSvc
    Routes --> InvSvc
    DriverSvc --> Atomic
    Index --> Config
    InvSvc --> LinboInv
    InvSvc --> Devices
    DriverSvc --> Drivers
    DriverSvc --> ImageDirs
```

### Modulverantwortung im Ist-Stand

| Modul | Verantwortung |
|---|---|
| [`src/index.js`](../src/index.js) | Prozessstart, Host-/Origin-Schutz, CSP, Rate Limits, Healthchecks, statische UI, Reconciliation |
| [`src/routes/drivers.js`](../src/routes/drivers.js) | Requestvalidierung, REST-Routen, Multipart-Annahme, HTTP-Fehlercodes |
| [`src/services/drivers.service.js`](../src/services/drivers.service.js) | Profile, Matches, Archive, Image-Zuordnung, Hook-Erzeugung, Transaktionen und Recovery |
| [`src/services/server-hwinfo.service.js`](../src/services/server-hwinfo.service.js) | `*_hwinfo.gz` und `devices.csv` sicher lesen und zusammenführen |
| [`src/lib/driver-path.js`](../src/lib/driver-path.js) | Pfadgrenzen, Windows-Namensregeln und Größenlimits |
| [`src/lib/atomic-write.js`](../src/lib/atomic-write.js) | dauerhafte atomische Dateiänderung: schreiben, `datasync`, `rename`, Verzeichnis-`fsync` |
| [`windows/Install-LinboPatchlessTask.ps1`](../windows/Install-LinboPatchlessTask.ps1) | einmalige Registrierung des generischen Windows-SYSTEM-Executors |

### Relevante Deployment- und Datenpfade

```text
/usr/lib/linbo-patchless/
├── runtime/node                     # private Node.js-Laufzeit
└── runtime/7zz                      # privater Archiv-Extractor

/etc/linbo-patchless/
└── env                              # Betriebsparameter

/var/log/linuxmuster/linbo/
└── <hostname>_hwinfo.gz             # read-only Inventarquelle

/etc/linuxmuster/sophomorix/default-school/
└── devices.csv                      # read-only Hostmetadaten

/srv/linbo/drivers/
└── <profil>/
    ├── match.conf                   # Auswahlregel
    ├── image.conf                   # optional; höchstens eine Image-Zuordnung
    └── ...                          # INF, CAT, SYS, DLL und weitere Payloads

/srv/linbo/images/
└── <image>/
    ├── <image>.qcow2                # wird von Patchless nicht verändert
    └── <image>.driverpostsync       # generierter LINBO-Companion-Hook
```

### systemd-Sicherheitsmodell

Der Dienst läuft nicht als root. Die Unit verwendet unter anderem
`NoNewPrivileges`, ein leeres Capability-Set, `ProtectSystem=strict`, private
temporäre Verzeichnisse und Namespace-Einschränkungen. Über gezielte
Schreibpfade beziehungsweise ACLs darf der Benutzer dennoch:

- `/srv/linbo/drivers` verwalten,
- in den vorhandenen Image-Verzeichnissen Hooks schreiben.

LINBO-Inventare unter `/var/log/linuxmuster/linbo` und `devices.csv` werden
nur gelesen. Der Dienst besitzt keine Client-Zugangsdaten und baut keine
Verbindung zu LINBO-Clients auf. Sensibel bleiben das
Treiberpayload-Schreibrecht und das Schreibrecht in Image-Verzeichnissen; für
die Upstream-Architektur ist deshalb eine Trennung von Archivverarbeitung und
Hook-Publisher weiterhin sinnvoll.

---

## 5. Dienststart und Wiederherstellung

Beim Start wird nicht sofort auf Port 3001 gelauscht. Zuerst werden
unterbrochene Dateitransaktionen untersucht und die Hook-Ausgabe aus dem
autoritativen Profilzustand neu berechnet.

```mermaid
stateDiagram-v2
    [*] --> RecoverDeletes
    RecoverDeletes: unterbrochene Profillöschungen prüfen
    RecoverDeletes --> RecoverArchives
    RecoverArchives: Archiv-Workspaces prüfen und reparieren
    RecoverArchives --> ReconcileHooks
    ReconcileHooks: alle gültigen Images und Zuordnungen neu abgleichen
    ReconcileHooks --> CreateHttp
    CreateHttp: Express, Schutzgrenzen, API und UI erzeugen
    CreateHttp --> Listen
    Listen: auf PATCHLESS_HOST:PATCHLESS_PORT lauschen
    Listen --> Ready: Reconciliation erfolgreich
    Listen --> Degraded: mindestens ein Startup-Schritt fehlgeschlagen
    Ready --> [*]: SIGTERM oder SIGINT
    Degraded --> [*]: SIGTERM oder SIGINT
```

Ein Reconciliation-Fehler verhindert das Lauschen derzeit nicht vollständig.
Der Prozess kann laufen, während `/health` mit HTTP 503 den Zustand
`degraded` meldet. `/health/live` beantwortet dagegen nur die Frage, ob der
Prozess lebt. Für Monitoring sind beide Prüfungen nötig.

Die Readiness prüft insbesondere Treiberablage, vorhandene
Image-Verzeichnisse, den Startup-Abgleich und – sofern nicht ausdrücklich
deaktiviert – die Lesbarkeit des serverseitigen LINBO-Inventars. Sie prüft
keine Erreichbarkeit von Clients.

```text
Liveness  /health/live  → Läuft der HTTP-Prozess?
Readiness /health       → Sind Konfiguration, Pfade und Startup-Abgleich brauchbar?
```

---

## 6. Datenmodell: Image, Profil und Client

### Kardinalität

```mermaid
erDiagram
    IMAGE o|--o{ PROFILE : "optional 1 zu 0..n"
    PROFILE ||--|| MATCH_CONF : "besitzt genau eine"
    PROFILE ||--o| IMAGE_CONF : "ist optional einem Image zugeordnet"
    PROFILE ||--o{ PAYLOAD_FILE : "enthält 0..n Dateien"
    PROFILE }o--o{ CLIENT : "trifft per DMI-Regel"

    IMAGE {
        string basename
        file qcow2
        file driverpostsync
    }
    PROFILE {
        string dirname
        string image
    }
    MATCH_CONF {
        string vendor
        string products
    }
    CLIENT {
        string dmi_vendor
        string dmi_product
    }
```

Das löst den typischen Schulfall „ein Image, sieben bis zehn
Hardwareklassen“:

```text
win11_pro_edu.qcow2
├── Profil Lenovo ThinkPad L14 Gen 5
├── Profil Lenovo ThinkCentre M70q
├── Profil Dell OptiPlex 7010
├── Profil HP ProBook 450 G10
├── Profil Intel-WLAN-Ergänzung
└── Profil herstellerweites Basispaket
```

Beim Sync entscheidet **jeder Client lokal**, welche dieser Profile treffen.
Mehrere Treffer sind erlaubt und werden kombiniert. Es wird daher nicht für
jeden Host ein neues Profil angelegt, sondern in der Regel genau ein Profil pro
Hardwareklasse oder sinnvoller Treiberkomponente.

### Heutige Zuordnungsgrenze

- Ein Image kann beliebig viele Profile erhalten.
- Ein Profil zeigt heute über `image.conf` auf genau ein Image.
- Soll derselbe Payload mehreren Images dienen, muss er heute dupliziert oder
  über ein separates Profil je Image verwaltet werden.

Eine zukünftige n:m-Zuordnung sollte nicht durch mehrere lose
`image.conf`-Formate eingeführt werden, sondern durch ein versioniertes
Profilschema oder eine zentrale Zuordnungsdatei.

### `match.conf`

```ini
[match]
vendor = LENOVO
product = 21L4S00P00
product = 21L5S00P00
```

| Regel | Aktuelle Semantik |
|---|---|
| `vendor` | genau einmal erforderlich; exakter, case-sensitiver Vergleich |
| `vendor = *` | einziger Hersteller-Wildcard |
| `product` | beliebig oft; ODER-Verknüpfung |
| Produktvergleich | case-sensitiver Teilstring |
| keine `product`-Zeile | alle Produkte des Herstellers |
| `product = *` | alle Produkte des Herstellers |
| Kommentare | Zeilen mit `#` oder `;` |
| unbekannter Schlüssel | gesamtes Profil wird fail-closed übersprungen |
| fehlender/doppelter/leerer Vendor | gesamtes Profil wird fail-closed übersprungen |

Ein explizites leeres `product =` wird serverseitig aktuell akzeptiert, trifft
clientseitig jedoch nichts. Das ist sicher, aber uneindeutig und sollte in
einem Schema-PR entweder verboten oder ausdrücklich definiert werden.

---

## 7. Inventar und Profilerzeugung

### Ausschließlicher, rein serverseitiger Weg

LINBO legt Hardwareinformationen auf dem Server ab. Patchless kombiniert:

```text
/var/log/linuxmuster/linbo/<hostname>_hwinfo.gz
                              +
/etc/linuxmuster/sophomorix/default-school/devices.csv
                              ↓
    Hostname, Raum, Gruppe, IP, Alter und DMI-Hersteller/-Produkt
```

```mermaid
sequenceDiagram
    autonumber
    participant Client as Client in LINBO
    participant Linbo as LINBO-Inventarisierung
    participant Inv as *_hwinfo.gz
    participant Devices as devices.csv
    participant Service as Patchless-Service
    participant Profiles as /srv/linbo/drivers

    Client->>Linbo: mit funktionierender Cache-Partition starten
    Linbo->>Inv: Hardwareinventar zum Server übertragen
    Service->>Inv: gzip begrenzt und read-only einlesen
    Service->>Devices: Hostmetadaten read-only ergänzen
    Service->>Service: DMI Type 0x01, PCI, USB und Hardware-IDs parsen
    Service-->>Service: nach vendor + product gruppieren
    Service->>Profiles: Profil aus repräsentativem Inventar erzeugen
    Profiles-->>Service: match.conf und deterministischer Profilname
```

Ein gerade erst in linuxmuster angelegter Client erscheint deshalb nicht
automatisch in der Liste: `devices.csv` kennt ihn zwar, aber erst ein vorhandenes
`<hostname>_hwinfo.gz` liefert das DMI-Inventar. Der Client muss mindestens so
weit in LINBO gestartet worden sein, dass das Inventar übertragen wurde.

Sicherheits- und Robustheitsgrenzen des Readers:

- nur reguläre Dateien ohne finalen Symlink,
- höchstens 8 MiB komprimiert und 32 MiB entpackt,
- einzelne kaputte Inventare werden übersprungen,
- Inventare werden standardmäßig nach 168 Stunden als veraltet markiert,
- MAC, UUID und Seriennummer werden nicht über die öffentliche Route geliefert.

### Vertrag für neue oder noch nicht inventarisierte Clients

```mermaid
sequenceDiagram
    autonumber
    actor Admin
    participant LMN as linuxmuster/Sophomorix
    participant Client as Client in LINBO
    participant Inventory as Serverinventar
    participant API as Patchless-API
    participant Profile as Hardwareprofil

    Admin->>LMN: Client regulär anlegen
    Client->>Client: LINBO mit funktionierender Cache-Partition starten
    Client->>Inventory: hwinfo.gz über vorhandenen LINBO-Weg übertragen
    Admin->>API: Inventarliste neu laden
    API->>Inventory: *_hwinfo.gz und devices.csv read-only lesen
    alt vollständige DMI-Werte vorhanden
        Admin->>API: Profil für hostname erzeugen
        API->>Profile: match.conf aus vendor + product schreiben
        API-->>Admin: Profil erstellt oder bereits vorhanden
    else Inventar fehlt oder ist unvollständig
        API-->>Admin: 404 INVENTORY_NOT_FOUND oder 422 DMI_NOT_AVAILABLE
        Note over Admin,Client: Client erneut korrekt inventarisieren; kein Live-Zugriff
    end
```

Die API akzeptiert für die Profilerzeugung einen Inventar-`hostname`, keine
Client-IP. Fehlt ein Inventar, wird nicht auf den Client ausgewichen. Der
unterstützte Weg ist, den Client regulär durch LINBO inventarisieren zu lassen
und anschließend die serverseitige Liste neu zu laden. Dadurch benötigt der
Dienst weder Client-Zugangsdaten noch einen privaten IP-basierten
Zwischenspeicher. Alle Hardwareprofile bleiben aus einem prüfbaren,
serverseitigen Datenbestand reproduzierbar.

---

## 8. Treiberpaket-Import

### Einzeldatei

```mermaid
flowchart LR
    Upload["Multipart-Upload<br/>maximal 2 GiB"]
    Tmp["privates temporäres Verzeichnis"]
    Validate["Profilname, Relativpfad,<br/>Windows-Namen und Kollisionen prüfen"]
    Stage["außerhalb des aktiven Profils stagen"]
    Rename["atomisch an Ziel umbenennen"]
    Cleanup["Multipart-Tempdatei löschen"]

    Upload --> Tmp --> Validate --> Stage --> Rename --> Cleanup
    Validate -->|"Fehler"| Cleanup
```

Insbesondere werden Traversal, Backslashes, Kontrollzeichen,
Windows-reservierte Namen, case-insensitive Kollisionen und das Überschreiben
von `match.conf`/`image.conf` durch einen normalen Payload-Upload verhindert.

### Archivimport

Unterstützt werden `.zip`, `.7z` und `.exe`. Eine EXE wird **niemals
ausgeführt**. Der Dienst versucht zunächst `innoextract` und danach einen
7-Zip-Fallback. Reine PE-Sektionsausgaben ohne nutzbaren Treiberpayload werden
abgelehnt.

```mermaid
stateDiagram-v2
    [*] --> Queued
    Queued --> Staging
    Staging --> Inspecting
    Inspecting --> Testing: 7z-Archiv
    Inspecting --> CheckingSpace: ZIP oder geprüfte EXE
    Testing --> CheckingSpace
    CheckingSpace --> Extracting
    Extracting --> Verifying
    Verifying --> Installing
    Installing --> Committing
    Committing --> Cleanup
    Cleanup --> Complete

    Inspecting --> Failed
    Testing --> Failed
    CheckingSpace --> Failed
    Extracting --> Failed
    Verifying --> Failed
    Installing --> Failed
    Committing --> RolledBack: Commitfehler
    RolledBack --> Failed
    Complete --> [*]
    Failed --> [*]
```

| Grenze | Ist-Wert |
|---|---:|
| Uploadgröße | maximal 2 GiB |
| entpackte Gesamtgröße | standardmäßig maximal 8 GiB |
| Einträge | maximal 50.000 |
| Listing-Timeout | 120 Sekunden |
| Test-/Entpack-Timeout | 600 Sekunden |
| 7-Zip | mindestens 25.01 |
| Platzreserve | ungefähr `2 × expanded + bisheriges Profil + 512 MiB` |

Prüfungen erfolgen vor und nach dem Entpacken:

- absolute Pfade und Zip-Slip,
- symbolische Links, Hardlinks und Spezialdateien,
- verschlüsselte Einträge,
- doppelte Pfade,
- Unicode- und Groß-/Kleinschreibungs-Kollisionen für Windows,
- Datei-/Verzeichnis-Konflikte,
- manipulierte Größen und zu viele Einträge,
- CRC beziehungsweise Archivintegrität,
- tatsächlicher Dateisystemzustand nach dem externen Entpacker,
- freier Speicherplatz und verfügbare Inodes.

### Commit- und Recovery-Modell

```mermaid
flowchart TD
    Active["aktives Profil"]
    Workspace["privater Transaktions-Workspace"]
    Candidate["Kopie des aktiven Profils<br/>plus neue Archivdateien"]
    Original["Workspace/original"]
    Commit["Candidate atomisch aktivieren"]
    Recover["Startup-Recovery"]

    Active -->|"kopieren"| Candidate
    Workspace --> Candidate
    Active -->|"vor Commit verschieben"| Original
    Candidate --> Commit
    Commit -->|"Erfolg"| Active
    Commit -->|"Fehler"| Original
    Original -->|"Rollback"| Active
    Original -->|"Prozessabbruch"| Recover
    Recover --> Active
```

Der Import ist derzeit **additiv**: Er startet mit einer Kopie des bestehenden
Profils und merged die neue Archivversion hinein. Dateien, die nur im alten
Paket existieren, bleiben erhalten. Für reproduzierbare Herstellerpaket-Updates
sollte upstream ein expliziter Modus `replace` oder ein versioniertes Manifest
hinzukommen.

Der heutige `POST /extract` bleibt während der serverseitigen Verarbeitung bis
zu 30 Minuten offen. Der angezeigte Uploadwert `100 %` bedeutet zunächst nur,
dass der Browser das Archiv vollständig zum Server übertragen hat. Danach
folgen Prüfung, Platzberechnung, Entpacken, Verifikation und Commit. Der
separate Statusendpunkt liefert diese Stufen, hält sie aber nur im Speicher des
laufenden Prozesses. Eine Upstream-API sollte deshalb Uploadfortschritt und
persistenten Verarbeitungsjob ausdrücklich als zwei verschiedene Zustände
modellieren.

Alle Mutationen laufen heute in einer globalen In-Process-Warteschlange. Das
verhindert konkurrierende Schreibvorgänge, bedeutet aber auch: Ein großer
Archivimport kann Änderungen an anderen Profilen mehrere Minuten blockieren.
Reads bleiben möglich. Ein persistenter, profilbezogener Job-Worker wäre für
eine offizielle Integration besser geeignet.

---

## 9. Image-Zuordnung und Hook-Erzeugung

Eine Image-Zuordnung schreibt nicht nur `image.conf`. Sie berechnet den Hook
des neuen und gegebenenfalls des bisherigen Images neu.

```mermaid
sequenceDiagram
    autonumber
    actor Admin
    participant API
    participant Profile as Profil/image.conf
    participant Scan as Zuordnungsscan
    participant Hook as image.driverpostsync

    Admin->>API: PUT Profil/image mit Imagebasename
    API->>API: Profil und echte image.qcow2 prüfen
    API->>Profile: image.conf atomisch schreiben
    API->>Scan: alle Profile mit diesem Image sammeln
    Scan-->>API: alphabetisch sortierte Profilnamen
    API->>Hook: vollständigen Hook atomisch neu schreiben
    API->>Scan: bei Wechsel auch altes Image neu berechnen
    API-->>Admin: Zuordnung aktiv

    Note over API,Hook: Fehler führen zu bestmöglichem Rollback<br/>von Metadata und betroffenen Hooks
```

Der Hook enthält nur die **Liste der Profilnamen**. `match.conf` und Payload
werden beim Client-Sync frisch über rsync gelesen. Deshalb benötigen reine
Payload- oder Matchänderungen keine neue Hook-Generierung.

### Tombstone statt Löschen

Wenn ein Image keine Profile mehr besitzt, wird nicht einfach die
`driverpostsync`-Datei gelöscht. Der Dienst schreibt einen Cleanup-Tombstone,
der auf dem Client alte Payloads, Cache und Legacy-RunOnce-Reste entfernt. Das
ist nötig, weil ein bereits in den LINBO-Clientcache geladener Companion-Hook
durch Löschen der Serverdatei nicht zwingend verschwindet.

### Wichtiger Upstream-Konflikt: Eigentum am Hooknamen

Der Dienst erzeugt beim Start für **jedes gültige Image** den kompletten
`<image>.driverpostsync` neu. Damit behandelt er diesen Namen als exklusiv
verwaltetes Artefakt. Ein von einem Administrator oder einem anderen Modul
geschriebener Hook würde überschrieben.

```mermaid
flowchart LR
    Custom["lokaler Admin-Hook"] --> Slot["ein einzelner<br/>image.driverpostsync-Slot"]
    Patchless["Patchless-Generator"] --> Slot
    Other["zukünftiges Modul"] --> Slot
    Slot --> Conflict["ohne Dispatcher:<br/>letzter Writer gewinnt"]
```

Für eine offizielle Integration muss eine der folgenden Regeln verbindlich
festgelegt werden:

1. **Dispatcher im LINBO-Kern:** Ein Companion-Hook lädt geordnet mehrere
   Fragmente aus einem Hookverzeichnis. Das ist langfristig am saubersten.
2. **Explizites Eigentum:** linuxmuster erklärt `.driverpostsync` zum
   ausschließlich durch die Treiberfunktion verwalteten Slot.
3. **Sicheres Chaining:** Der Generator verwaltet nur einen klar markierten
   Block beziehungsweise ruft einen fremden Hook auf. Das ist fehleranfälliger,
   weil Shell-Hooks keine robuste Merge-Struktur besitzen.

Der bestehende Hook-Support selbst ist bereits offiziell in LINBO enthalten:
[PR #149](https://github.com/linuxmuster/linuxmuster-linbo7/pull/149) wurde
gemergt. LINBO lädt den Companion in
[`linbo_download_image`](https://github.com/linuxmuster/linuxmuster-linbo7/blob/main/src/linbofs/usr/bin/linbo_download_image#L147-L157)
und führt ihn nach dem normalen Postsync in
[`linbo_sync`](https://github.com/linuxmuster/linuxmuster-linbo7/blob/main/src/linbofs/usr/bin/linbo_sync#L537-L542)
aus. Ein neuer PR muss diese Basisfunktion also nicht noch einmal erfinden.

---

## 10. Exakter LINBO-Sync-Ablauf

### End-to-End-Sequenz

```mermaid
sequenceDiagram
    autonumber
    actor Admin
    participant Linbo as LINBO Client
    participant Core as linbo_sync
    participant Rsync as LINBO rsync auf Server
    participant Hook as image.driverpostsync
    participant Cache as /cache/linbo-driverprofiles
    participant Win as Windows unter /mnt
    participant Registry as Offline-Registry

    Admin->>Linbo: Sync + Start
    Linbo->>Rsync: Image und Companion-Dateien synchronisieren
    Rsync-->>Linbo: QCOW2, postsync, driverpostsync, reg
    Linbo->>Core: Windows-Image synchronisieren und unter /mnt mounten
    Core->>Core: normalen image.postsync ausführen
    Core->>Hook: image.driverpostsync sourcen
    Hook->>Hook: Windows-Ziel und lokale DMI-Daten prüfen

    loop für jedes dem Image zugeordnete Profil
        Hook->>Rsync: nur Profil/match.conf in Staging laden
        Rsync-->>Hook: kleine Matchdatei
        Hook->>Hook: streng parsen und lokal gegen DMI prüfen
        alt Profil trifft
            Hook->>Rsync: vollständigen Profilpayload in Staging laden
            Rsync-->>Cache: INF/CAT/SYS und Begleitdateien
            Hook->>Cache: Staging atomisch als aktive Cacheversion tauschen
        else Profil trifft nicht
            Hook->>Cache: alten Payload dieses Profils später entfernen
        end
    end

    Hook->>Win: C:\\Drivers\\LINBO kontrolliert neu aufbauen
    Hook->>Win: jedes passende Profil in eigenen Unterordner kopieren
    Hook->>Hook: INF-Dateien zählen
    alt mindestens eine INF und kein fataler Kopierfehler
        Hook->>Win: pnputil-install.cmd mit CRLF erzeugen
        Hook->>Win: Task-Marker prüfen
        alt SYSTEM-Task vorbereitet
            Hook->>Registry: alte RunOnce-Fallbacks entfernen
        else Task nicht vorbereitet
            Hook->>Registry: administrativen RunOnce-Fallback setzen
        end
    else keine INF oder unvollständiger Zielaufbau
        Hook->>Win: ausführbaren Batch entfernen
        Hook->>Registry: RunOnce-Reste entfernen
    end

    Hook->>Cache: Diagnose nach /cache/linbo-driverpostsync.log schreiben
    Hook-->>Core: Returncode
    Core-->>Linbo: Windows starten
```

### Warum zuerst nur `match.conf` geladen wird

Ohne Metadata-first-Selektion müsste jeder Client die Payloads aller sieben bis
zehn Hardwareklassen laden. Bei großen OEM-Paketen wären das viele Gigabyte.

```mermaid
flowchart LR
    subgraph Falsch["ohne Vorselektion"]
        A1["Client"] --> A2["Profil A 1,6 GiB"]
        A1 --> A3["Profil B 2,0 GiB"]
        A1 --> A4["Profil C 0,8 GiB"]
        A1 --> A5["weitere Profile"]
    end

    subgraph Richtig["heutiger Metadata-first-Ablauf"]
        B1["Client"] --> B2["alle match.conf<br/>nur wenige KiB"]
        B2 --> B3["lokaler DMI-Match"]
        B3 --> B4["nur Profil B<br/>2,0 GiB"]
    end
```

Die Entscheidung liegt auf dem Client, weil seine lokalen DMI-Daten die
autoritative Identität sind. Der Server muss keine dynamische Hostliste in den
Hook einbetten.

### Fail-closed-Matching

```mermaid
flowchart TD
    Start["match.conf aus aktivem Cache"]
    Section{"genau eine [match]-Sektion?"}
    Keys{"nur vendor und product?"}
    Vendor{"genau ein nichtleerer vendor?"}
    VendorMatch{"vendor = * oder exakt gleich?"}
    Products{"Produktregeln vorhanden?"}
    ProductMatch{"mindestens ein Teilstring<br/>oder product = *?"}
    Match["Profil trifft"]
    Skip["Profil überspringen<br/>keine Payload laden"]

    Start --> Section
    Section -->|"nein"| Skip
    Section -->|"ja"| Keys
    Keys -->|"nein"| Skip
    Keys -->|"ja"| Vendor
    Vendor -->|"nein"| Skip
    Vendor -->|"ja"| VendorMatch
    VendorMatch -->|"nein"| Skip
    VendorMatch -->|"ja"| Products
    Products -->|"nein"| Match
    Products -->|"ja"| ProductMatch
    ProductMatch -->|"nein"| Skip
    ProductMatch -->|"ja"| Match
```

### Cache und Last-known-good

Für passende Profile wird nie direkt in den aktiven Cache synchronisiert.

```mermaid
flowchart TD
    New["rsync nach .staging-<profil>"]
    SyncOK{"rsync vollständig?"}
    Previous["aktive Version nach .previous verschieben"]
    Activate["Staging als aktive Version umbenennen"]
    Verify{"Aktivierung erfolgreich?"}
    Cleanup["Previous löschen"]
    Restore["Previous wieder aktivieren"]
    LKG["bestehende Last-known-good-Version weiterverwenden"]

    New --> SyncOK
    SyncOK -->|"nein"| LKG
    SyncOK -->|"ja"| Previous
    Previous --> Activate
    Activate --> Verify
    Verify -->|"ja"| Cleanup
    Verify -->|"nein"| Restore
    Restore --> LKG
```

Scheitert das neue Paket, bleibt die letzte vollständige Cacheversion nutzbar.
Der Hook protokolliert und signalisiert den Fehler trotzdem. Nicht mehr passende
Profile werden nach der Matchphase aus dem Image-spezifischen Cache entfernt.

### Aufbau des Windows-Ziels

Das Ziel wird pro Sync kontrolliert neu aufgebaut:

```text
C:\Drivers\LINBO\
├── LENOVO_21L4S00P00\
│   ├── Audio\...
│   ├── Chipset\...
│   └── Wireless\...
├── INTEL_WLAN_BASE\
│   └── ...
└── pnputil-install.cmd
```

Jedes Profil erhält einen eigenen Unterordner; `match.conf`, `image.conf` und
interne Transaktionsdateien werden nicht als Windows-Payload kopiert. Der
Zielaufbau ist heute kein kompletter Verzeichnis-Swap. Bei einem Teilfehler
wird aber kein ausführbarer Batch freigegeben beziehungsweise ein alter Batch
entfernt. Ein absichtlich partieller Payload wird dadurch nicht als SYSTEM
gestartet.

---

## 11. Windows-Bootstrap und Treiberinstallation

### Was das einmalige PowerShell-Skript wirklich tut

Das Skript installiert **keinen Treiber**. Es legt einen generischen,
treiberunabhängigen Ausführungsmechanismus in das Golden Image:

```mermaid
flowchart TB
    Bootstrap["Install-LinboPatchlessTask.ps1<br/>einmal als Administrator"]
    Runner["C:\\ProgramData\\LINBO-Patchless<br/>Invoke-DriverInstall.ps1"]
    Marker["startup-task-ready"]
    ACL["ACL: nur SYSTEM und Administratoren"]
    Task["Scheduled Task<br/>LINBO-Patchless-Driver-Install"]
    Trigger["AtStartup"]
    Principal["SYSTEM / Highest"]
    Fixed["fester Runnerpfad"]

    Bootstrap --> Runner
    Bootstrap --> Marker
    Bootstrap --> ACL
    Bootstrap --> Task
    Task --> Trigger
    Task --> Principal
    Task --> Fixed
    Fixed --> Runner
```

Danach wird genau dieser generische Zustand einmal in das Golden Image
zurückgeschrieben. Konkrete Treiber, Hardwaremodelle und Serveradressen stehen
nicht im Task. Spätere Änderungen erfolgen ausschließlich serverseitig.

### Startlogik des SYSTEM-Tasks

```mermaid
stateDiagram-v2
    [*] --> Startup
    Startup --> CheckBatch
    CheckBatch: existiert C:\Drivers\LINBO\pnputil-install.cmd?
    CheckBatch --> SuccessNoop: nein
    CheckBatch --> CheckAcl: ja
    CheckAcl: Eigentümer und ACL von Ziel und Batch prüfen
    CheckAcl --> Unsafe: unsicher
    CheckAcl --> Run: sicher
    Unsafe --> Exit5
    Run: pnputil-install.cmd über festen Pfad starten
    Run --> Terminal: Code 0, 259, 1641 oder 3010
    Run --> Retry: anderer Fehlercode
    Terminal --> DeleteBatch
    DeleteBatch --> Success
    Retry --> KeepBatch
    KeepBatch --> Failed
    SuccessNoop --> [*]
    Success --> [*]
    Failed --> [*]
    Exit5 --> [*]
```

Der erzeugte Batch führt im Kern aus:

```cmd
pnputil.exe /add-driver C:\Drivers\LINBO\*.inf /subdirs /install
```

| Code | Bedeutung im Patchless-Ablauf | Batch |
|---:|---|---|
| `0` | erfolgreich | wird gelöscht |
| `259` | kein passendes Gerät oder besserer/neuerer Treiber bereits aktiv | wird gelöscht |
| `1641` | Neustart wurde initiiert | wird gelöscht |
| `3010` | Neustart erforderlich | wird gelöscht |
| sonstiger Code | nicht als terminal klassifizierter Fehler | bleibt für nächsten Start erhalten |

Windows entscheidet weiterhin anhand von Hardware-ID, Signatur und Driver
Rank, welcher INF-Treiber tatsächlich in den Driver Store aufgenommen und an
ein Gerät gebunden wird. Patchless erzwingt keinen schlechteren Treiber gegen
die normale Windows-Auswahl.

### Warum nicht bei jedem Neustart erneut installiert wird

```mermaid
sequenceDiagram
    participant Sync1 as LINBO-Sync Nr. 1
    participant Win1 as Windows-Start Nr. 1
    participant Win2 as normaler Neustart
    participant Sync2 as LINBO-Sync Nr. 2
    participant Win3 as Windows-Start Nr. 3

    Sync1->>Win1: neuen Batch ablegen
    Win1->>Win1: pnputil ausführen
    Win1->>Win1: terminalen Batch löschen
    Win2->>Win2: Task startet, findet keinen Batch, Exit 0
    Note over Win2: keine erneute Treiberinstallation
    Sync2->>Win3: bei neuem Sync wieder neuen Batch ablegen
    Win3->>Win3: pnputil erneut für aktuellen Payload ausführen
```

Der Task bleibt permanent, der **Arbeitsauftrag** ist aber der kurzlebige
Batch. Genau diese Trennung macht spätere serverseitige Updates möglich, ohne
den Golden-Image-Bootstrap zu wiederholen.

### RunOnce-Fallback

Findet der LINBO-Hook den Task und dessen Marker nicht, setzt er einen
historischen `RunOnce`-Fallback. Dieser benötigt eine administrative
Benutzeranmeldung und ist daher nicht der gewünschte Normalbetrieb. Sobald der
SYSTEM-Task korrekt vorbereitet ist, entfernt der Hook alte RunOnce-Einträge.

---

## 12. Fehler-, Wiederholungs- und Diagnosepfade

| Fehlerpunkt | Aktuelles Verhalten | Verhindert |
|---|---|---|
| kaputtes einzelnes Serverinventar | Inventar überspringen, Rest weiter anzeigen | Ausfall der gesamten Clientliste |
| Inventar für Host fehlt | Profilerzeugung mit 404 ablehnen | erfundene oder nicht belegte Hardwareprofile |
| Inventar enthält keine vollständigen DMI-Werte | Profilerzeugung mit 422 ablehnen | zu breite oder leere Matchregeln |
| ungültige `match.conf` | Profil fail-closed überspringen | breites versehentliches Matching |
| Metadata-rsync schlägt fehl | gecachte letzte Matchdatei verwenden, Fehler protokollieren | unnötiger Komplettausfall bei kurzer Serverstörung |
| Payload-rsync schlägt fehl | Last-known-good-Payload behalten | Einsatz eines halben Pakets |
| Windows-Zielaufbau unvollständig | Batch nicht bereitstellen/entfernen | SYSTEM-Ausführung eines Teilzustands |
| Archivcommit schlägt fehl | altes Profil zurückrollen | dauerhaft halbes Serverprofil |
| Prozess stirbt während Archivcommit | Startup-Recovery restauriert `original` | verlorenes Profil |
| Image-Zuordnung schlägt teilweise fehl | Metadata/Hook bestmöglich zurückrollen | inkonsistente Zuordnung |
| Task findet unsichere ACL | Exit 5, keine Ausführung | Manipulation des SYSTEM-Batches |
| `pnputil` unbekannter Fehler | Batch behalten | Verlust des Wiederholungsauftrags |
| Profil vom Image entfernt | Cleanup-Tombstone verteilen | alter Clientcache bleibt aktiv |

### Relevante Logs und Prüfungen

```text
Serverdienst:
  journalctl -u linbo-patchless
  curl http://127.0.0.1:3001/health/live
  curl http://127.0.0.1:3001/health

LINBO-Clientphase:
  /cache/linbo-driverpostsync.log

Windows-Phase:
  C:\ProgramData\LINBO-Patchless\driver-install.log
  Get-ScheduledTask -TaskName LINBO-Patchless-Driver-Install
  Get-ScheduledTaskInfo -TaskName LINBO-Patchless-Driver-Install
```

Eine erfolgreiche LINBO-Phase beweist noch nicht, dass Windows jeden
bereitgestellten Treiber gebunden hat. Für einen vollständigen Test müssen
Hooklog, Windows-Log, Taskresultat und Gerätemanager gemeinsam geprüft werden.

---

## 13. Vertrauens- und Sicherheitsgrenzen

```mermaid
flowchart LR
    Internet["nicht vertrauenswürdig<br/>Internet"]
    School["Schul-/Clientnetz"]
    AdminNet["Adminnetz"]
    HTTP["Patchless HTTP<br/>keine eigene Anmeldung"]
    ServiceUser["unprivilegierter Dienst"]
    Inventory["LINBO-Inventare<br/>read-only"]
    LinboData["/srv/linbo Schreibrechte"]
    Rsync["LINBO Read-only-rsync"]
    LinboClient["LINBO-Client"]
    Offline["offline gemountetes Windows"]
    SystemTask["Windows SYSTEM-Task"]

    Internet -. "Firewall: blockieren" .-> HTTP
    School -. "nicht als Adminoberfläche freigeben" .-> HTTP
    AdminNet --> HTTP
    HTTP --> ServiceUser
    ServiceUser --> Inventory
    ServiceUser --> LinboData
    LinboData --> Rsync
    Rsync --> LinboClient
    LinboClient --> Offline
    Offline --> SystemTask
```

Der Dienst besitzt aktuell **keinen eigenen API-Key und keine
Benutzeranmeldung**. Host-Allowlist, Origin-/Fetch-Site-Prüfung, CSP und Rate
Limits schützen gegen bestimmte Browser- und Missbrauchsklassen, ersetzen aber
keine Authentifizierung. Jeder Netzteilnehmer, der die gebundene Adresse mit
einem akzeptierten Host-Header erreicht, kann potenziell Profile und Hooks
verändern.

| Verbindung | Initiator | Ziel | Erforderlich? |
|---|---|---|---|
| HTTP auf Port 3001 | Adminbrowser oder lokales `curl` | Patchless-Control-Plane | ja für Verwaltung; nicht während eines bereits vorbereiteten Client-Syncs |
| read-only-Dateizugriff | Patchless-Dienst | `*_hwinfo.gz` und `devices.csv` auf demselben Server | ja für Inventar und Profilerzeugung |
| LINBO-rsync-Modul `linbo` | LINBO-Client | vorhandener rsync-Dienst des Servers | ja für Match- und Payloadtransfer |
| Netzwerkzugriff aus Windows | keiner | keiner | für die Patchless-Installation nicht erforderlich; Payload liegt schon lokal |

Deshalb gilt im Ist-Betrieb:

- Port 3001 nur aus einem Adminnetz erreichbar machen, **oder**
- an `127.0.0.1` binden und ausschließlich lokal/headless arbeiten, **oder**
- einen authentifizierenden Reverse-Proxy davor setzen.

Ein administrativer Tunnel wie
`ssh -L 3001:127.0.0.1:3001 root@<server>` ist ausschließlich ein
Zugriffsweg vom Adminrechner zur serverseitigen Weboberfläche. Der
Patchless-Dienst baut dabei selbst keine SSH-Verbindung auf, und der Tunnel
erteilt keinem LINBO-Client Zugriff.

Für Upstream sollte die vorhandene linuxmuster-Authentifizierung und
Rollenprüfung verwendet werden; eine zweite, projektspezifische Benutzer- oder
API-Key-Datenbank wäre unnötig und würde die Administration verdoppeln.

---

## 14. „Nur serverseitig“ – drei verschiedene Bedeutungen

Der Ausdruck kann drei unterschiedliche Anforderungen meinen. Sie müssen bei
einer Architekturentscheidung getrennt werden.

| Variante | Heute möglich? | Präzise Bedeutung |
|---|---|---|
| **A. Nach einmaliger Golden-Image-Vorbereitung nur noch serverseitig** | **Ja, produktiver Ist-Weg** | Der generische Task ist einmal im Image; alle Profile, Pakete und Zuordnungen werden danach nur am Server verwaltet. |
| **B. Ohne Weboberfläche nur per Server-CLI/API** | **Teilweise** | REST kann lokal mit `curl` genutzt werden; eine echte CLI und ein Unix-Socket fehlen noch. |
| **C. Nie irgendeinen Windows-Code ausführen** | **Nein, nicht im heutigen PnP-Weg** | Reines Dateikopieren fügt Treiber nicht zuverlässig in Driver Store und PnP ein. Dafür wäre WinPE/Offline-DISM oder Image-Vorabbearbeitung nötig. |

### 14.1 Empfohlener Server-only-Betrieb im heutigen System

```mermaid
flowchart TD
    Once["einmal pro Golden Image"]
    Prepare["generischen SYSTEM-Task registrieren"]
    Capture["Image mit LINBO schreiben"]

    Ongoing["danach ausschließlich Serverbetrieb"]
    Inventory["Inventare lesen"]
    Profile["Hardwareprofile erzeugen"]
    Package["Treiberpakete importieren"]
    Assign["mehrere Profile demselben Image zuweisen"]
    Sync["Clients mit LINBO Sync + Start ausrollen"]
    Check["Logs und Pilotgruppe prüfen"]

    Once --> Prepare --> Capture --> Ongoing
    Ongoing --> Inventory --> Profile --> Package --> Assign --> Sync --> Check
    Check -->|"neues Paket oder Modell"| Ongoing
```

Nach dem Capture ist kein interaktiver Windows-Arbeitsschritt pro Client, pro
Hardwareklasse oder pro Treiberupdate mehr nötig. Der Golden-Image-Task ist
eine Infrastrukturkomponente, nicht ein konkretes Treiberpaket.

### 14.2 Headless-Betrieb über die lokale REST-API

Für einen möglichst kleinen Angriffsbereich kann der Dienst an Loopback
gebunden werden:

```ini
PATCHLESS_HOST=127.0.0.1
PATCHLESS_PORT=3001
PATCHLESS_ALLOW_PLAINTEXT_REMOTE=false
```

Danach lässt sich der komplette heutige Verwaltungsweg lokal auf dem Server
ausführen. Beispiele:

```bash
# Inventare und Images ansehen
curl -s http://127.0.0.1:3001/api/v1/drivers/hwinfo/server
curl -s http://127.0.0.1:3001/api/v1/drivers/available-images

# Profil aus vorhandenem LINBO-Inventar erzeugen
curl -s \
  -H 'Content-Type: application/json' \
  -d '{"hostname":"sech"}' \
  http://127.0.0.1:3001/api/v1/drivers/create-profile-from-inventory

# Archiv sicher in ein Profil importieren
curl -s \
  -F 'file=@/root/treiber/LENOVO_21L4S00P00.exe' \
  http://127.0.0.1:3001/api/v1/drivers/profiles/LENOVO_21L4S00P00/extract

# Profil einem bestehenden Image zuweisen
curl -s -X PUT \
  -H 'Content-Type: application/json' \
  -d '{"image":"win11_pro_edu"}' \
  http://127.0.0.1:3001/api/v1/drivers/profiles/LENOVO_21L4S00P00/image

# Ergebnis prüfen
curl -s http://127.0.0.1:3001/api/v1/drivers/profiles
```

Dieser Modus ist bereits praktisch nutzbar, aber noch keine komfortable CLI:
Fehlerdarstellung, Fortschritts-Polling, JSON-Auswertung und sichere
Wiederholungen muss der Aufrufer selbst behandeln.

### 14.3 Empfohlene zukünftige Server-CLI

```mermaid
flowchart LR
    CLI["linbo drivers ...<br/>offizielle CLI"]
    WebUI["linuxmuster WebUI"]
    API["linuxmuster API<br/>authentifiziert"]
    Domain["linuxmusterTools.linbo.drivers<br/>eine Domänenimplementierung"]
    Worker["optionaler Archiv-Jobworker"]
    FS["Profile und Hooks"]

    CLI --> Domain
    WebUI --> API
    API --> Domain
    Domain --> Worker
    Domain --> FS
```

Eine native CLI sollte dieselbe Domänenlogik wie API und WebUI verwenden,
nicht die HTTP-Oberfläche per localhost nachahmen. Sinnvolle Befehle wären:

```text
linuxmuster-cli linbo drivers inventory list
linuxmuster-cli linbo drivers profile create --from-host sech
linuxmuster-cli linbo drivers profile import <profil> <archiv>
linuxmuster-cli linbo drivers profile assign <profil> <image>
linuxmuster-cli linbo drivers profile validate <profil>
linuxmuster-cli linbo drivers reconcile
linuxmuster-cli linbo drivers rollout-check <image>
```

### 14.4 Vollständig ohne einmaligen manuellen Windows-Schritt

Es gibt mehrere Wege, aber keiner beseitigt die technische Windows-Komponente
kostenlos:

```mermaid
flowchart TD
    Goal["kein manuelles Skript im Golden Image"]
    GPO["GPO Computer Startup<br/>registriert generischen Task"]
    Official["offizielles linuxmuster<br/>Windows-Basisimage enthält Task"]
    Setup["unattend/SetupComplete<br/>nur bei echtem Setup-/Sysprep-Lauf"]
    WinPE["WinPE + DISM<br/>Treiber offline in Driver Store"]
    Preinject["zentrale Image-Vorabbearbeitung<br/>alle Treiber vorinjizieren"]

    Goal --> GPO
    Goal --> Official
    Goal --> Setup
    Goal --> WinPE
    Goal --> Preinject

    GPO --> Recommended["kleinste Änderung am heutigen Design"]
    Official --> Recommended
    Setup --> Conditional["nur für passende Provisionierungsabläufe"]
    WinPE --> Complex["separate, deutlich komplexere Architektur"]
    Preinject --> Tradeoff["größeres Image, keine selektive Clientauswahl"]
```

- **GPO Computer Startup:** automatisiert die Taskregistrierung als
  Maschinenrichtlinie. Technisch läuft weiterhin Windows-Code als SYSTEM. Für
  neue Maschinen kann die Netzwerktreiber-Henne-Ei-Situation relevant sein.
- **Offizielles Basisimage:** der beste Benutzerworkflow, wenn linuxmuster ein
  Windows-Template oder einen standardisierten Bootstrap besitzt. Dann ist für
  den Schuladministrator kein manueller Schritt mehr sichtbar.
- **SetupComplete/unattend:** funktioniert nur, wenn der konkrete Windows-
  Setup- oder Sysprep-Pfad wirklich ausgeführt wird. Ein normaler LINBO-Sync
  startet ihn nicht erneut.
- **WinPE + Offline-DISM:** kann Treiber in eine offline Windows-Installation
  einbringen, ohne einen permanenten Task im Image. Dafür braucht man eine
  lizenz- und wartungskonforme Windows-Servicing-Umgebung, passende Bootmedien,
  DISM-Fehlerbehandlung und erheblich mehr Tests. Dieser Weg ist besonders für
  bootkritische Storage-Treiber interessant.
- **Alle Treiber vorab injizieren:** technisch einfacher als dynamisches
  Matching, vergrößert aber Images, erhöht Konflikt-/Wartungsrisiken und
  verliert den Vorteil der selektiven Übertragung.

**Empfehlung:** Den generischen SYSTEM-Task beibehalten und seine einmalige
Bereitstellung durch einen offiziellen Windows-Provisionierungsweg oder eine
GPO automatisieren. WinPE/DISM sollte als eigenständiges späteres Projekt und
nicht als versteckte Erweiterung des heutigen Hooks behandelt werden.

---

## 15. Empfohlene Upstream-Zielarchitektur

Die linuxmuster-Projekte trennen bereits gemeinsame Python-Domänenlogik,
authentifizierte API und WebUI. Die sauberste langfristige Integration folgt
dieser Grenze:

```mermaid
flowchart TB
    subgraph Presentation["Darstellung"]
        WebUIRepo["linuxmuster-webui7<br/>Treiberverwaltung und Fortschritt"]
        CLIRepo["linuxmuster CLI<br/>serverseitiger Headless-Betrieb"]
    end

    subgraph ApiLayer["Schnittstelle"]
        APIRepo["linuxmuster-api<br/>JWT, RBAC, Pydantic, REST"]
    end

    subgraph DomainLayer["Domänenlogik"]
        ToolsRepo["linuxmuster-tools<br/>Profile, Matchschema, Import,<br/>Zuordnung, Hook-Reconciliation"]
        Worker["persistente Importjobs<br/>optional in zweitem Schritt"]
    end

    subgraph LinboLayer["LINBO-Vertrag"]
        LinboRepo["linuxmuster-linbo7<br/>Hook-Lifecycle und optional Dispatcher"]
        Rsync["bestehender rsync-Datenpfad"]
    end

    subgraph DocsPackages["Auslieferung"]
        DocsRepo["linuxmuster-docs/main"]
        DebRepo["linuxmuster/deb<br/>veröffentlichte Pakete"]
    end

    WebUIRepo --> APIRepo
    CLIRepo --> ToolsRepo
    APIRepo --> ToolsRepo
    ToolsRepo --> Worker
    ToolsRepo --> LinboRepo
    LinboRepo --> Rsync
    ToolsRepo --> DocsRepo
    APIRepo --> DocsRepo
    WebUIRepo --> DocsRepo
    ToolsRepo --> DebRepo
```

### Warum nicht die gesamte Node-Anwendung in LINBO verschieben?

Der LINBO-Kern ist der Boot-, Sync- und Client-Datenpfad. Archivannahme,
Webauthentifizierung, UI und langlaufende Verwaltungsjobs gehören nicht in das
kleine Clientlaufzeitsystem. LINBO sollte den stabilen Hookvertrag und eventuell
einen Dispatcher bereitstellen. Die Serverdomäne gehört in die vorhandene
linuxmuster-Serverarchitektur.

### Zwei realistische Integrationsstrategien

| Strategie | Beschreibung | Vorteil | Nachteil |
|---|---|---|---|
| **A. Separates Paket integrieren** | Node-Dienst bleibt; linuxmuster API/WebUI spricht über eine klar abgesicherte lokale Schnittstelle mit ihm | schnell, nutzt den E2E-geprüften Code | zweite Laufzeit und doppelte Domänen-/Authgrenze bleiben |
| **B. Native Portierung** | reife Domänenlogik nach `linuxmuster-tools`, dünne Routen in `linuxmuster-api`, UI in `linuxmuster-webui7` | passt langfristig zur offiziellen Architektur, gemeinsame RBAC/CLI | größerer initialer Portierungs- und Reviewaufwand |

Für einen dauerhaften Upstream ist **Strategie B** architektonisch sauberer.
Strategie A kann ein zeitlich begrenzter Integrationsschritt sein, sollte aber
keine zweite öffentliche, unautorisierte API dauerhaft etablieren.

---

## 16. Repository- und PR-Karte

### Vorhandene offizielle Zuständigkeiten

| Repository | Rolle | Was für diese Funktion dorthin gehört | Was nicht dorthin gehört |
|---|---|---|---|
| [`linuxmuster/linuxmuster-linbo7`](https://github.com/linuxmuster/linuxmuster-linbo7) | LINBO-Kern, linbofs und ausgelieferte Windows-Vorbereitung | dokumentierter Hookvertrag, Tests, optionaler Fragment-Dispatcher und opt-in Windows-Bootstrap | WebUI, Archiv-Upload, Profil-CRUD |
| [`linuxmuster/linuxmuster-tools`](https://github.com/linuxmuster/linuxmuster-tools) | gemeinsame Python-Domänenlogik | Profilschema, Inventarzugriff, Validierung, Import, Zuordnung, Hook-Reconciliation, CLI-nahe Funktionen | HTTP-/WebUI-spezifische Darstellung |
| [`linuxmuster/linuxmuster-api`](https://github.com/linuxmuster/linuxmuster-api) | authentifizierte FastAPI-Schicht | dünne `/v1/linbo/drivers`-Routen, Pydantic, RBAC, Jobstatus | duplizierte Dateisystem-Domänenlogik |
| [`linuxmuster/linuxmuster-webui7`](https://github.com/linuxmuster/linuxmuster-webui7) | Administratoroberfläche | LINBO-Treiberansichten, Uploadfortschritt, Rollen und Fehlermeldungen | eigene Profile direkt im Dateisystem verwalten |
| [`linuxmuster-docs/main`](https://github.com/linuxmuster-docs/main) | offizielle Dokumentation | Adminworkflow, Golden Image, Matchregeln, Server-only und Diagnose | Binärpakete oder Implementierungslogik |
| [`linuxmuster/deb`](https://github.com/linuxmuster/deb) | Paketablage/-veröffentlichung | geprüfte Source-/Binary-Pakete nach fachlichem Merge | erster Ort für Featurequellcode |

### Zielbranches für die erste 7.4-Integration

Stand 16. Juli 2026 ergeben sich aus den offiziellen Repositories folgende
Baselines. Vor dem tatsächlichen Öffnen eines PRs sollte der Zielbranch noch
einmal mit den Maintainern bestätigt werden.

| Repository | Zielbranch für den ersten PR | Hinweis |
|---|---|---|
| `linuxmuster-linbo7` | `main` | Hookkern und ausgelieferte Windows-Vorbereitung |
| `linuxmuster-tools` | `lmn74` | zuerst Architekturissue, danach kleine Domain-PRs |
| `linuxmuster-api` | `lmn74` | erst nach stabiler Tools-API |
| `linuxmuster-webui7` | `lmn74` | erst nach stabiler REST-API |
| `linuxmuster-docs/main` | `master` | nach stabilisiertem Benutzervertrag |
| `linuxmuster/deb` | `main` | erst für veröffentlichungsreife Pakete |

Ein Feature-PR in `linuxmuster-base7` ist für die eigentliche Funktion nicht
nötig. Dort wäre später höchstens eine optionale Paketabhängigkeit oder
Setup-Einbindung sinnvoll, falls die Funktion zum Standardumfang erklärt wird.

### Bereits vorhandener WIP-Konflikt in `linuxmuster-tools`

Im lmn74-Zweig existiert bereits
[`linuxmusterTools/linbo/WIP/drivers.py`](https://github.com/linuxmuster/linuxmuster-tools/blob/lmn74/usr/lib/python3/dist-packages/linuxmusterTools/linbo/WIP/drivers.py).
Der erste Stand kam über den bereits gemergten
[`linuxmuster-tools` PR #6](https://github.com/linuxmuster/linuxmuster-tools/pull/6)
in das Repository und wurde anschließend ausdrücklich nach `WIP/` verschoben.
Das Modul ist in
[`linbo/__init__.py`](https://github.com/linuxmuster/linuxmuster-tools/blob/lmn74/usr/lib/python3/dist-packages/linuxmusterTools/linbo/__init__.py)
noch auskommentiert und damit erkennbar nicht als fertige öffentliche API
exportiert.

Vor einem Implementierungs-PR müssen mindestens diese Unterschiede entschieden
werden:

| Thema | vorhandener Tools-WIP | Patchless-Ist | notwendige Entscheidung |
|---|---|---|---|
| Profilpfad | `/var/lib/linbo/drivers` | `/srv/linbo/drivers` | ein kanonischer Pfad plus Migration |
| Schlüssel | `sys_vendor`, `product_name` | `vendor`, `product` | ein versioniertes, dokumentiertes Schema |
| Zielidee | im WIP als linbofs-Injektion beschrieben | offline Windows-Staging plus `pnputil` | Funktionsumfang eindeutig abgrenzen |
| Operationen | einfache Anlage/Liste/Löschung/ZIP | gehärtete Archive, Transaktionen, Matching, Hooks | WIP nicht parallel unkoordiniert erweitern |
| Exportstatus | WIP, nicht importiert | eigenständiges laufendes Paket | Maintainer-Entscheid über öffentliche API |

Ein PR, der einfach einen zweiten Profilbaum oder ein zweites Matchformat
hinzufügt, würde langfristig zwei inkompatible Treiberfunktionen erzeugen.
Deshalb ist der erste Upstream-Schritt ein kurzer Architekturentscheid/RFC.

### Abhängigkeiten der Pull Requests

```mermaid
flowchart TD
    RFC["0. RFC/Issue<br/>Pfad, Schema, Hook-Eigentum,<br/>Windows-Bootstrap festlegen"]
    LINBO["1. linuxmuster-linbo7<br/>nur Contract-Test/Dokumentation<br/>und optional Dispatcher"]
    TOOLS1["2. linuxmuster-tools PR 1<br/>Schema, Inventar, Profil-CRUD"]
    HOOKS["3. linuxmuster-tools PR 2<br/>Zuordnung und Hook-Publisher"]
    JOBS["4. linuxmuster-tools PR 3<br/>Archiv- und Job-Schicht"]
    API["5. linuxmuster-api<br/>authentifizierte dünne Routen"]
    WEB["6. linuxmuster-webui7<br/>UI und Rechte"]
    WIN["7. linuxmuster-linbo7<br/>opt-in Windows-Bootstrap"]
    DOCS["8. linuxmuster-docs/main<br/>Betrieb und Rollout"]
    DEB["9. linuxmuster/deb<br/>Pakete veröffentlichen"]

    RFC --> LINBO
    RFC --> TOOLS1
    LINBO --> HOOKS
    TOOLS1 --> HOOKS
    TOOLS1 --> JOBS
    HOOKS --> API
    JOBS --> API
    API --> WEB
    RFC --> WIN
    LINBO --> DOCS
    HOOKS --> DOCS
    JOBS --> DOCS
    API --> DOCS
    WEB --> DOCS
    WIN --> DOCS
    HOOKS --> DEB
    JOBS --> DEB
    API --> DEB
    WEB --> DEB
```

Der LINBO-Basishook ist durch den gemergten PR #149 bereits vorhanden. Knoten
1 kann deshalb entfallen, falls die Maintainer den einzelnen Hookslot bewusst
als exklusiv akzeptieren und der bestehende Vertrag ausreichend dokumentiert
ist. Ein weiterer LINBO-PR sollte **nur** den fehlenden Vertrag, Tests oder
einen Dispatcher behandeln. Der Windows-Bootstrap ist davon ein getrennter,
kleiner LINBO-PR und sollte nicht mit einem Hook-Dispatcher vermischt werden.

---

## 17. Konkreter Inhalt jedes Upstream-PRs

### PR 0 – Architekturissue/RFC, noch ohne Featurecode

**Ziel:** Vier Entscheidungen vor dem Port festhalten.

1. kanonischer Profilpfad,
2. versioniertes `match.conf`- beziehungsweise Profilmanifest-Schema,
3. Eigentum/Komposition von `.driverpostsync`,
4. offizieller Ort für den Windows-Bootstrap.

**Akzeptanz:** Maintainer bestätigen, welcher Code nach Tools, API, WebUI und
LINBO gehört; der vorhandene WIP wird ausdrücklich ersetzt, migriert oder
verworfen.

### PR 1 – `linuxmuster-linbo7`: Vertrag absichern

Nur falls nach RFC erforderlich:

- Download und Ausführungsreihenfolge von `.driverpostsync` dokumentieren,
- Contract-Test für `$LINBOSERVER`, `/mnt`, Sourcing und
  `linbo_patch_registry`,
- Verhalten bei Returncodes und gecachten Tombstones festlegen,
- optional: geordneten Fragment-Dispatcher entwerfen.

**Nicht enthalten:** Treiberprofile, Archive, UI oder Windows-Task.

**Akzeptanz:** Ein minimaler Testhook kann eine Datei in das gemountete
Windows schreiben; normaler Postsync läuft vorher; bestehende Installationen
bleiben kompatibel.

Zwei unabhängige kleine Core-Nacharbeiten sollten getrennt behandelt werden:

1. [`rsync-post-upload.sh`](https://github.com/linuxmuster/linuxmuster-linbo7/blob/main/src/serverfs/usr/share/linuxmuster/linbo/rsync-post-upload.sh#L60-L63)
   sichert aktuell die Companion-Typen `reg`, `postsync` und `prestart`, aber
   nicht erkennbar `driverpostsync`. Ein kleiner Backup-Paritäts-PR sollte den
   Typ ergänzen und testen.
2. Das Verhalten einer bereits gecachten `.driverpostsync`, deren
   Servergegenstück gelöscht wurde, sollte zunächst reproduzierbar getestet
   und als Contract dokumentiert werden. Der aktuelle Patchless-Tombstone
   umgeht genau dieses Problem bewusst.

### PR 2 – `linuxmuster-tools`: Schema, Inventar und Profilkern

Erster fachlicher Code-PR:

- WIP-Modul in eine öffentliche, getestete API überführen,
- kanonische Pfade als zentrale Konstanten,
- sichere Inventarleser für `*_hwinfo.gz` und `devices.csv`,
- versioniertes und strikt validiertes Matchschema,
- Profilanlage, Liste, Detail, Änderung und Löschung,
- atomische Dateioperationen und Windows-kompatible Pfadregeln,
- read-only Preview: „Welche Profile treffen dieses Inventar?“,
- Migration vorhandener WIP- und Patchless-Profile.

**Akzeptanz:** Unit-Tests decken Groß-/Kleinschreibung, Wildcards,
Fehlkonfiguration, Symlinks, Kollisionen, korrupte Inventare und 1:n-Nutzung
eines Profils ab. Noch kein HTTP und keine UI.

### PR 3 – `linuxmuster-tools`: Zuordnung und Hook-Publisher

- Image-Zuordnung und n:m-Entscheid umsetzen,
- deterministische Hook-Erzeugung,
- Reconciliation und Crash-Recovery,
- Tombstone- und Hook-Eigentumsregel aus RFC anwenden,
- Dry-run, Hook-Preview und Validierungsbericht anbieten,
- Hook atomisch veröffentlichen, ersetzen und stilllegen.

**Akzeptanz:** Prozessabbruch in jeder Commitphase verliert weder altes Profil
noch gültigen Hook; null, ein und mehrere Profile pro Image sind getestet;
Golden-Path-E2E erzeugt byte-stabil denselben Hook.

### PR 4 – `linuxmuster-tools`: Archiv- und Hintergrundjob-Schicht

Dieser sicherheitskritische Teil bleibt bewusst vom Profilkern und
Hook-Renderer getrennt:

- ZIP/7z und geeignete Hersteller-EXE-Dateien prüfen,
- Traversal, Links, Spezialdateien, Entpackbomben und Windows-Kollisionen
  abwehren,
- Staging und atomische Aktivierung,
- `replace` und optional `merge` ausdrücklich unterscheiden,
- persistente Job-ID, Fortschritt, Fehlerdetails und Abbruch,
- profilbezogene statt globale Schreibserialisierung,
- Aufräumen und Wiederaufnahme nach Prozess- oder Serverneustart.

**Akzeptanz:** Parallele Importe unterschiedlicher Profile blockieren sich
nicht unnötig; ein Abbruch lässt das aktive Profil unverändert; Jobstatus
überlebt einen Dienstneustart; Grenz- und Angriffsarchive sind getestet.

### PR 5 – `linuxmuster-api`: dünne, authentifizierte REST-Schicht

Das vorhandene LINBO-Routermuster bezeichnet sich selbst als dünne REST-
Schicht; die Geschäftslogik soll in `linuxmusterTools.linbo` bleiben. Der PR
sollte daher enthalten:

- Routen unter `/v1/linbo/drivers/...`,
- Pydantic-Modelle und stabile Fehlercodes,
- vorhandene JWT-/`X-Api-Key`-Authentifizierung,
- Rollen für Lesen, Profiländerung, Paketimport und Rollout,
- Streaming-Upload mit Grenzen,
- asynchrone Job-ID und Fortschrittsabfrage,
- Audit-relevante Ereignisse ohne Geheimnisse oder vollständige Hardware-IDs.

Für kleine Reviews bietet sich eine weitere Aufteilung an:

1. read-only: Profile, Details, Zuordnungen, Match- und Hook-Preview,
2. Mutationen: Profil-CRUD, Zuordnungen und Hook-Publishing,
3. Jobs: Upload, Fortschritt, Abbruch und Finalisierung.

Referenz ist der vorhandene
[`routers_v1/linbo.py`](https://github.com/linuxmuster/linuxmuster-api/blob/lmn74/usr/lib/python3/dist-packages/linuxmusterApi/routers_v1/linbo.py).

**Akzeptanz:** Unauthentifizierte Requests werden abgelehnt; Read-only-Rollen
können nichts mutieren; API-Tests mocken die Tools-Schicht statt Dateilogik zu
duplizieren.

Da der Treiberbaum und die Imagehooks heute global sind, sollte die erste
Version konservativ nur den vorhandenen globalen Administrator
`RoleChecker("G")` zulassen. Schulbezogene Rollen sind erst sinnvoll, nachdem
ein echtes Mandanten- und Eigentumsmodell für Profile vereinbart wurde.

### PR 6 – `linuxmuster-webui7`: Bedienoberfläche

Die UI gehört in den vorhandenen
[`lmn_linbo4`-Bereich](https://github.com/linuxmuster/linuxmuster-webui7/tree/lmn74/usr/lib/linuxmuster-webui/plugins/lmn_linbo4)
oder in ein von den Maintainern festgelegtes LINBO-Untermodul.

Funktionsumfang:

- Hardwareklassen aus Serverinventaren gruppieren,
- Alter und Quelle eines Inventars sichtbar machen,
- Profile und Trefferregeln verständlich anzeigen,
- viele Profile einem Image zuordnen,
- Import mit Upload- und serverseitigem Verarbeitungsfortschritt,
- Validierungsfehler und Last-known-good-Zustand darstellen,
- Preview „diese N Clients / Modelle treffen“, ohne eine feste Hostliste zu
  speichern,
- Pilot-/Rollouthinweise und Diagnosepfade anzeigen.

**Akzeptanz:** Keine direkten Dateisystemzugriffe aus der WebUI; sämtliche
Mutationen laufen über authentifizierte API und Berechtigungen; ein
1,6-GiB-Upload zeigt Transfer- und Verarbeitungsphase getrennt.

### PR 7 – `linuxmuster-linbo7`: Windows-Bootstrap

Das archivierte `linuxmuster-win` ist kein geeigneter Zielort. Die aktuelle
LINBO-Auslieferung besitzt jedoch bereits einen aktiven Windows-
Vorbereitungsweg in `linuxmuster-linbo7`:

- [`prepare-for-image.cmd`](https://github.com/linuxmuster/linuxmuster-linbo7/blob/main/src/serverfs/srv/linbo/linuxmuster-win/prepare-for-image.cmd),
- [`linbo_update`](https://github.com/linuxmuster/linuxmuster-linbo7/blob/main/src/linbofs/usr/bin/linbo_update#L173-L183),
- [`update_win()`](https://github.com/linuxmuster/linuxmuster-linbo7/blob/main/src/linbofs/usr/share/linbo/shell_functions#L978-L1008),
- der [Aufruf vor dem Windows-Start](https://github.com/linuxmuster/linuxmuster-linbo7/blob/main/src/linbofs/usr/bin/linbo_start#L120-L129).

Ein kleiner separater PR kann dort einen **opt-in und idempotenten** Bootstrap
bereitstellen. Er installiert beziehungsweise aktualisiert nur den generischen
SYSTEM-Task, lockert keine systemweite Execution Policy und enthält keine
konkreten Treiber. Alternativ kann zusätzlich eine dokumentierte
GPO-Computer-Startup-Vorlage angeboten werden.

**Akzeptanz:** Task läuft als SYSTEM ohne Benutzeranmeldung, feste Pfade und
ACLs sind geschützt, kein konkreter Treiber ist eingebettet, wiederholte
Ausführung ist idempotent und ein leerer Start endet mit 0.

### PR 8 – `linuxmuster-docs/main`

Neue offizielle Seite im Sphinx-Quellbaum, verlinkt aus:

- den bestehenden
  [Postsync-Dokumenten](https://github.com/linuxmuster-docs/main/tree/master/source/clients/postsync),
- der Windows-Client-/Golden-Image-Dokumentation,
- dem LINBO-Administrationsbereich.

Inhalt: Voraussetzungen, Golden Image, Hardwareprofile, Matchschema,
Mehrprofil-Image, Paketformate, Server-only-CLI, Pilotrollout, Logs, Fehler und
Rollback.

### PR 9 – `linuxmuster/deb`

Erst nachdem Sourcecode, Abhängigkeiten und Upgradepfade geklärt sind:

- reproduzierbare Source-/Binary-Pakete,
- getrennte lmn73-/lmn74-Abhängigkeiten nur bei realer Freigabe,
- Upgrade-/Purge-Verhalten,
- keine Löschung von Profilen bei Paketupdate,
- Veröffentlichung über den vorhandenen
  [Build-and-deploy-Workflow](https://github.com/linuxmuster/deb/blob/main/.github/workflows/build-and-deploy.yml).

Das offizielle Repository unterscheidet dabei `lmn73` für Ubuntu Noble und
`lmn74` für Ubuntu Resolute. Ein Paket darf nur in beide Distributionen
gelangen, wenn Abhängigkeiten und End-to-End-Testmatrix für beide erfüllt sind.

Das Paketrepository ist der Auslieferungsort, nicht der Ort für die erste
fachliche Implementierung.

---

## 18. Kompatibilität und Versionsgrenzen

```mermaid
flowchart LR
    Hook["LINBO-Hook-Support<br/>>= 4.3.33-0"]
    LMN73["linuxmuster 7.3<br/>Ubuntu 24.04"]
    LMN74["linuxmuster 7.4<br/>Ubuntu 26.04"]
    Deb["Patchless .deb<br/>1.1.2+lm73.1 amd64"]
    Node["private Node.js-Laufzeit<br/>24.18.0"]
    SevenZip["privater 7-Zip-Extractor<br/>26.02"]

    Hook --> LMN73
    Hook --> LMN74
    Node --> Deb
    SevenZip --> Deb
    Deb -->|"Installationspfad unterstützt"| LMN73
    Deb -->|"Installationspfad unterstützt"| LMN74
```

Der `.driverpostsync`-Mechanismus ist seit `linuxmuster-linbo7 4.3.33-0`
vorhanden. Version 1.1.2+lm73.1 akzeptiert deshalb Ubuntu 24.04 und 26.04,
verlangt weiterhin `linuxmuster-linbo7 >= 4.3.33-0` und ist als
`Architecture: amd64` gebaut. Node.js und der 7-Zip-Extractor werden
versionsfest unter `/usr/lib/linbo-patchless/runtime` mitgeliefert. Die
Installation ersetzt weder `/usr/bin/node` noch die Distributionspakete und
benötigt kein NodeSource- oder anderes Drittanbieter-Repository.

Paketinstallierbarkeit und funktionale End-to-End-Freigabe sind getrennte
Aussagen. Der 7.3-Paketpfad ist implementiert; vor einem breiten produktiven
Rollout muss die reale 7.3-Matrix weiterhin Hook, rsync, NTFS, Registry,
Windows-Starttask und Treiberbindung abdecken. Für 7.4 bleibt der bereits
dokumentierte Referenzlauf die Vergleichsbasis. Beide Linien verwenden
denselben serverseitigen Inventarvertrag und benötigen keinen Live-Zugriff auf
LINBO-Clients.

---

## 19. Empfohlene funktionale Verbesserungen

### Priorität P0 – vor oder während Upstreaming

1. **Hook-Eigentum/Dispatcher klären.** Sonst können Module oder lokale Hooks
   einander überschreiben.
2. **Ein kanonisches Profilschema festlegen.** WIP und Patchless dürfen nicht
   zwei Pfade und zwei Schlüsselnamen etablieren.
3. **Offizielle Authentifizierung/RBAC verwenden.** Port 3001 ohne eigene
   Anmeldung darf nicht die dauerhafte öffentliche Adminschnittstelle sein.
4. **Privilegien trennen.** Inventarleser braucht keinen Image-Schreibzugriff;
   Archivworker braucht kein Recht, Hooks in Image-Verzeichnissen zu ersetzen.
5. **Windows-Bootstrap offiziell verteilen.** GPO/Template statt manueller
   Einzelschritt pro Golden Image.

### Priorität P1 – Betrieb und Skalierung

1. Persistente Importjobs mit Job-ID, Fortschritt, Abbruch und Neustart-Recovery.
2. Profilbezogene Sperren statt einer globalen Mutationswarteschlange.
3. Expliziter `replace`-Import für reproduzierbare Paketversionen.
4. n:m-Zuordnung von Profilen und Images ohne Payloadduplikation.
5. Validierung auf mindestens eine INF-Datei; UI-Status nicht nur
   „irgendeine Payloaddatei“.
6. INF-Hardware-ID-Index und Preview gegen das LINBO-Inventar.
7. Treibersignatur-, Architektur- und Windows-Versionsbericht vor Rollout.
8. Profilversionen, Checksums, Änderungsjournal und einfacher Rollback.
9. Pilotgruppen und Rolloutfreigabe getrennt von der bloßen Image-Zuordnung.

### Priorität P2 – Erweiterte Fälle

1. WinPE-/Offline-DISM-Pfad für bootkritische Storage-Treiber.
2. gemeinsame Komponentenprofile zusätzlich zu DMI-Modellprofilen,
3. kontrollierte Prioritäten/Konfliktanzeige bei mehreren treffenden Profilen,
4. Inhaltsadressierter Cache für identische große Dateien zwischen Profilen,
5. Export/Import eines signierten Profilmanifests zwischen Schulen.

---

## 20. Referenz-Rollout und Abnahmekriterien

```mermaid
flowchart TD
    Lab["1. Laborimage und ein Hardwaremodell"]
    Dry["2. Profil validieren und Match-Preview"]
    Pilot["3. ein Pilotclient: Sync + Start"]
    Evidence["4. LINBO-Log, Windows-Log,<br/>Taskresultat und Gerätemanager"]
    Reboot["5. normaler Neustart ohne neuen Sync"]
    NoRepeat["6. beweisen: kein neuer pnputil-Lauf"]
    Group["7. kleine Hardwaregruppe"]
    More["8. weitere Modelle am selben Image"]
    Rollout["9. breiter Rollout"]
    Rollback["bei Fehler: Zuordnung entfernen<br/>und Tombstone synchronisieren"]

    Lab --> Dry --> Pilot --> Evidence
    Evidence -->|"erfolgreich"| Reboot --> NoRepeat --> Group --> More --> Rollout
    Evidence -->|"Fehler"| Rollback
    Group -->|"Fehler"| Rollback
    More -->|"Fehler"| Rollback
```

### Minimale technische Abnahme pro Release

- [ ] Installation/Upgrade erhält bestehende Profile und Konfiguration.
- [ ] `/health/live` und `/health` unterscheiden Prozess und Readiness.
- [ ] korrupte Inventardatei blockiert nicht alle Inventare.
- [ ] ungültige Matchregel trifft keinen Client.
- [ ] ein Image kann mindestens zehn Profile enthalten.
- [ ] ein Client lädt nur Matchdateien plus tatsächlich treffende Payloads.
- [ ] zwei treffende Profile werden kombiniert.
- [ ] unterbrochener Payload-rsync behält Last-known-good.
- [ ] unterbrochener Archivcommit stellt das alte Profil wieder her.
- [ ] Profilentfernung erzeugt einen funktionierenden Cleanup-Tombstone.
- [ ] Windows-Task läuft als SYSTEM ohne Anmeldung.
- [ ] terminaler `pnputil`-Lauf löscht den Batch.
- [ ] normaler Folgeneustart führt keinen neuen Installationslauf aus.
- [ ] neuer LINBO-Sync erzeugt genau einen neuen Arbeitsauftrag.
- [ ] Read-only-Benutzer kann über die Upstream-API nichts mutieren.
- [ ] 7.3/7.4 werden nur als unterstützt markiert, wenn die jeweilige reale
      E2E-Matrix erfolgreich ist.

---

## 21. Betriebs-Runbook in Kurzform

### Neue Hardwareklasse aufnehmen

1. Client in LINBO mit funktionierender Cache-Partition starten.
2. Prüfen, ob `<hostname>_hwinfo.gz` auf dem Server vorhanden und aktuell ist.
3. Aus dem Inventar ein Modellprofil erzeugen.
4. OEM-Paket bevorzugt als ZIP/7z oder extrahierbare EXE importieren.
5. Prüfen, ob INF-Dateien enthalten sind; OEM-Setup und Zusatzsoftware werden
   nicht ausgeführt.
6. `match.conf` möglichst eng halten.
7. Profil demselben Golden Image wie die übrigen Hardwareklassen zuweisen.
8. Einen Pilotclient mit „Sync + Start“ testen.
9. LINBO- und Windows-Logs prüfen; erst danach breiter ausrollen.

### Treiberpaket aktualisieren

1. Aktuelles Profil sichern beziehungsweise Version/Checksum dokumentieren.
2. Neues Paket importieren; beim heutigen Mergeverhalten alte Reste beachten.
3. Matchzuordnung unverändert lassen, sofern das Modell gleich bleibt.
4. Pilotclient erneut synchronisieren.
5. Windows-Taskresultat und Driver Rank prüfen.
6. Bei Fehler altes Profil wiederherstellen oder Zuordnung entfernen.

### Profil stilllegen

1. Image-Zuordnung entfernen.
2. Prüfen, ob der Cleanup-Tombstone geschrieben wurde.
3. Betroffene Pilotclients synchronisieren und Cache-/Windows-Zielbereinigung
   prüfen.
4. Profil erst danach endgültig löschen.

---

## 22. API-Übersicht des Ist-Dienstes

Alle Routen liegen unter `/api/v1/drivers`.

| Methode | Route | Zweck |
|---|---|---|
| `POST` | `/create-profile-from-inventory` | Profil aus vorhandenem Serverinventar erzeugen |
| `GET` | `/available-images` | gültige QCOW2-Basisimages auflisten |
| `GET` | `/profiles` | alle Profile auflisten |
| `GET` | `/profiles/:name` | Profil-/Matchdetail lesen |
| `DELETE` | `/profiles/:name` | Profil transaktional löschen |
| `GET` | `/profiles/:name/files` | Payloaddateien auflisten |
| `POST` | `/profiles/:name/upload` | einzelne Payloaddatei hochladen |
| `POST` | `/profiles/:name/extract` | ZIP/7z/EXE prüfen und importieren |
| `GET` | `/profiles/:name/extraction-status` | aktuelle serverseitige Importstufe lesen |
| `DELETE` | `/profiles/:name/files` | einzelne Payloaddatei löschen |
| `GET/PUT` | `/profiles/:name/match-conf` | Matchregeln lesen oder atomisch ändern |
| `PUT/DELETE` | `/profiles/:name/image` | Image-Zuordnung setzen oder entfernen |
| `GET` | `/hwinfo/server` | native Serverinventare lesen |

Zusätzlich existieren `/health/live`, `/health` und der Download des
PowerShell-Bootstraps. Es existiert heute **kein** API-Endpunkt, der einen
LINBO-Sync startet oder einen LINBO-Client live abfragt.

---

## 23. Glossar

| Begriff | Bedeutung in diesem Dokument |
|---|---|
| Control Plane | Verwaltungsdienst, der Profile und Hooks erzeugt |
| Data Plane | tatsächlicher LINBO-rsync- und Client-Sync-Pfad |
| Golden Image | zentrales Windows-QCOW2, das auf viele Clients synchronisiert wird |
| Hardwareprofil | Matchregel plus Treiberpayload plus Image-Zuordnung |
| Companion-Datei | LINBO-Datei neben dem Image, zum Beispiel `.postsync`, `.driverpostsync`, `.reg` |
| DMI | Firmwaredaten wie Hersteller und Produktname des Rechners |
| Payload | INF/CAT/SYS und alle für den Treiber benötigten Begleitdateien |
| Driver Store | vertrauenswürdiger Windows-Speicher für Treiberpakete |
| Driver Rank | Windows-Regelwerk zur Wahl des geeignetsten Treibers |
| Tombstone | weiterhin verteilter Cleanup-Hook, obwohl keine Profile mehr aktiv sind |
| Last-known-good | letzte vollständig synchronisierte und aktivierte Cacheversion |
| Reconciliation | Sollzustand aus Profilen erneut berechnen und Artefakte angleichen |
| Server-only | hier standardmäßig: nach einmaligem generischem Golden-Image-Bootstrap nur noch serverseitig administrieren |

---

## 24. Belegstellen und weiterführende Dokumente

### In diesem Repository

- [Windows-Treiberablauf](WINDOWS-DRIVER-FLOW.md)
- [Referenzserver und reale Prüfungen](REFERENCE-SERVER.md)
- [Roadmap](ROADMAP.md)
- [Reverse-Proxy-Betrieb](REVERSE-PROXY.md)
- [Paketbau](../packaging/README.md)
- [Sicherheitsmodell](../SECURITY.md)
- [Serverprozess](../src/index.js)
- [REST-Routen](../src/routes/drivers.js)
- [Profil-, Archiv- und Hooklogik](../src/services/drivers.service.js)
- [Windows-Bootstrap](../windows/Install-LinboPatchlessTask.ps1)

### Offizielle Upstream-Quellen

- [linuxmuster-linbo7](https://github.com/linuxmuster/linuxmuster-linbo7)
- [gemergter `.driverpostsync`-PR #149](https://github.com/linuxmuster/linuxmuster-linbo7/pull/149)
- [gemergter früher Driver-Manager-PR #6 in linuxmuster-tools](https://github.com/linuxmuster/linuxmuster-tools/pull/6)
- [`linbo_download_image`: Companion-Download](https://github.com/linuxmuster/linuxmuster-linbo7/blob/main/src/linbofs/usr/bin/linbo_download_image#L147-L157)
- [`linbo_sync`: Reihenfolge von Postsync und Driverpostsync](https://github.com/linuxmuster/linuxmuster-linbo7/blob/main/src/linbofs/usr/bin/linbo_sync#L537-L542)
- [linuxmuster-tools](https://github.com/linuxmuster/linuxmuster-tools)
- [vorhandener Treiber-WIP in linuxmuster-tools](https://github.com/linuxmuster/linuxmuster-tools/blob/lmn74/usr/lib/python3/dist-packages/linuxmusterTools/linbo/WIP/drivers.py)
- [linuxmuster-api](https://github.com/linuxmuster/linuxmuster-api)
- [LINBO-Router der linuxmuster-api](https://github.com/linuxmuster/linuxmuster-api/blob/lmn74/usr/lib/python3/dist-packages/linuxmusterApi/routers_v1/linbo.py)
- [linuxmuster-webui7](https://github.com/linuxmuster/linuxmuster-webui7)
- [LINBO-WebUI-Plugin](https://github.com/linuxmuster/linuxmuster-webui7/tree/lmn74/usr/lib/linuxmuster-webui/plugins/lmn_linbo4)
- [linuxmuster-Dokumentation](https://github.com/linuxmuster-docs/main)
- [linuxmuster-Paketrepository](https://github.com/linuxmuster/deb)

---

## 25. Die wichtigste Architekturentscheidung in einem Satz

> **Upstream sollte nicht den Node-Dienst in den LINBO-Clientpfad einbauen,
> sondern den bereits bewährten Hook- und Windows-Ablauf als stabilen Vertrag
> behalten, die serverseitige Domänenlogik in `linuxmuster-tools` bündeln,
> diese über die authentifizierte `linuxmuster-api` anbieten und in der
> `linuxmuster-webui7` sowie einer Server-CLI bedienen.**
