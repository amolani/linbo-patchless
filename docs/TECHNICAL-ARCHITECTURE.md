# Technische Architektur der nativen LINBO-Treiberintegration

> Stand: 15. Juli 2026<br>
> Zielzweige: `linuxmuster-tools:lmn74` und `linuxmuster-api:lmn74`<br>
> Status: transplantierbarer Integrationsstand, noch kein veröffentlichtes
> linuxmuster-Paket

Dieses Dokument beschreibt ausschließlich die native Zielarchitektur. Der
Branch startet keinen eigenen Dienst, öffnet keinen zusätzlichen Port und
enthält keine eigenständige Paketierung. Die Dateien unter `native/` spiegeln
bereits ihre Zielpfade in den offiziellen linuxmuster-Repositories.

Der praktisch bestätigte Stand `v1.1.1` bleibt auf `main` der
Kompatibilitäts-Oracle für Profil-, Hook- und Windows-Datenvertrag. Die
Python-Portierung besitzt eigene Unit- und Vertragstests; ein echter
`Sync + Start` nach der Transplantation bleibt dennoch eine notwendige
Abnahme.

## 1. Systemgrenze in einem Bild

```mermaid
flowchart LR
    Admin["Globaler Administrator"]
    WebUI["zukünftiges<br/>linuxmuster-webui7-Modul"]
    API["linuxmuster-api<br/>JWT · RoleChecker(G) · Pydantic"]
    Manager["LinboDriverManager<br/>linuxmuster-tools"]
    Inventory["LINBO-Inventar<br/>*_hwinfo.gz · devices.csv"]
    Profiles["/srv/linbo/drivers<br/>Profile · Regeln · INF-Payload"]
    Images["/srv/linbo/images<br/>QCOW2 · driverpostsync"]
    Rsync["vorhandener<br/>LINBO-rsync"]
    Linbo["Client in LINBO<br/>DMI-Match · selektiver Sync"]
    Offline["Windows unter /mnt<br/>C:\\Drivers\\LINBO"]
    Task["Windows SYSTEM-Task<br/>pnputil"]

    Admin --> WebUI
    Admin --> API
    WebUI --> API
    API --> Manager
    Inventory --> Manager
    Manager --> Profiles
    Manager --> Images
    Profiles --> Rsync
    Images --> Rsync
    Rsync --> Linbo
    Linbo --> Offline
    Offline --> Task
```

Die Verwaltungsebene endet nach dem Schreiben der Profile und Companion-Hooks.
Beim späteren Client-Sync ist kein zusätzlicher Serverprozess im Datenpfad:
LINBO verwendet seinen vorhandenen rsync- und Hook-Mechanismus.

## 2. Zuständigkeiten

| Schicht | Zuständig | Nicht zuständig |
|---|---|---|
| `linuxmuster-api` | bestehende Anmeldung, globale Rollenprüfung, Requestmodelle, HTTP-Status | Profile direkt lesen oder Dateien unter `/srv/linbo` schreiben |
| `linuxmuster-tools` | Inventar, Regeln, Profile, Zuweisungen, Locks, Transaktionen, Hook-Rendering | HTTP, Browseroberfläche, eigene Benutzerverwaltung |
| `linuxmuster-linbo7` | Companion-Download, Restore, Mount, Sourcen des Hooks, rsync zum Client | Profil-CRUD oder Admin-Workflow |
| Windows-Bootstrap | geschützter Startup-Task, ACL-Prüfung, einmaliger `pnputil`-Lauf | serverseitige Auswahl eines Hardwareprofils |
| zukünftige WebUI | Bedienung über die authentifizierte API | direkter Dateisystemzugriff |

Die API ruft ausschließlich die öffentliche Fassade
`LinboDriverManager` auf. Dadurch können spätere CLI-, Worker- und
WebUI-Aufrufer dieselben Regeln verwenden.

## 3. Code- und Repositoryschnitt

