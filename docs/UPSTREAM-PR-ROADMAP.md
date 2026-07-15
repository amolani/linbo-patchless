# Upstream-PR-Roadmap für native LINBO-Windows-Treiber

Stand: 15. Juli 2026

Dieses Dokument beschreibt, welche Pull Requests aus dem funktionierenden
`linbo-patchless`-Prototyp entstehen müssen, damit die Funktion ohne eigenen
Patchless-Dienst nativ über linuxmuster.net und LINBO bereitgestellt wird. Es
ist zugleich Arbeitsreihenfolge, Abnahmeliste und Vorlage für die jeweiligen
PR-Beschreibungen.

## 1. Kurzantwort

Für einen kleinen, serverseitig nutzbaren MVP sind zwei Code-PRs erforderlich:

1. `linuxmuster-tools`: Profile, Inventar, Matching, Image-Zuweisung und
   `.driverpostsync`-Erzeugung;
2. `linuxmuster-api`: authentifizierte REST-Routen als dünne Schicht über den
   Tools-Manager.

Für einen vollständig administrierbaren Ablauf kommen anschließend hinzu:

3. `linuxmuster-linbo7`: unterstützte Auslieferung des einmaligen
   Windows-Bootstraps;
4. `linuxmuster-tools`: sicherer Archivimport und persistente Jobs;
5. `linuxmuster-api`: wiederaufnehmbare Upload- und Job-Routen;
6. `linuxmuster-webui7`: Profilverwaltung und anschließend Uploadfortschritt;
7. `linuxmuster-docs`: offizielle Administrator-Dokumentation.

Der eigentliche Transport und Aufruf von `<image>.driverpostsync` ist in
`linuxmuster-linbo7` bereits enthalten. Dafür darf kein zweiter, inhaltlich
gleicher PR erstellt werden.

| Nr. | Zielrepository | Inhalt | Stand dieses Arbeitsbranches | Blocker |
|---:|---|---|---|---|
| 1 | `linuxmuster-tools` | Driver-Core | **einreichbar** | Maintainer-Entscheidung zu Pfad und Hook-Ownership |
| 2 | `linuxmuster-api` | Core-REST-API | **einreichbar als Draft** | veröffentlichte Tools-Mindestversion |
| 3 | `linuxmuster-linbo7` | Windows-Bootstrap | Referenzskript fertig, Upstream-Integration offen | Name/Vertrag gemeinsam bestätigen |
| 4 | `linuxmuster-tools` | Archive und Jobs | noch zu implementieren | Extractor- und Worker-Konzept |
| 5 | `linuxmuster-api` | Upload- und Job-API | noch zu implementieren | PR 4 plus Tools-Release |
| 6a | `linuxmuster-webui7` | Profilverwaltung | noch zu implementieren | Tools-Core |
| 6b | `linuxmuster-webui7` | Uploadfortschritt | noch zu implementieren | PR 4 und PR 5 |
| 7 | `linuxmuster-docs` | offizielle Anleitung | Workbench-Doku vorhanden | veröffentlichte Verträge und Client-Abnahme |

## 2. Zielarchitektur

```mermaid
flowchart TB
    A["Admin"]
    API["linuxmuster-api<br/>JWT + RoleChecker G"]
    UI["linuxmuster-webui7<br/>Ajenti + lm:linbo:drivers"]
    TOOLS["linuxmuster-tools<br/>LinboDriverManager"]
    INV["LINBO-Inventar<br/>*_hwinfo.gz + devices.csv"]
    STORE["/srv/linbo/drivers<br/>Profile + Payloads"]
    IMAGES["/srv/linbo/images<br/>*.driverpostsync"]
    LINBO["LINBO Sync<br/>DMI-Match im linbofs"]
    WIN["Windows<br/>SYSTEM-Task + pnputil"]

    A --> API
    A --> UI
    API --> TOOLS
    UI --> TOOLS
    INV --> TOOLS
    TOOLS --> STORE
    TOOLS --> IMAGES
    STORE --> LINBO
    IMAGES --> LINBO
    LINBO --> WIN
```

Wichtige Grenzen:

- `linuxmuster-tools` besitzt die Fachlogik und alle Schreibzugriffe auf
  Profile und generierte Hooks.
- `linuxmuster-api` validiert HTTP-Anfragen, prüft die vorhandene
  linuxmuster-Anmeldung und delegiert an `LinboDriverManager`.
- Die WebUI verwendet ihre vorhandene Ajenti-Anmeldung und delegiert ebenfalls
  an `LinboDriverManager`. Der Browser erhält keinen festen API-Key und greift
  nicht direkt auf Port 8001 zu.
- `linuxmuster-linbo7` transportiert und startet den Hook, erzeugt dessen
  Inhalt aber nicht.
- Windows installiert nur die beim Offline-Sync bereitgestellten, zur lokalen
  Hardware passenden INF-Treiber.

Nicht mehr Teil des Zielbilds sind ein eigener Node-/FastAPI-Dienst, Port 3001,
ein Patchless-API-Key, ein separates Patchless-Benutzermodell oder ein eigenes
`linbo-patchless.deb`.

## 3. Geprüfte Ausgangsbasis

| Repository | Zielbranch | geprüfter Stand |
|---|---|---|
| `linuxmuster/linuxmuster-tools` | `lmn74` | `2132f37`, Tag `v7.4.8` |
| `linuxmuster/linuxmuster-api` | `lmn74` | `7a5a327`, Tag `v7.4.4` |
| `linuxmuster/linuxmuster-webui7` | `lmn74` | `ba4d801` |
| `linuxmuster/linuxmuster-linbo7` | `main` | `4f0fc7b`, Version 7.4.5 |
| `linuxmuster-docs/main` | `master` | `eb3087f` |

Der Native-Core dieses Arbeitsbranches wurde außerdem reversibel auf dem
zurückgesetzten Referenzserver geprüft:

- linuxmuster.net 7.4;
- `linuxmuster-tools7` 7.4.6;
- `linuxmuster-api7` 7.4.3;
- `linuxmuster-linbo7` 7.4.5;
- Python 3.14.4;
- offizieller API-Dienst mit bestehender JWT-/Rollenprüfung;
- echtes LINBO-Inventar, Profil-CRUD und Image-Erkennung;
- isolierter Hook-Lebenszyklus ohne Änderung realer Image-Hooks.

Die lokalen Vertragstests umfassen derzeit:

- 94 Tests für `linuxmuster-tools`;
- 39 Tests für `linuxmuster-api`;
- 3 Tests für den Windows-Bootstrap;
- insgesamt 136 Tests.

