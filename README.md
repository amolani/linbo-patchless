# LINBO Patchless – nativer Upstream-Handoff

Dieses Repository bereitet die automatische, modellspezifische
Windows-Treiberbereitstellung für eine direkte Aufnahme in linuxmuster.net vor.
Der Branch enthält keinen eigenständigen Webdienst und kein installierbares
Patchless-Paket. Stattdessen spiegelt er die Zielpfade zweier bestehender
linuxmuster-Repositories:

- `linuxmuster-tools` übernimmt Profile, Inventar, Matching, Dateisystemzugriffe
  und die Erzeugung der LINBO-Hooks.
- `linuxmuster-api` stellt darüber dünne, authentifizierte FastAPI-Routen bereit.

Es gibt deshalb keinen zusätzlichen TCP-Port, keinen Patchless-API-Key, keinen
separaten systemd-Dienst und keine zweite Benutzerverwaltung. Die lauffähige
frühere Standalone-Ausgabe bleibt ausschließlich als
[historische Referenz v1.1.1](https://github.com/amolani/linbo-patchless/tree/v1.1.1)
erhalten.

> Dieser Branch ist ein Upstream-Integrationsstand, keine direkt installierbare
> Serveranwendung. Die Overlays müssen zuerst in die jeweiligen
> linuxmuster-Repositories übernommen und dort paketiert werden.

## Zielbild

Ein Golden Image kann vielen Hardwareklassen dienen. Auf dem Server liegt pro
Klasse ein Treiberprofil mit einer kleinen DMI-Matchregel und den zugehörigen
INF-Treibern. Mehrere Profile dürfen demselben Image zugeordnet sein.

Beim LINBO-Sync lädt der Client zunächst nur die `match.conf`-Dateien der
zugeordneten Profile. Erst nach dem lokalen Vergleich von Hersteller und
Produkt werden die Nutzdaten der passenden Profile übertragen. Im gestarteten
Windows übernimmt ein einmalig im Golden Image vorbereiteter SYSTEM-Task die
Treiber mit `pnputil` in den Windows Driver Store.

```text
LINBO-Inventar                         Administration
*_hwinfo.gz + devices.csv             WebUI / API / Python-Aufruf
          │                                      │
          ▼                                      ▼
┌───────────────────────────────────────────────────────────┐
│ linuxmuster-api                                          │
│ bestehende Authentifizierung + RoleChecker("G")          │
│ dünne HTTP-/Pydantic-Schicht                             │
└─────────────────────────────┬─────────────────────────────┘
                              │ LinboDriverManager
                              ▼
┌───────────────────────────────────────────────────────────┐
│ linuxmuster-tools                                        │
│ Inventar · Profile · Matching · Zuweisung · Hook-Writer  │
└──────────────┬──────────────────────────────┬─────────────┘
               │                              │
               ▼                              ▼
 /srv/linbo/drivers/<profil>/      /srv/linbo/images/<image>/
   match.conf                        <image>.driverpostsync
   image.conf                                  │
   Treiberpayload                              ▼
                                      LINBO Sync + DMI-Match
                                               │
                                               ▼
                                  C:\Drivers\LINBO → pnputil
```

Die API liegt nach der Upstream-Einbindung unter
`/v1/linbo/drivers/...` am bereits vorhandenen `linuxmuster-api`-Dienst. Dieser
Branch öffnet selbst keinen Listener.

## Implementierter Stand

### linuxmuster-tools

- strikte, kanonische `match.conf` mit genau einem `vendor` und einem oder
  mehreren `product`-Einträgen;
- kontrollierte Migration der früheren Aliase `sys_vendor` und
  `product_name` vor einer Veröffentlichung;
- sichere Profilnamen und begrenzte Dateizugriffe ohne Folgen finaler
  Symlinks;
- atomare Profil- und Hook-Schreibvorgänge mit gemeinsamem Prozess-Lock;
- Serverinventar aus
  `/var/log/linuxmuster/linbo/<hostname>_hwinfo.gz`, optional ergänzt aus
  Sophomorix' `devices.csv`;
- deterministische Profilnamen aus DMI-Hersteller und -Produkt;
- Zuordnung vieler Hardwareprofile zu demselben Golden Image;
- transaktionale Erzeugung und Wiederherstellung von
  `<image>.driverpostsync`;
- Cleanup-Tombstone beim Entfernen der letzten Image-Zuordnung;
- Schutz fremder oder per Symlink ersetzter `.driverpostsync`-Dateien;
- öffentlicher `LinboDriverManager` als einzige Fassade für API, CLI und
  zukünftige WebUI-Aufrufer.

### linuxmuster-api

Die implementierten Routen verwenden die bestehende linuxmuster-Anmeldung und
sind derzeit auf globale Administratoren (`RoleChecker("G")`) begrenzt:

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

FastAPI validiert Requests und übersetzt Fehler in HTTP-Statuscodes. Es greift
nicht selbst auf `/srv/linbo` zu; die Fachlogik bleibt in `linuxmuster-tools`.

## Bestätigter Referenzserver-Status

Branch-Commit `e55df3a` wurde reversibel auf einem zurückgesetzten
linuxmuster-7.4-Server mit Tools 7.4.6, API 7.4.3, LINBO 7.4.5 und Python 3.14.4
transplantiert. Bestätigt sind Manager-Import, isolierter Hook-Lebenszyklus,
Start der offiziellen API, vorhandene JWT-/Rollenprüfung, Erkennung von Images
und Inventaren sowie echtes Profil-CRUD einschließlich Profilerstellung aus
einem LINBO-Inventar. Die Testprofile wurden entfernt und kein vorhandenes
Image verändert.

Noch offen ist ausschließlich die Client-Abnahme des nativen Stands: eine
echte signierte INF-Payload einbringen, das Profil einem Testimage zuweisen und
auf einem entbehrlichen Client `Sync + Start` ausführen.

## Bewusst noch nicht implementiert

Der Branch deckt den sicheren Profil-, Inventar-, Zuweisungs- und Hook-Kern ab.
Folgende Funktionen gehören in getrennte nachfolgende Änderungen:

- begrenzter und wiederaufnehmbarer Upload großer Treiberarchive;
- sichere ZIP-/7z-/Hersteller-EXE-Extraktion mit persistenten Jobs, Status und
  Recovery;
- ein Modul für `linuxmuster-webui7` auf Basis der authentifizierten API;
- die offiziell unterstützte Auslieferung des Windows-Bootstraps über
  `linuxmuster-linbo7`, GPO oder einen dokumentierten Golden-Image-Schritt;
- eine Upstream-Entscheidung zur Komposition, falls bereits eine fremde
  `<image>.driverpostsync` existiert;
- feinere Mandanten- oder Schulrollen unterhalb des globalen Administrators.

Insbesondere enthält dieser Branch keine fertige Weboberfläche. Die Verwaltung
kann bis zu deren Portierung über die authentifizierte API oder unmittelbar
über `LinboDriverManager` erfolgen. Treiberpayloads müssen momentan über einen
kontrollierten administrativen Serverprozess in das Profil geschrieben werden;
die API nimmt noch keine Archive an.

## Repositoryaufbau

```text
native/
├── linuxmuster-tools/
│   └── usr/lib/python3/dist-packages/linuxmusterTools/linbo/
│       ├── driver_matching.py
│       ├── driver_storage.py
│       ├── driver_inventory.py
│       ├── driver_hooks.py
│       ├── drivers.py
│       └── pytests/
└── linuxmuster-api/
    └── usr/lib/python3/dist-packages/linuxmusterApi/
        ├── routers_v1/linbo_driver_schemas.py
        ├── routers_v1/linbo_drivers.py
        └── pytests/test_linbo_drivers.py

docs/                    technische Abläufe und Referenzprüfung
scripts/test-native.sh   lokale Python-/Ruff-/Pytest-Prüfung
windows/                 derzeitiger Golden-Image-Bootstrap-Vertrag
```

Die Verzeichnisse unter `native/` entsprechen bereits den relativen Pfaden der
Ziel-Repositories. Sie sind Overlays, keine eigenständigen Python-Pakete.

## Lokale Tests

Die Tests benötigen Python, FastAPI, HTTPX, Pytest und Ruff. Eine lokale
Testumgebung kann beispielsweise so vorbereitet werden:

```bash
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements-test.txt
bash scripts/test-native.sh
```

Das Skript kompiliert beide Overlays, prüft sie mit Ruff und führt getrennt die
Tests für `linuxmuster-tools`, `linuxmuster-api` und den Windows-Bootstrap-
Vertrag aus. Diese isolierten Tests ersetzen nicht den abschließenden Import-,
Paket- und End-to-End-Test in echten Upstream-Checkouts.

## Vorgesehene Upstream-PRs

### 1. linuxmuster-tools

Ziel ist `linuxmuster/linuxmuster-tools:lmn74`.

1. `native/linuxmuster-tools/` auf den Root des Tools-Repositories kopieren.
2. In `linuxmusterTools/linbo/__init__.py` die öffentliche Fassade exportieren:

   ```python
   from .drivers import *
   ```

3. Tools-Tests und den echten Paketimport ausführen.
4. Changelog und Paketversion nach dem Upstream-Verfahren erhöhen.

### 2. linuxmuster-api

Ziel ist `linuxmuster/linuxmuster-api:lmn74`. Dieser PR folgt erst, wenn die
veröffentlichte Tools-Version feststeht.

1. `native/linuxmuster-api/` auf den Root des API-Repositories kopieren.
2. `linbo_drivers` in `linuxmusterApi/main.py` importieren und mit dem bereits
   verwendeten `/v1`-Präfix einbinden.
3. Die Abhängigkeit von `linuxmuster-tools7` auf die neue veröffentlichte
   Tools-Version anheben.
4. API-Tests, Anwendungsimport, Changelog und Paketbau prüfen.

Die vollständigen Hand-off-Schritte und geprüften Upstream-Revisionen stehen in:

- [Upstream-Integrationskarte](native/UPSTREAM-INTEGRATION.md)
- [Transplant-Checkliste](native/TRANSPLANT-CHECKLIST.md)
- [Portierungsstatus](native/PORTING-STATUS.md)
- [technische Native-Architektur](docs/TECHNICAL-ARCHITECTURE.md)
- [Windows-Treiberfluss](docs/WINDOWS-DRIVER-FLOW.md)
- [Referenzserver-Prüfung](docs/REFERENCE-SERVER.md)

## Migration eines bestehenden Testaufbaus

Die alte Standalone-Anwendung und der native `LinboDriverManager` dürfen nie
gleichzeitig Profile oder Hooks schreiben. Beide verwalten dieselben
Dateipfade, aber nur die nativen Prozesse teilen den neuen gemeinsamen Lock.

Für eine kontrollierte Migration:

1. `/srv/linbo/drivers` und die vorhandenen `.driverpostsync`-Dateien sichern;
2. den bisherigen Writer vollständig stoppen;
3. Profile zunächst lesend prüfen und ältere Matchregeln migrieren;
4. die Hooks einmal mit dem nativen Manager abgleichen;
5. Zuweisungen und Dateirechte kontrollieren;
6. mit einem entbehrlichen Client `Sync + Start` durchführen;
7. Windows-Task, Gerätemanager und
   `C:\ProgramData\LINBO-Patchless\driver-install.log` prüfen.

Ein fremder `.driverpostsync`-Hook wird absichtlich nicht überschrieben. In
diesem Fall ist vor der Aktivierung eine gemeinsame Upstream-Lösung für
Hook-Eigentum oder Hook-Komposition erforderlich.

## Technischer Vertrauenshinweis

Der Server entscheidet, welche Treiber ein Client erhält, und LINBO schreibt
den erzeugten Installationsbatch in das offline gemountete Windows. Änderungen
an Profilen oder Hooks sind deshalb administrative, sicherheitsrelevante
Operationen. Das ausführliche Modell steht in [SECURITY.md](SECURITY.md).