```text
native/
├── linuxmuster-tools/
│   └── usr/lib/python3/dist-packages/linuxmusterTools/linbo/
│       ├── driver_matching.py     striktes match.conf-Schema
│       ├── driver_storage.py      sichere, begrenzte Dateiprimitiven
│       ├── driver_inventory.py    hwinfo.gz und devices.csv
│       ├── driver_hooks.py        Image-Zuweisung und Hook-Transaktion
│       ├── drivers.py             öffentliche LinboDriverManager-Fassade
│       └── pytests/
└── linuxmuster-api/
    └── usr/lib/python3/dist-packages/linuxmusterApi/
        ├── routers_v1/linbo_driver_schemas.py
        ├── routers_v1/linbo_drivers.py
        └── pytests/test_linbo_drivers.py
```

Abhängigkeiten innerhalb des Tools-Overlays:

```mermaid
flowchart TD
    Facade["drivers.py<br/>öffentliche Fassade"]
    Match["driver_matching.py"]
    Store["driver_storage.py"]
    Inventory["driver_inventory.py"]
    Hooks["driver_hooks.py"]

    Facade --> Match
    Facade --> Store
    Facade --> Inventory
    Facade --> Hooks
    Inventory --> Store
    Hooks --> Match
    Hooks --> Store
```

Die drei Tools-Commits sind reviewbar geschichtet, für eine direkte
Transplantation aber gemeinsam zu übernehmen: Die finale Fassade importiert
Inventar- und Hook-Modul.

## 4. Domänenmodell

Ein Profil beschreibt eine Hardwareklasse. Ein Image darf viele Profile
verwenden. Im aktuellen Format gehört ein Profil genau zu höchstens einem
Image; mehrere Profile können jedoch dasselbe Image referenzieren.

```mermaid
erDiagram
    INVENTORY ||--o| PROFILE : "erzeugt Vorschlag"
    PROFILE }o--o| IMAGE : "image.conf"
    IMAGE ||--o| DRIVERPOSTSYNC : "besitzt Companion"

    INVENTORY {
        string hostname
        string vendor
        string product
        string version
        list hardware_ids
        string status
    }
    PROFILE {
        string name
        string vendor
        list products
        string image
        list payload_files
    }
    IMAGE {
        string name
        string qcow2
    }
```

Beispiel auf dem Server:

```text
/srv/linbo/drivers/
├── LENOVO_21L4/
│   ├── match.conf
│   ├── image.conf
│   └── drivers/.../*.inf
├── DELL_0A12/
│   ├── match.conf
│   ├── image.conf
│   └── payload/.../*.inf
└── .driver-profiles.lock

/srv/linbo/images/win11/
├── win11.qcow2
└── win11.driverpostsync
```

Kanonische Regel:

```ini
[match]
vendor = LENOVO
product = 21L4
product = 21L5
```

Nur `vendor` und wiederholte `product`-Einträge sind zulässig. Leere,
unbekannte oder mehrdeutige Regeln scheitern geschlossen. Lesbare alte Aliase
werden unter Lock migriert, bevor ein Profil veröffentlicht werden darf.

## 5. Verwaltungsablauf

### 5.1 Inventar lesen und Profil anlegen

```mermaid
sequenceDiagram
    actor Admin
    participant API as linuxmuster-api
    participant M as LinboDriverManager
    participant Inv as hwinfo.gz/devices.csv
    participant FS as /srv/linbo/drivers

    Admin->>API: GET /v1/linbo/drivers/inventory
    API->>API: AuthenticatedUser + RoleChecker("G")
    API->>M: list_inventory()
    M->>Inv: begrenzt und ohne Symlinkfolge lesen
    Inv-->>M: DMI, PCI, USB, Hostmetadaten
    M-->>API: normalisierte Inventare
    API-->>Admin: 200 JSON

    Admin->>API: POST /profiles/from-inventory
    API->>M: create_profile_from_inventory(host, name)
    M->>M: Name und DMI-Regel validieren
    M->>FS: Lock + temporäres Verzeichnis + atomische Aktivierung
    M-->>API: Profilansicht
    API-->>Admin: 201 Created
```