Eine vollständige native Client-Abnahme mit veröffentlichten Upstream-Paketen,
einem signierten INF-Treiberpaket und `Sync + Start` bleibt vor dem stabilen
Rollout erforderlich.

## 4. Vor den PRs: ein gemeinsames Architektur-Issue

Vor oder gleichzeitig mit dem ersten Draft-PR sollte ein kurzes Tracking-Issue
in dem von den Maintainern gewünschten Repository eröffnet werden.

Vorgeschlagener Titel:

```text
Architecture: native model-based Windows driver delivery through LINBO
```

In diesem Issue müssen folgende Entscheidungen sichtbar festgehalten werden:

1. `/srv/linbo/drivers` ist der kanonische Profil- und Payload-Pfad.
2. Die kanonische `match.conf` verwendet genau `vendor` und wiederholte
   `product`-Einträge.
3. `<image>.driverpostsync` ist im MVP ein von `linuxmuster-tools` verwalteter
   Companion-Hook; handgeschriebene Anpassungen bleiben in `<image>.postsync`.
4. Fremde `.driverpostsync`-Dateien werden nie überschrieben. Ein Konflikt
   bricht mit einer eindeutigen Fehlermeldung ab.
5. Der erste API-/WebUI-Stand ist nur für globale Administratoren freigegeben,
   bis ein belastbares Schul- oder Mandantenmodell existiert.
6. Der Windows-Bootstrap bleibt opt-in: Er wird einmal im Golden Image
   eingerichtet und nicht ungefragt in jedes Windows installiert.
7. Die getesteten Namen für Task, Marker und Pfade werden im ersten MVP
   beibehalten oder nur gemeinsam in Tools und LINBO umbenannt.

Die ersten beiden Draft-PRs können bereits parallel zur Diskussion vorbereitet
werden. Die Punkte 1 und 3 müssen aber vor dem produktiven Merge entschieden
sein.

## 5. Abhängigkeiten und Merge-Reihenfolge

```mermaid
flowchart LR
    I["Architektur-Issue"] --> T1["PR 1<br/>Tools-Core"]
    I --> L1["PR 3<br/>Windows-Bootstrap"]
    T1 --> TR1["Tools-Release"]
    TR1 --> A1["PR 2<br/>API-Core"]
    TR1 --> W1["PR 6a<br/>WebUI-Profile"]
    T1 --> T2["PR 4<br/>Tools Archive + Jobs"]
    T2 --> TR2["Tools-Release"]
    TR2 --> A2["PR 5<br/>API Upload + Jobs"]
    A2 --> W2["PR 6b<br/>WebUI Upload"]
    A1 --> D["PR 7<br/>Offizielle Doku"]
    L1 --> D
    W1 --> D
    W2 --> D
```

Empfohlene Reihenfolge:

1. Architektur-Issue eröffnen;
2. Tools-Core als Draft-PR eröffnen;
3. Windows-Bootstrap parallel als Draft-PR eröffnen;
4. Tools-Core mergen und als Paket veröffentlichen;
5. API-Core mit exakt dieser Tools-Mindestversion mergen;
6. WebUI-Profilverwaltung ergänzen;
7. Archive und persistente Jobs in Tools implementieren;
8. Upload-/Job-Routen in der API ergänzen;
9. Upload-/Extraktionsfortschritt in der WebUI ergänzen;
10. nach Paket- und Client-Abnahme die offizielle Doku mergen.

## 6. PR 1 – `linuxmuster-tools`: nativer Driver-Core

### Ziel

Repository und Branch:

```text
linuxmuster/linuxmuster-tools:lmn74
```

Vorgeschlagener Branch und Titel:

```text
feature/linbo-driver-profiles
feat(linbo): add native Windows driver profile management
```

Dieser PR ist im aktuellen Arbeitsbranch implementiert und testbar. Er sollte
als ein PR mit drei logisch getrennten Commits eingereicht werden:

1. Matching, sichere Speicherung und Inventar;
2. transaktionale Image-Zuweisung und Hook-Publisher;
3. öffentliche `LinboDriverManager`-Fassade.

Die drei Commits erleichtern das Review, bilden aber gemeinsam die kleinste
direkt nutzbare Einheit. Der letzte Commit importiert die vorherigen Module.

### Zu übernehmende Dateien

Aus `native/linuxmuster-tools/` in dieselben relativen Upstream-Pfade kopieren:

```text
usr/lib/python3/dist-packages/linuxmusterTools/linbo/
├── driver_matching.py
├── driver_storage.py
├── driver_inventory.py
├── driver_hooks.py
├── drivers.py
└── pytests/
    ├── __init__.py
    ├── test_driver_matching.py
    ├── test_driver_storage.py
    ├── test_driver_inventory.py
    ├── test_driver_hooks.py
    └── test_drivers.py
```

`pytests/conftest.py` aus diesem Arbeitsrepository ist eine reine
Workbench-Hilfe: Es entfernt geladene `linuxmusterTools`-Module und injiziert
künstliche Namespace-Packages, weil das Overlay die upstream-eigenen
`__init__.py`-Dateien absichtlich nicht dupliziert. Diese Datei darf nicht
unverändert in Upstream kopiert werden. Dort werden die Tests gegen das echte
Paket ausgeführt; falls überhaupt ein `conftest.py` nötig ist, darf es nur den
im Repository üblichen `sys.path`-Bootstrap enthalten.

Zusätzlich ändern:

```text
usr/lib/python3/dist-packages/linuxmusterTools/linbo/__init__.py
debian/changelog
usr/lib/python3/dist-packages/linuxmusterTools/linbo/README.md
```

In `linbo/__init__.py` wird der produktive Export bei den anderen LINBO-Modulen
ergänzt:

```python
from .drivers import *
```

Die alte auskommentierte WIP-Zeile wird entfernt. Aus den internen Modulen
werden keine zusätzlichen Wildcard-Exports angelegt. `drivers.py` exportiert
bewusst nur:

```python
__all__ = ["DriverProfileAssignedError", "LinboDriverManager"]
```

`linbo/WIP/drivers.py` bleibt im ersten PR unangetastet und wird nicht
importiert. Eine spätere Löschung sollte erst nach Prüfung möglicher expliziter
Fremdimporte erfolgen.

### Fachlicher Umfang

- sichere Profilnamen und Pfadvalidierung;
- atomare Schreibvorgänge und gemeinsames `fcntl`-Lock;
- kanonische `match.conf` mit einem `vendor` und bis zu 256 wiederholten
  `product`-Einträgen;
