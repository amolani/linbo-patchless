# LINBO Patchless — Treiber Manager

Patchless Treiber-Verwaltung fuer linuxmuster-linbo7. Installierbar auf **jedem** linuxmuster Server.

## Was es macht

Hardware-spezifische Treiber werden automatisch beim LINBO-Sync auf den Client kopiert — **ohne** den LINBO-Kern zu patchen. Nutzt den Standard-Postsync-Mechanismus mit einer eigenen `.treiberpostsync` Datei.

## Wie es funktioniert

1. **HWInfo Scan** — Per SSH wird die Hardware eines LINBO-Clients erkannt (DMI: Vendor, Product)
2. **Treiber-Profil** — Ordner mit `match.conf` und Treiber-Dateien (ZIP/einzeln)
3. **Image-Zuordnung** — Profil wird einem LINBO-Image zugeordnet
4. **Automatischer Sync** — Beim Client-Sync matched die `.treiberpostsync` die Hardware und kopiert passende Treiber

## Installation

```bash
# Voraussetzungen: linuxmuster-linbo7, Node.js
sudo ./install.sh
```

Der Service laeuft auf Port 3001:
- **Web-UI:** http://server:3001/
- **API:** http://server:3001/api/v1/drivers
- **Health:** http://server:3001/health

## API Endpoints

| Method | Endpoint | Beschreibung |
|--------|----------|-------------|
| GET | /api/v1/drivers/profiles | Alle Treiber-Profile auflisten |
| POST | /api/v1/drivers/create-profile | Neues Profil per HWInfo Scan |
| GET | /api/v1/drivers/profiles/:name | Profil-Details |
| DELETE | /api/v1/drivers/profiles/:name | Profil loeschen |
| POST | /api/v1/drivers/profiles/:name/upload | Treiber-Dateien hochladen |
| GET | /api/v1/drivers/profiles/:name/match-conf | match.conf lesen |
| PUT | /api/v1/drivers/profiles/:name/match-conf | match.conf schreiben |
| GET | /api/v1/drivers/hwinfo/all | Alle gecachten HWInfo-Eintraege |
| GET | /api/v1/drivers/hwinfo/:ip | HWInfo fuer einen Host |

## Postsync

Statt die bestehende `.postsync` zu ueberschreiben, wird eine separate `.treiberpostsync` Datei generiert. Diese wird von LINBO nach der normalen `.postsync` ausgefuehrt.

**Voraussetzung:** LINBO muss die `.treiberpostsync` unterstuetzen (Patch fuer `linbo_sync` — PR in Vorbereitung).

## Lizenz

GPL-3.0