Die Profilerstellung legt noch keine Treiber automatisch aus einem Archiv ab.
Bis die sichere Import-/Jobschicht portiert ist, wird eine geprüfte INF-Payload
über einen kontrollierten administrativen Serverprozess hinzugefügt.

### 5.2 Profil einem Image zuweisen

```mermaid
flowchart TD
    A["PUT Profil/Image"] --> B{"Profil und QCOW2 gültig?"}
    B -- nein --> X["400/404, keine Mutation"]
    B -- ja --> C["gemeinsamen Lock halten"]
    C --> D["Legacy-Regel gegebenenfalls<br/>kanonisch migrieren"]
    D --> E["alle Zuweisungen für das Image scannen"]
    E --> F["neuen deterministischen Hook rendern"]
    F --> G["image.conf atomisch ersetzen"]
    G --> H["driverpostsync atomisch ersetzen + chmod 0755"]
    H --> I{"alles erfolgreich?"}
    I -- ja --> J["Lock lösen, Ergebnis liefern"]
    I -- nein --> K["vorherigen Profil- und Hookzustand wiederherstellen"]
    K --> L["Konflikt/Rollbackfehler melden"]
```

Ein fremder Hook oder ein Symlink wird niemals still übernommen. Wenn die
letzte Zuordnung entfernt wird, schreibt der Manager einen Cleanup-Tombstone.
Bloßes Löschen wäre unsicher, weil eine ältere Companion-Datei im Clientcache
verbleiben kann.

## 6. Clientablauf bei `Sync + Start`

```mermaid
sequenceDiagram
    participant L as LINBO Client
    participant R as Server-rsync
    participant H as driverpostsync
    participant W as Windows unter /mnt
    participant T as SYSTEM-Task

    L->>R: Image und Companion-Dateien synchronisieren
    R-->>L: image.driverpostsync
    L->>W: Image restoren und unter /mnt mounten
    L->>H: Hook sourcen
    H->>R: nur match.conf aller zugeordneten Profile
    R-->>H: kleine Regeln
    H->>H: lokales DMI lesen und streng vergleichen

    alt mindestens ein vollständiger Match
        H->>R: nur passende Profilpayloads per rsync
        R-->>H: INF-Verzeichnisse
        H->>H: temporären Cache vollständig aktivieren
        H->>W: C:\\Drivers\\LINBO ersetzen
        H->>W: pnputil-install.cmd erzeugen
        H->>W: festen RunOnce-Fallback registrieren
    else kein Match
        H->>H: protokollieren, keine fremde Payload kopieren
    end

    L->>W: unmounten und Windows starten
    W->>T: Tasktrigger AtStartup
    T->>T: Eigentümer und ACLs prüfen
    T->>W: pnputil /add-driver /subdirs /install
```

Der Hook lädt große Profile erst nach dem DMI-Match. Damit erhält ein Client
nicht die Treiber aller Hardwareklassen, obwohl sie dasselbe Golden Image
verwenden.

## 7. Windows-Lebenszyklus

```mermaid
stateDiagram-v2
    [*] --> GoldenPrepared: Bootstrap einmal als Administrator
    GoldenPrepared --> Synced: LINBO schreibt Payload + Batch
    Synced --> Installing: Windows-Start als SYSTEM
    Installing --> Ready: Code 0, 259, 1641 oder 3010
    Installing --> Retry: anderer Fehler
    Retry --> Installing: nächster Windows-Start
    Ready --> IdleBoot: Batch entfernt
    IdleBoot --> IdleBoot: weitere normale Neustarts
    IdleBoot --> Synced: erneuter LINBO-Sync
```

Der permanente Task wird nicht nach jeder Installation gelöscht. Er beendet
sich ohne Batch sofort. Dadurch werden Treiber bei normalen Neustarts nicht
ständig neu installiert; ein neuer LINBO-Sync erzeugt bewusst einen neuen
einmaligen Batch.