- lesende Kompatibilität für `sys_vendor` und `product_name`; eine Migration
  wird erst bei `update_match` beziehungsweise vor einer Image-Zuweisung unter
  Lock geschrieben;
- Inventar aus `/var/log/linuxmuster/linbo/*_hwinfo.gz` und optional
  `devices.csv`;
- idempotente Profilerstellung aus einem Host-Inventar;
- mehrere Hardwareprofile pro Golden Image;
- persistente Zuweisung über `<profile>/image.conf`;
- deterministische Erzeugung von `<image>.driverpostsync`;
- atomischer Rollback, falls die Veröffentlichung fehlschlägt;
- Ablehnung fremder oder per Symlink manipulierter Hooks;
- Cleanup-Tombstone nach Entfernen der letzten Profilzuweisung;
- Reconcile nur für eindeutig verwaltete Hooks.

### Debian- und Dateisystemdetails

- `debian/install` muss nicht geändert werden; `usr/* usr/` nimmt die neuen
  Module und Tests bereits auf.
- Für den Core werden keine neuen Laufzeitabhängigkeiten benötigt.
- `Architecture: all` bleibt bestehen.
- Python-Dateien bleiben Modus 0644.
- Der erzeugte Hook wird vom Code mit Modus 0755 geschrieben.
- `match.conf` und `image.conf` werden mit Modus 0644 geschrieben.
- Profilverzeichnisse fordern beim Anlegen 0755 an; der effektive Modus folgt
  der Prozess-`umask`. Der gemeinsame Lock wird explizit auf 0600 gesetzt.
- `/srv/linbo/drivers` wird bei der ersten Mutation sicher angelegt. Falls die
  Maintainer eine explizite Paketinstallation wünschen, nur Folgendes in
  `debian/postinst` ergänzen:

  ```bash
  install -d -o root -g root -m 0755 /srv/linbo/drivers
  ```

- Kein rekursives `chown` oder `chmod` über bestehende Payloads ausführen.
- Ein `postrm` darf Profile, Payloads oder Image-Hooks nicht löschen.
- Das Paket-Upgrade selbst führt kein automatisches Reconcile aus.

Die API-Serviceunit besitzt aktuell keine `User=`-/`Group=`-Direktive und läuft
damit als root. Wenn die Maintainer später einen eigenen Servicebenutzer
einführen, müssen Ownership und Schreibrechte in einem getrennten Hardening-PR
gelöst werden.

### Nicht in diesen PR

- Upload großer Archive;
- ZIP-/7z-/Inno-Setup-Extraktion;
- Hintergrundjobs oder Worker;
- HTTP-Routen;
- WebUI;
- neuer systemd-Dienst;
- neuer API-Key;
- neue LINBO-Downloadlogik.

### Tests und Abnahme

```bash
PYTHONPATH=usr/lib/python3/dist-packages \
  python3 -m pytest -q \
  usr/lib/python3/dist-packages/linuxmusterTools/linbo/pytests

PYTHONPATH=usr/lib/python3/dist-packages \
  python3 -c \
  'from linuxmusterTools.linbo import LinboDriverManager, DriverProfileAssignedError'

python3 -m compileall -q \
  usr/lib/python3/dist-packages/linuxmusterTools/linbo
```

Zusätzlich:

- `make deb` ausführen;
- Paketinhalt und Dateimodi mit `dpkg-deb -c` prüfen;
- installierten Import mit `/opt/linuxmuster/bin/python3` prüfen;
- generierte Hooks mit `/bin/sh -n` prüfen;
- ein Upgrade über vorhandene Profile testen;
- bestätigen, dass ein Upgrade ohne Admin-Aktion keine Hooks umschreibt;
- die erste veröffentlichte Paketversion mit vollständigem
  `LinboDriverManager` notieren.

Akzeptanzkriterien:

- alle 94 Tools-Tests sind grün;
- gemischte oder ungültige Match-Schemata scheitern geschlossen;
- Symlinks und Spezialdateien werden nicht verfolgt;
- viele Profile eines Images erscheinen stabil sortiert im Hook;
- fremde Hooks werden niemals überschrieben;
- beim letzten Unassign entsteht ein Tombstone;
- ein noch zugewiesenes Profil kann nicht still gelöscht werden;
- Python 3.12 und Python 3.14 sind Teil der Testmatrix.

### PR-Beschreibung in einem Absatz

```text
This PR moves hardware inventory parsing, strict DMI profile matching,
filesystem-safe profile storage and transactional multi-profile
.driverpostsync publication into linuxmuster-tools. It exposes a narrow
LinboDriverManager facade for API, WebUI and CLI consumers. It adds no service,
listener, API key or archive dependency and does not modify existing profiles
or hooks during package installation.
```

## 7. PR 2 – `linuxmuster-api`: authentifizierte Driver-Routen

### Ziel

Repository und Branch:

```text
linuxmuster/linuxmuster-api:lmn74
```

Vorgeschlagener Branch und Titel:

```text
feature/linbo-driver-api
feat(linbo): expose native Windows driver profiles
```

Abhängigkeit: Dieser PR darf erst produktiv gemergt werden, wenn die erste
Tools-Paketversion mit dem vollständigen `LinboDriverManager` feststeht.

### Zu übernehmende Dateien

```text
usr/lib/python3/dist-packages/linuxmusterApi/
├── routers_v1/
│   ├── linbo_driver_schemas.py
│   └── linbo_drivers.py
└── pytests/
    └── test_linbo_drivers.py
```

Zusätzlich ändern:

```text
usr/lib/python3/dist-packages/linuxmusterApi/main.py
debian/control
debian/changelog
```

In `main.py`:

```python
from routers_v1 import (
    # ...
    linbo,
    linbo_drivers,
    # ...
)

app.include_router(linbo.router, prefix="/v1")
app.include_router(linbo_drivers.router, prefix="/v1")
```

In `debian/control` wird:

```text
linuxmuster-tools7 (>= 7.2.36)
```

auf exakt die erste veröffentlichte Tools-Version aus PR 1 angehoben. Keine
angenommene Versionsnummer vorab eintragen.

### API-Vertrag

Der fertige Core besitzt 12 Operationen auf neun Pfaden:

```text
GET    /v1/linbo/drivers/images
POST   /v1/linbo/drivers/hooks/reconcile
GET    /v1/linbo/drivers/inventory
GET    /v1/linbo/drivers/inventory/{hostname}
GET    /v1/linbo/drivers/profiles
POST   /v1/linbo/drivers/profiles
POST   /v1/linbo/drivers/profiles/from-inventory
GET    /v1/linbo/drivers/profiles/{profile}
PUT    /v1/linbo/drivers/profiles/{profile}/match
PUT    /v1/linbo/drivers/profiles/{profile}/image
DELETE /v1/linbo/drivers/profiles/{profile}/image
DELETE /v1/linbo/drivers/profiles/{profile}
```

Alle Routen verwenden:

```python
who: AuthenticatedUser = Depends(RoleChecker("G"))
```

Auch lesende Routen bleiben zunächst globalen Administratoren vorbehalten,
weil `/srv/linbo/drivers` eine globale Ressource ist und noch kein
Schulbesitzmodell existiert.

Der Router führt keine eigenen Dateisystemoperationen aus. Statuscodes:

- 201 für ein neu angelegtes Profil;
- 400 für ungültige Eingaben oder Matchregeln;
- 401 bei fehlender/ungültiger Authentifizierung oder einer von
  `RoleChecker("G")` abgelehnten Rolle im aktuellen `lmn74`-Vertrag;
- 404 für fehlende Profile, Inventare oder Images;
- 409 für Zuweisungs-, Ownership- oder Schreibkonflikte.

### Nicht in diesen PR

- zweiter Dienst oder Port;
- Patchless-API-Key;
- direkter Zugriff des Routers auf `/srv/linbo`;
- Upload oder Extraktion;
- FastAPI-`BackgroundTasks` für lange Jobs;
- WebUI-Code.

### Tests und Abnahme

```bash
PYTHONPATH=usr/lib/python3/dist-packages \
  python3 -m pytest -q \
  usr/lib/python3/dist-packages/linuxmusterApi/pytests/test_linbo_drivers.py
```

Zusätzlich prüfen:

- 39 vorhandene Adaptertests;
- globaler Administrator darf die Routen verwenden;
- Schooladmin, Lehrkraft und andere Rollen dürfen sie nicht verwenden;
- Router ist nach echtem App-Import in OpenAPI registriert;
- Manager kann in Tests über `dependency_overrides` ersetzt werden;
- 400-/404-/409-Übersetzung;
- `make deb` und Import aus dem installierten Paket;
- gegebenenfalls getrackte OpenAPI-Dokumentation mit dem vorhandenen Generator
  aktualisieren, nicht manuell editieren.

### PR-Beschreibung in einem Absatz

```text
This PR exposes the LINBO driver manager through the existing authenticated
linuxmuster-api service. The router is a thin Pydantic/FastAPI adapter, uses
RoleChecker("G") for every operation and delegates all profile, inventory and
hook logic to linuxmuster-tools. It adds no listener, service or additional
credential.
```

## 8. PR 3 – `linuxmuster-linbo7`: Windows-Bootstrap ausliefern

### Bereits vorhanden – keinen doppelten PR erstellen

LINBO 7.4.5 kann `.driverpostsync` bereits transportieren und ausführen:

- `linbo_download_image` lädt `postsync`, `driverpostsync` und `reg`;
- `linbo_sync` führt zuerst den normalen Postsync und danach
  `/cache/<image>.driverpostsync` aus.

Der Companion-Support wurde bereits mit dem früheren Upstream-PR 149
eingeführt. Dieser verwendete zunächst `.treiberpostsync` im Merge-Commit
`bc04d94`; die Commits `9449e6a` und `2439d67` vereinheitlichten Download und
Aufruf anschließend auf den heutigen Namen `.driverpostsync`. Der neue PR darf
diese Änderungen nicht erneut enthalten.

### Ziel des neuen PRs

Repository und Branch:

```text
linuxmuster/linuxmuster-linbo7:main
```

Vorgeschlagener Branch und Titel:

```text
feature/linbo-windows-driver-bootstrap
feat: ship supported Windows driver startup bootstrap
```

Der PR liefert das getestete PowerShell-Skript über den bereits vorhandenen
`linuxmuster-win`-Mechanismus aus. Der Administrator kann es einmalig im Golden
Image ausführen; danach wird das Image neu erfasst.

### Dateien

Neu:

```text
src/serverfs/srv/linbo/linuxmuster-win/
├── Install-LinboPatchlessTask.ps1
├── install-linbo-driver-task.cmd
└── README-driver-task.txt
```

Quelle für den aktuellen Vertrag:

```text
windows/Install-LinboPatchlessTask.ps1
windows/pytests/test_bootstrap_contract.py
```

Empfohlener CMD-Wrapper:

```bat
@echo off
net session >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Run this file as administrator.
  pause
  exit /b 1
)
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass ^
  -File "%~dp0Install-LinboPatchlessTask.ps1"
exit /b %errorlevel%
```

Der Wrapper verhindert die bereits praktisch beobachtete ExecutionPolicy-
Hürde. Er umgeht die Richtlinie nur für diesen einen, aus dem LINBO-Paket
ausgelieferten Aufruf.

### Warum genau dieser Paketpfad?

`build/run.d/7_serverfs` übernimmt `src/serverfs/*` in das Paket. Danach gilt:

```mermaid
flowchart LR
    P["LINBO-Paket"] --> S["/srv/linbo/linuxmuster-win"]
    S --> C["/cache/linuxmuster-win"]
    C --> M["gemountetes Windows<br/>/mnt/linuxmuster-win"]
    M --> W["C:\\linuxmuster-win"]
```

- `linbo_update` synchronisiert den Serverpfad in den LINBO-Cache.
- `update_win()` kopiert den Inhalt bei Windows-Sync oder -Start in die
  Windows-Partition.
- Das Skript gehört daher nicht in `linbofs`.
- `serverfs.env`, `debian/control`, `update-linbofs` und ein neuer Dienst
  müssen dafür nicht geändert werden.

### Vertragsnamen im ersten MVP

Der funktionsgeprüfte Hook erwartet derzeit:

```text
Task:    LINBO-Patchless-Driver-Install
Marker:  C:\ProgramData\LINBO-Patchless\startup-task-ready
Wert:    LINBO-Patchless SYSTEM startup task v1
Runner:  C:\ProgramData\LINBO-Patchless\Invoke-DriverInstall.ps1
Payload: C:\Drivers\LINBO
Batch:   C:\Drivers\LINBO\pnputil-install.cmd
```

Diese Namen bleiben für den ersten MVP stabil. Eine neutrale Umbenennung muss
atomar im Tools-Hook und im LINBO-Bootstrap erfolgen und alte Namen für eine
Migration weiterhin erkennen. Ein einseitiges Rename würde vorhandene Golden
Images brechen.