Bootkritische Storage-Treiber liegen außerhalb dieses Ablaufs: Windows muss den
Task Scheduler erreichen können. Solche Treiber benötigen das Golden Image oder
einen getrennten Offline-DISM-Prozess.

## 8. Rein serverseitige Nutzung

Eine WebUI ist für den Kern nicht erforderlich. Nach Upstream-Einbindung kann
ein vertrauenswürdiger Administrator die Fassade direkt aus Python verwenden:

```python
from linuxmusterTools.linbo import LinboDriverManager

manager = LinboDriverManager()
inventory = manager.get_inventory("client01", include_devices=True)
profile = manager.create_profile_from_inventory(
    hostname="client01",
    name="LENOVO_21L4",
)
manager.set_profile_image("LENOVO_21L4", "win11")
```

Der serverseitige Ablauf ist:

1. vorhandenes LINBO-Inventar lesen;
2. Profil und kanonische Regel erzeugen;
3. geprüfte INF-Payload in das Profil einbringen;
4. Image zuweisen und Hook transaktional veröffentlichen;
5. Hook und Dateirechte prüfen;
6. auf einem Testclient `Sync + Start` ausführen.

Direkte Aufrufer umgehen die HTTP-Rollenprüfung. Sie dürfen deshalb nur in
einem bereits privilegierten administrativen Kontext laufen.

## 9. Nebenläufigkeit und Dateisicherheit

```mermaid
flowchart LR
    API1["API Worker 1"] --> Lock["fcntl-Lock<br/>.driver-profiles.lock"]
    API2["API Worker 2"] --> Lock
    CLI["CLI/Worker"] --> Lock
    Lock --> Profile["Profilmutation"]
    Lock --> Hook["Hookmutation"]
    Profile --> Temp1["Temp + fsync"]
    Hook --> Temp2["Temp + fsync + chmod"]
    Temp1 --> Rename1["os.replace"]
    Temp2 --> Rename2["os.replace"]
```

Wesentliche Schutzmaßnahmen:

- syntaktisch enge Profil- und Imagenamen;
- `O_NOFOLLOW` und `fstat` für begrenzte Steuerdateien;
- keine Symlink-Payloads;
- feste Größenlimits für Inventar und Konfiguration;
- atomische Ersetzung mit Verzeichnis-`fsync`;
- gemeinsamer Prozess-Lock für Profil, Zuweisung und Hook;
- Wiederherstellung des Vorzustands bei Transaktionsfehlern;
- eindeutiger Ownership-Header für verwaltete Hooks.

Ein installierter älterer Writer darf nicht parallel aktiv sein, da er den
neuen gemeinsamen Lock nicht kennt.

## 10. Vertrauensgrenzen

```mermaid
flowchart TB
    Internet["nicht vertrauenswürdige Netze"]
    Auth["bestehende linuxmuster<br/>Transport- und API-Authentifizierung"]
    Admin["globaler Administrator"]
    Domain["LinboDriverManager"]
    ServerFS["privilegierter Server-Dateibaum"]
    Client["LINBO + offline Windows"]
    System["Windows SYSTEM"]

    Internet -. kein neuer Listener .-> Auth
    Admin --> Auth
    Auth --> Domain
    Domain --> ServerFS
    ServerFS --> Client
    Client --> System
```

Profile und Hooks sind sicherheitsrelevanter administrativer Inhalt. Der
Windows-Task führt ausschließlich den festen Batchpfad aus und prüft dessen
ACLs. Dennoch dürfen nur vertrauenswürdige, zur Zielversion passende und
signierte INF-Pakete in Profile gelangen. Details stehen in
[SECURITY.md](../SECURITY.md).

## 11. Fehlerfälle und erwartetes Verhalten