### Opt-in und Verhalten

- Das Skript wird nicht automatisch in jedem Windows ausgeführt.
- Der Administrator startet es einmal als Administrator im Golden Image.
- Es registriert einen permanenten `AtStartup`-Task als `SYSTEM` mit höchster
  Berechtigung.
- Existiert keine `pnputil-install.cmd`, beendet sich der Task sofort mit 0.
- Nach einem erfolgreichen oder akzeptierten `pnputil`-Ergebnis löscht sich
  die Batchdatei selbst.
- Damit werden Treiber nicht bei jedem Neustart erneut hinzugefügt.
- Bei einem echten Fehler bleibt die Batchdatei für einen kontrollierten
  Retry erhalten.

### Tests und Abnahme

- PowerShell-Parser oder `windows-latest`-Test;
- vorhandenen statischen Bootstrap-Vertrag übernehmen;
- SYSTEM, `AtStartup`, `Highest`, feste Batchdatei und ACL-Prüfung testen;
- Marker darf erst nach erfolgreicher Taskverifikation entstehen;
- Paket bauen und Inhalt prüfen:

  ```bash
  dpkg-deb -c <paket.deb> | \
    grep srv/linbo/linuxmuster-win/Install-LinboPatchlessTask.ps1
  ```

- auf einem Testserver den Weg bis `C:\linuxmuster-win` prüfen;
- Task, Marker und ACL im Golden Image prüfen;
- Image neu schreiben;
- Testclient mit `Sync + Start` starten;
- `LastTaskResult` und Treiberlog prüfen;
- zweiten Neustart ausführen und bestätigen, dass kein unnötiger neuer
  `pnputil`-Lauf erfolgt.

### Ownership, die in der PR-Beschreibung stehen muss

```text
linuxmuster-linbo7: transportiert und sourct .driverpostsync
linuxmuster-tools:  ist alleiniger Writer des verwalteten Hook-Inhalts
linuxmuster-api:    delegiert Schreibvorgänge nur an linuxmuster-tools
Administratoren:   schreiben eigene Anpassungen weiterhin in .postsync
```

Ein fremder `.driverpostsync` führt zu einem Konflikt; er wird nie automatisch
übernommen oder überschrieben. Ein Tombstone bleibt auch nach dem letzten
Unassign nötig, weil ein bereits im Clientcache vorhandener Hook durch bloßes
Löschen der Serverdatei nicht sicher verschwindet.

## 9. PR 4 – `linuxmuster-tools`: Archive und persistente Jobs

### Status

Dieser PR ist noch nicht nativ implementiert. Er wird bewusst nicht in den
reviewbaren Core-PR gemischt, weil Archivverarbeitung eine deutlich größere
Angriffs- und Fehlerfläche besitzt.

Falls die Maintainer kleinere Reviews bevorzugen, kann dieser Block in zwei
gestapelte PRs geteilt werden: **4a** für die transaktionale Archive-Engine und
**4b** für persistente Jobs/Recovery auf Basis von 4a. Es dürfen keine zwei
scheinbar unabhängigen PRs entstehen, bei denen API oder Fassade auf noch nicht
gelandete Jobfunktionen verweisen.

Vorgeschlagener Branch und Titel:

```text
feature/linbo-driver-archives
feat(linbo): add transactional driver archive ingestion
```

### Empfohlene Module

```text
usr/lib/python3/dist-packages/linuxmusterTools/linbo/
├── driver_archives.py
├── driver_jobs.py
└── pytests/
    ├── test_driver_archives.py
    └── test_driver_jobs.py
```

`drivers.py` erhält nur die schmale öffentliche Fassade für Import,
Jobabfrage und Abbruch.

### Pflichtumfang

- begrenztes serverseitiges Staging;
- harte Grenzen für Archivgröße, Eintragsanzahl und entpackte Gesamtgröße;
- Prüfung von freiem Speicher und Inodes vor der Extraktion;
- Erkennung erlaubter Formate und verfügbarer Extractor-Capabilities;
- Abweisung von `..`, absoluten Pfaden und Pfad-Traversal;
- Abweisung von Symlinks, Hardlinks und Spezialdateien;
- Schutz vor Groß-/Kleinschreibungs-Kollisionen für das spätere Windows-Ziel;
- Abweisung reservierter Windows-Gerätenamen;
- Integritätstest vor dem Commit;
- Extraktion auf demselben Dateisystem wie das Ziel;
- atomarer Payload-Swap und Rollback;
- Schutz von `match.conf`, `image.conf` und verwalteten Metadaten;
- serialisierte Mutationen über dasselbe Profil-Lock;
- persistente Zustände und Fortschrittsdaten;
- Recovery nach Prozess- oder Serverneustart;
- definierte Cancellation- und Cleanup-Semantik.

Empfohlene Jobzustände:

```text
queued
listing
extracting
validating
committing
completed
failed
cancelled
```

Der persistente Jobpfad, Worker-Lifecycle und Servicekontext müssen vor der
Implementierung mit den Maintainern festgelegt werden. Ein möglicher Pfad wäre
`/var/lib/lmntools/linbo-driver-jobs` mit `root:root` und Modus 0700.

### Abhängigkeiten und LMN 7.3

- ZIP kann zunächst mit der Python-Standardbibliothek unterstützt werden.
- Inno-Setup benötigt typischerweise `innoextract`.
- 7z und manche Hersteller-EXE benötigen einen kompatiblen 7-Zip-Extractor.
- Im Core-PR darf keine harte Abhängigkeit auf `7zip >= 25.01` landen:
  Ubuntu 24.04 beziehungsweise LMN 7.3 stellt regulär eine ältere Version
  bereit.
- Der Archive-PR muss `7zz` und gegebenenfalls `7z` erkennen. Bei fehlender
  Capability liefert Tools eine typisierte `Unavailable`-/Capability-Exception;
  erst die API-Schicht übersetzt diese in HTTP 503.
- Eine sinnvolle erste Ausbaustufe ist ZIP-first; zusätzliche Extractoren
  können danach capability-basiert ergänzt werden.

### Tests

Mindestens testen:

- beschädigte und abgeschnittene Archive;
- Zip-Bombs und überschrittene Größenlimits;
- Pfad-Traversal und absolute Pfade;
- Case-Collisions und Windows-Gerätenamen;
- Symlinks, Hardlinks und Spezialdateien;
- fehlender Speicher beziehungsweise fehlende Inodes;
- Unterbrechung in jeder Jobphase;
- Recovery und Rollback;
- Abbruch vor und während der Extraktion;
- parallele Mutationen desselben Profils;
- Schutz von Match-, Image- und Manifestdateien;
- fehlender optionaler Extractor.

## 10. PR 5 – `linuxmuster-api`: Upload- und Job-Routen

### Status und Abhängigkeit

Dieser PR wird erst nach einer veröffentlichten Tools-Version aus PR 4
erstellt. Er enthält keine eigene Extraktionslogik.

Vorgeschlagener Branch und Titel:

```text
feature/linbo-driver-upload-api
feat(linbo): add resumable driver archive and job endpoints
```

### Vorgeschlagene Routen

```text
PUT    /v1/linbo/drivers/profiles/{profile}/archives/{filename}
GET    /v1/linbo/drivers/profiles/{profile}/archives/{filename}/status
DELETE /v1/linbo/drivers/profiles/{profile}/archives/{filename}
POST   /v1/linbo/drivers/profiles/{profile}/archives/{filename}/extract
GET    /v1/linbo/drivers/jobs/{job_id}
DELETE /v1/linbo/drivers/jobs/{job_id}
```

Konventionen:

- roher, begrenzter Chunk-Upload mit `Content-Range`;
- an das vorhandene LINBO-Image-Uploadmuster anlehnen;
- nie eine 1–2-GB-Datei vollständig mit `request.body()` puffern;
- Uploadstatus vor dem nächsten Chunk abfragen;
- idempotente Wiederholung bereits bestätigter Chunks;
- Extraktion antwortet mit `202 Accepted` und dauerhafter `job_id`;
- Jobstatus und Recovery liegen vollständig in `linuxmuster-tools`;
- keine FastAPI-`BackgroundTasks` und keine In-Memory-Jobmap;
- alle Routen bleiben zunächst `RoleChecker("G")`;
- `debian/control` wird auf die neue Tools-Mindestversion angehoben.

### Tests

- fehlende, ungültige und überlappende Ranges;
- Resume nach Verbindungsabbruch;
- idempotente Chunk-Wiederholung;
- abweichende Gesamtgröße;
- 413 bei Größenlimit;
- 409 bei Offsetkonflikt;
- 202 plus `job_id` für Extraktion;
- Jobstatus und Cancel;
- 404 für unbekannte Archive und Jobs;
- 503 bei fehlendem Extractor;
- 507 bei fehlendem Speicher;
- Authentifizierung und Rollen auf allen neuen Routen.

## 11. PR 6 – `linuxmuster-webui7`: native Administration

Die WebUI sollte in zwei reviewbare Schritte geteilt werden.

### Architekturentscheidung

Die vorhandene WebUI läuft als Ajenti-Plugin und authentifiziert Handler mit
`@authorize(...)`. Der Browser besitzt nicht automatisch ein JWT der
`linuxmuster-api`. Deshalb ist für diesen Stack die upstream-nahe Lösung:

```mermaid
flowchart LR
    B["Browser"] --> AJ["Ajenti-Handler<br/>@authorize"]
    AJ --> M["LinboDriverManager"]
    X["Externe API-Nutzer"] --> API["linuxmuster-api<br/>JWT"]
    API --> M
```

Die WebUI ruft also nicht mit einem eingebauten Schlüssel Port 8001 auf. Ihre
Python-Handler delegieren direkt an den Manager, führen aber keine eigenen
Dateisystemzugriffe aus. API und WebUI sind zwei dünne, getrennt
authentifizierte Adapter über derselben Fachlogik.

Falls die Maintainer stattdessen zwingend einen API-Transport wünschen, muss
zuerst ein allgemeines SSO-/Token-Delegationskonzept festgelegt werden. Ein
fest hinterlegter Treiber-API-Key ist keine akzeptable Ersatzlösung.

### PR 6a – Profilverwaltung

Vorgeschlagener Branch und Titel:

```text
feature/linbo-driver-webui
feat(linbo): add driver profile administration
```

Empfehlung: neues Plugin `lmn_linbo_drivers` nach dem Muster von
`lmn_linbo_sync`, statt den großen Legacy-CoffeeScript-Controller von
`lmn_linbo4` weiter zu vergrößern.

Vorgesehener Baum:

```text
usr/lib/linuxmuster-webui/plugins/lmn_linbo_drivers/
├── __init__.py
├── main.py
├── views.py
├── plugin.yml
├── permissions.yml
├── README.md
├── locale/
└── resources/
    ├── js/
    ├── partial/
    └── build/
```

Integration:

- Abhängigkeiten `core`, `lmn_common` und `lmn_linbo4`;
- Route `/view/lmn/linbo_drivers`;
- Sidebar unter `category:devicemanagement`;
- neue Berechtigung `lm:linbo:drivers`;
- eigene Sidebar-Berechtigung
  `sidebar:view:/view/lmn/linbo_drivers` in `permissions.yml`;
- `globaladministrator: true`;
- für globale Administratoren sowohl Handler- als auch Sidebar-Berechtigung
  `true`;
- für Schooladmin, Lehrkraft, Schüler, Eltern und Staff beide Berechtigungen
  zunächst `false`;
- jeder Ajenti-Handler mit `@authorize('lm:linbo:drivers')`;
- `debian/control` auf die Tools-Core-Mindestversion anheben;
- vom Repository erwartete Buildartefakte und Übersetzungen mitcommitten.

UI-Umfang:

- Liste vorhandener Images und Profile;
- LINBO-Inventar mit Host, DMI, Raum/Gruppe und Stale-Status;
- Profil aus einem Inventar oder manuell anlegen;
- mehrere Produktmuster bearbeiten;
- Profil einem Image zuweisen oder Zuweisung entfernen;
- Profil mit klarer Konfliktanzeige löschen;
- verwaltete Hooks nach ausdrücklicher Bestätigung reconciliieren;
- klare Lade-, Leer- und Fehlerzustände.

Noch nicht enthalten: Archivupload und Extraktionsfortschritt.

Tests:

- Handler mit Manager-Fake;
- `@authorize` auf jedem Handler;
- globaler Administrator darf zugreifen;
- andere Rollen sehen weder Sidebar noch Endpunkte;
- CRUD-, Fehler- und Leerzustände;
- `make build`, Übersetzungsprüfung und `make deb`;
- Browser-Abnahme gegen die veröffentlichte Tools-Version.

### PR 6b – Upload und Fortschritt

Vorgeschlagener Titel:

```text
feat(linbo): add resumable driver archive import UI
```

Abhängigkeit: PR 4 und PR 5 beziehungsweise der dort festgelegte gemeinsame
Upload-/Jobvertrag.

Die Oberfläche zeigt zwei getrennte Fortschritte:

1. übertragene Archivbytes;
2. serverseitige Phasen von `queued` bis `completed` oder `failed`.

Damit bedeutet „Upload 100 %“ nicht mehr fälschlich „Extraktion fertig“.

Pflichtumfang:

- Uploadstatus vor Beginn abfragen;
- Datei beispielsweise in 8-MiB-Chunks teilen;
- `Content-Range`, Resume, Retry und Cancel;
- Reload der Seite ohne Verlust des serverseitigen Jobs;
- Jobstatus pollen und bei terminalem Status stoppen;
- Extraktionsphase und verständliche Fehlerdetails anzeigen;
- 413, 503 und 507 explizit behandeln;
- keine Formatoption in der UI anbieten, die der Server nicht unterstützt.

Tests:

- Range-Header und Resume-Mathematik;
- Abbruch und Retry;
- Polling endet bei terminalem Status;
- Upload 100 % und Extraktion werden getrennt dargestellt;
- Rollen und Backend-Handler;
- Browser-Test mit großem Dummyarchiv und Reload/Resume.

## 12. PR 7 – `linuxmuster-docs`: offizielle Anleitung

### Ziel

Repository und Branch:

```text
linuxmuster-docs/main:master
```

Vorgeschlagener Branch und Titel:

```text
docs/linbo-windows-driver-profiles
docs: document model-based Windows driver deployment with LINBO
```

Dieser PR wird erst nach Festlegung der Paketversionen, UI-Verträge und
erfolgreicher Client-Abnahme finalisiert.

### Vorgeschlagene Seite

```text
source/clients/client_templates/os_installation/windows11clients/driver-profiles.rst
```

Die Seite wird in den passenden Toctree unter
`source/clients/client_templates/os_installation/` aufgenommen. Vor dem PR ist
der dann aktuelle Doku-Branch noch einmal zu prüfen.

### Pflichtinhalt

- Zielbild „ein Golden Image, viele Hardwaremodelle“;
- benötigte Paketversionen;
- Speicherlayout unter `/srv/linbo/drivers`;
- Matchregel und mehrere `product`-Werte;
- Profil aus LINBO-Inventar anlegen;
- mehrere Profile demselben Image zuweisen;
- unterstützte Archivformate und Größenlimits;
- einmaliger Bootstrap aus `C:\linuxmuster-win`;
- Task-, Marker- und ACL-Prüfbefehle;
- Golden Image anschließend neu erfassen;
- Testablauf mit `Sync + Start`;
- Logpfade:

  ```text
  LINBO-Client/Cache: /cache/linbo-driverpostsync.log
  Windows-Client:     C:\ProgramData\LINBO-Patchless\driver-install.log
  ```

- Bedeutung der akzeptierten `pnputil`-Ergebnisse 0, 259, 1641 und 3010;
- Verhalten beim zweiten Neustart;
- Unassign, Tombstone und Reconcile;
- Fehlerfälle für Inventar, Matching, fremden Hook, Upload, Extraktion und
  fehlenden Speicher;
- Backup, Upgrade und Rollback;
- Hinweis: signierte INF-Treiber sind der Normalfall; OEM-Apps, Firmware und
  beliebige Setup-EXE sind kein automatisch gleichwertiger Ersatz;
- bootkritische Storage-Treiber bleiben im Golden Image, solange deren
  Offline-Bootfähigkeit nicht separat nachgewiesen ist.

Nicht dokumentieren:

- Port 3001;
- einen eigenen Patchless-API-Key;
- einen SSH-Tunnel zur WebUI;
- ein eigenständiges Patchless-`.deb`;
- den Native-Integrationsbranch als direkt installierbares Produkt.

Abnahme:

```bash
sphinx-build -nW -b html <source-dir> <build-dir>
```

Zusätzlich alle Befehle gegen die tatsächlich veröffentlichten Pakete prüfen.

## 13. Optionaler späterer PR – allgemeine Hook-Komposition

Dieser PR ist für den MVP nicht erforderlich. Er wird erst sinnvoll, wenn
mehrere unabhängige Funktionen denselben Driver-Hook erweitern müssen.

Mögliche spätere Konvention:

```text
<image>.driverpostsync.d/
├── 40-vendor-feature.sh
└── 50-linuxmuster-drivers.sh
```

Dafür müssten Transport, atomare Cache-Aktualisierung, erlaubte Dateinamen,
Ausführungsreihenfolge, Returncode-Semantik und Migration des monolithischen
Hooks gemeinsam spezifiziert werden. Bis dahin ist die einzelne, eindeutig
verwaltete `.driverpostsync`-Datei kleiner und bereits praktisch geprüft.

## 14. Was ausdrücklich kein eigener PR mehr ist

- Kein neuer `.driverpostsync`-Download-/Aufruf-PR für LINBO: bereits
  vorhanden.
- Kein `linbo-patchless.deb`: Pakete entstehen in den jeweiligen offiziellen
  Quellrepositories.
- Kein separater Patchless-Dienst oder systemd-Service.
- Kein eigener Listener auf 3001.
- Kein zusätzlicher API-Key.
- Kein Node-Backend aus dem früheren Standalone-Prototyp.
- Kein direkter WebUI-Dateisystemcode für `/srv/linbo/drivers`.
- Kein hartes `7zip >= 25.01` im Tools-Core.

Die offiziellen Release-Workflows erzeugen die jeweiligen Debian-Pakete. Falls
der bestehende LINBO-Releaseworkflow einen Update-Branch im
`linuxmuster/deb`-Repository erzeugt, ist dieser generierte Paket-PR Teil des
Releaseprozesses und kein handgeschriebener Feature-PR dieses Projekts.

## 15. Serverseitige Nutzung vor WebUI und Upload

Nach PR 1 und PR 2 ist der native MVP ohne neue WebUI nutzbar:

```mermaid
sequenceDiagram
    actor Admin
    participant API as linuxmuster-api
    participant M as LinboDriverManager
    participant D as /srv/linbo/drivers
    participant I as /srv/linbo/images
    participant C as LINBO-Client

    Admin->>API: Inventar abfragen
    API->>M: list_inventory()
    Admin->>API: Profil aus Host anlegen
    API->>M: create_profile_from_inventory()
    M->>D: match.conf atomisch schreiben
    Admin->>D: kontrolliert INF-Payload kopieren
    Admin->>API: Profil einem Image zuweisen
    API->>M: set_profile_image()
    M->>I: driverpostsync atomisch publizieren
    Admin->>C: Sync + Start
    C->>D: Matchdateien, dann passende Payload
```