| Fehler | Verhalten |
|---|---|
| ungültige oder zu breite Matchregel | Profil wird nicht publiziert beziehungsweise clientseitig übersprungen |
| fehlendes Inventar | 404/kein Profil, keine Mutation |
| unvollständiges oder gepunktetes Image | Zuweisung abgelehnt |
| fremder `.driverpostsync` | Konflikt, niemals überschreiben |
| Symlink an Profil, Hook oder Steuerdatei | geschlossen ablehnen |
| Payload-Download bricht ab | letzten vollständigen Clientcache behalten |
| Hook-Schreiben scheitert | Zuweisung zurückrollen und Fehler melden |
| kein passendes Profil | protokollieren, keine Treiber kopieren |
| Windows-Task fehlt | kontrollierter RunOnce-Fallback, nicht vollautomatisch |
| unsichere Windows-ACL | Runner beendet vor Batch mit Code 5 |
| `pnputil` liefert 259 | terminal idempotent; Batch entfernen |

## 12. Upstream-PR-Reihenfolge

```mermaid
flowchart LR
    T1["PR 1 · linuxmuster-tools<br/>Matching · Storage · Inventory"]
    T2["gleicher Tools-PR<br/>Hooks · Manager-Fassade"]
    Rel["Tools-Paketversion<br/>veröffentlichen"]
    API["PR 2 · linuxmuster-api<br/>Schemas · Router · Dependency"]
    Jobs["Folge-PR<br/>Archive · Jobs · Recovery"]
    UI["Folge-PR<br/>linuxmuster-webui7"]
    Boot["Folgeentscheidung<br/>linuxmuster-linbo7 Bootstrap"]

    T1 --> T2 --> Rel --> API
    API --> Jobs
    API --> UI
    T2 --> Boot
```

Direkter Handoff:

1. alle drei `feat(tools)`-Commits nach `linuxmuster-tools:lmn74`
   übernehmen;
2. `from .drivers import *` im vorhandenen LINBO-Paket aktivieren;
3. Tests, echten Paketimport, Changelog und Releaseversion abschließen;
4. danach den API-Commit übernehmen, Router unter `/v1` einbinden und
   `linuxmuster-tools7` auf genau diese Releaseversion anheben.

Die exakten Schritte stehen in
[TRANSPLANT-CHECKLIST.md](../native/TRANSPLANT-CHECKLIST.md).

## 13. Noch nicht Bestandteil dieses Branches

- Archiv-Upload und sichere Extraktion;
- persistente Hintergrundjobs und Recovery;
- native WebUI;
- feinere Schul-/Mandantenrollen;
- INF-Hardware-ID-Vorschau;
- offiziell festgelegter Auslieferungspfad des Windows-Bootstraps;
- allgemeine Komposition mehrerer unabhängiger `.driverpostsync`-Fragmente.

Diese Lücken sind bewusst sichtbar. Der vorhandene Kern soll zunächst die
kleinste reviewbare serverseitige Einheit liefern: Inventar lesen, Profile
strikt verwalten, viele Hardwareklassen einem Image zuordnen und den
LINBO-Hook sicher publizieren.

## 14. Abnahme

Vor einem produktiven Merge sind vier Ebenen zu prüfen:

1. **Unit – bestätigt:** Ruff, Tools-, API- und Windows-Vertragstests dieses
   Branches.
2. **Transplant – auf dem Referenzserver bestätigt:** echte Manager-/Router-
   Imports in den installierten Tools-/API-Paketpfaden.
3. **Server – bestätigt:** isolierter Hook-Lebenszyklus, offizielle API,
   JWT/RBAC, Inventar und echtes Profil-CRUD; reale Image-Hooks blieben
   unberührt.
4. **Client – offen:** echter `Sync + Start` mit signierter Payload und
   Testimage, anschließend Windows-Task, ACL, Treiberlog, Gerätemanager und ein
   weiterer Neustart.

Der auf `v1.1.1` bestätigte Lauf mit 156 erkannten und 143 hinzugefügten
Treiberpaketen validiert den beibehaltenen Datenvertrag. Er ersetzt nicht die
vierte Abnahmeebene nach Einbau der nativen Module.