Bis PR 4 und PR 5 muss die Treiberpayload administrativ kontrolliert in das
Profilverzeichnis kopiert werden. Beispiel:

```text
/srv/linbo/drivers/LENOVO_21L4/
├── match.conf
├── image.conf
└── drivers/
    └── .../*.inf
```

Dieser manuelle Schritt ist für einen Pilotbetrieb akzeptabel, aber kein Ersatz
für den späteren sicheren Archivimport. Während eines Kopiervorgangs darf das
Profil nicht einem produktiv synchronisierten Testlauf ausgesetzt werden. Für
die endgültige Funktion sollte der Import atomar über PR 4 erfolgen.

Alternativ zur REST-API kann ein privilegierter lokaler Python-Aufruf direkt
die öffentliche Fassade verwenden. Fachlogik darf dabei nicht nachgebaut
werden:

```python
from linuxmusterTools.linbo import LinboDriverManager

manager = LinboDriverManager()
profile = manager.create_profile_from_inventory("client-01")
manager.set_profile_image(profile["name"], "win11")
```

## 16. Paket- und Rollout-Reihenfolge

1. Tools-Paket mit Core veröffentlichen.
2. LINBO-Paket mit Windows-Bootstrap kann parallel veröffentlicht werden.
3. API-Paket mit harter Mindestversion des veröffentlichten Tools-Pakets
   veröffentlichen.
4. WebUI-Paket auf dieselbe oder eine neuere Tools-Mindestversion setzen.
5. Vor Migration den Standalone-Writer stoppen.
6. `/srv/linbo/drivers` und bestehende Image-Hooks sichern.
7. Testing-Pakete installieren.
8. Native Profile nur lesend prüfen.
9. Ein kontrolliertes Reconcile ausführen.
10. Ein Testprofil einem entbehrlichen Testimage zuweisen.
11. Einen echten Client mit `Sync + Start` abnehmen.
12. Windows-Task, ACL, Log und Gerätemanager prüfen.
13. Einen zweiten Neustart auf Idempotenz prüfen.
14. Erst danach den Rollout verbreitern und die offizielle Doku mergen.

Rollback-Regel: Zuweisungen zuerst sauber entfernen und den erzeugten
Tombstone mindestens einmal zum Client synchronisieren. Nur die Serverdatei zu
löschen reicht wegen eines möglichen alten Clientcaches nicht. Der permanente
Windows-Task darf verbleiben; ohne `pnputil-install.cmd` beendet er sich sofort.

## 17. LMN 7.3 und Ubuntu 24.04

Der erste Upstream-Stack sollte bewusst gegen `lmn74` gemergt werden. Ein
7.3-Backport ist danach ein eigener, kleiner nachvollziehbarer PR-Stack.

Für den Core ist bereits auf Kompatibilität mit Python 3.12 und 3.14 zu testen.
Er nutzt keine zwingende 7.4-spezifische Fremdbibliothek. Trotzdem müssen für
einen offiziellen 7.3-Backport separat geprüft werden:

- tatsächliche Pfade und Paketstände von Tools und API;
- Verfügbarkeit des `.driverpostsync`-Companion-Vertrags;
- Python-/Pydantic-/FastAPI-Versionen;
- Paketbau auf Ubuntu 24.04;
- LINBO-Clientlauf;
- verfügbare Versionen von 7-Zip und Innoextract.

Der Archive-PR darf den Core-Backport nicht durch eine zu neue harte
Extractor-Abhängigkeit uninstallierbar machen. Fehlende optionale Formate
werden capability-basiert abgelehnt oder in einem separaten Backport gelöst.

## 18. Konkrete nächste Schritte

- [ ] Architektur-Issue mit den sieben Entscheidungen aus Abschnitt 4
  eröffnen.
- [ ] Fork/Branch `feature/linbo-driver-profiles` von aktuellem
  `linuxmuster-tools:lmn74` erstellen.
- [ ] Tools-Overlay und Tests übernehmen.
- [ ] `linbo/__init__.py`, README und Changelog ergänzen.
- [ ] 94 Tests, Imports und Debian-Paketbau prüfen.
- [ ] Tools-Core als Draft-PR eröffnen.
- [ ] Parallel den Windows-Bootstrap in
  `linuxmuster-linbo7:main` integrieren und testen.
- [ ] Erste veröffentlichte Tools-Version notieren.
- [ ] API-Overlay übernehmen, Router registrieren und Debian-Abhängigkeit
  exakt setzen.
- [ ] 39 API-Tests, Auth/RBAC, OpenAPI und Paketbau prüfen.
- [ ] API-Core als PR eröffnen.
- [ ] Eigenes Ajenti-Plugin `lmn_linbo_drivers` für die Profilverwaltung
  implementieren.
- [ ] Archive/Jobs zunächst in Tools vollständig und transaktional bauen.
- [ ] Danach resumierbare API-Routen und getrennte WebUI-Fortschritte bauen.
- [ ] Testing-Pakete auf einem zurückgesetzten Referenzserver installieren.
- [ ] Echten Clientlauf inklusive zweitem Neustart abnehmen.
- [ ] Offizielle Sphinx-Dokumentation finalisieren.

## 19. Definition of Done für die native Integration

Die Funktion gilt erst dann als nativ abgeschlossen, wenn:

- kein Patchless-Dienst, Port oder API-Key mehr benötigt wird;
- Profile ausschließlich über `LinboDriverManager` mutiert werden;
- API und WebUI die vorhandenen Authentifizierungsmodelle verwenden;
- ein Golden Image mehreren Hardwareprofilen zugeordnet werden kann;
- nur passende Payloads zum Client übertragen werden;
- ein unterbrochener Upload oder Extract-Job wiederaufgenommen oder sauber
  abgebrochen werden kann;
- der Windows-Bootstrap aus einem offiziellen LINBO-Paket stammt;
- eine erfolgreiche Installation nicht bei jedem Neustart wiederholt wird;
- Paketupgrade, Migration, Tombstone und Rollback dokumentiert sind;
- ein realer `Sync + Start` mit anschließendem zweitem Neustart erfolgreich
  abgenommen wurde;
- die Administrator-Anleitung im offiziellen Doku-Repository veröffentlicht
  ist.
