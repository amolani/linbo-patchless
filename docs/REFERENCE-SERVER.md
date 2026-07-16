# Referenzprüfung: linuxmuster/LINBO 7.4.5

Stand: 15. Juli 2026. Die Plattform- und Hookprüfung begann lesend auf einem
frisch installierten Referenzserver. Anschließend wurden Paketinstallation,
Profilzuweisung, LINBO-Sync und der Windows-Treiberlauf auf demselben
Referenzaufbau praktisch geprüft.

## System

- Ubuntu 26.04 LTS
- `linuxmuster-linbo7 7.4.5`
- `linuxmuster-base7 7.4.5`
- `linuxmuster-webui7 7.4.2`
- `/srv/linbo/linbo-version`: `LINBO 7.4.5: Smells Like Teen Spirit`

Reale Images lagen als
`/srv/linbo/images/<image>/<image>.qcow2` vor. Companion-Dateien befinden sich
im gleichen Verzeichnis.

## Nativer Hook

`linbo_sync` sourct nach der normalen `.postsync` die Datei
`/cache/<imagebase>.driverpostsync`. `linbo_download_image` lädt sowohl
`<imagefile>.driverpostsync` als auch `<imagebase>.driverpostsync`; das Projekt
verwendet den zweiten, stabilen Pfad:

```text
/srv/linbo/images/<imagebase>/<imagebase>.driverpostsync
```

Der Hook läuft nach Restore und Mount des Zielsystems unter `/mnt`, aber vor
Bootloader-Erzeugung und Unmount.

Bei mehreren dem Image zugeordneten Hardwareprofilen lädt der Hook zunächst
nur deren einzelne `match.conf`-Dateien. Erst nach dem lokalen DMI-Abgleich
werden die vollständigen Payloads der passenden Profile synchronisiert. Große
nicht passende Profilordner werden daher nicht auf jeden Client übertragen.

Als Ziel wird ausschließlich ein vollständiges `<image>.qcow2` akzeptiert.
`qdiff` ist nur ein Delta zum Basisimage und ein ISO wird nicht als gemountete
Windows-Installation verarbeitet. Punkte im Image-Basisnamen werden abgelehnt,
weil LINBO den Companion-Basisnamen intern nicht durchgängig gleich ermittelt.

Wichtige Randbedingungen:

- Das Entfernen einer Companion-Datei auf dem Server entfernt eine bereits im
  Clientcache liegende Kopie nicht verlässlich. Deshalb schreibt das Projekt bei
  null Profilen einen Cleanup-Tombstone.
- Der Rückgabewert des gesourcten Hooks wird von `linbo_sync` nicht in dessen
  eigenen Returncode übernommen. Fehler müssen daher im Hook selbst korrekt
  behandelt und protokolliert werden.
- Pipelines wie `rsync | tee` dürfen nicht zur Erfolgsauswertung verwendet
  werden, weil POSIX `sh` ohne `pipefail` nur den Status von `tee` liefert.
- `linbo_patch_registry` kann in LINBO 7.4.5 trotz ausgeführter Änderung einen
  Fehlerstatus zurückgeben, wenn Windows bereits unter `/mnt` eingebunden ist.
  Der Hook protokolliert Status und Ausgabe deshalb als Diagnose, wertet den
  Rückgabecode allein aber nicht als Beweis für einen fehlgeschlagenen Patch.
- Ein Profilcache darf bei einem fehlgeschlagenen Download nicht per `--delete`
  beschädigt werden. Das Projekt synchronisiert deshalb in ein gleiches
  Dateisystem, aktiviert per `mv` und behält bis dahin den letzten vollständigen
  Cache. `/usr/bin/mv` und BusyBox-`mv` sind im geprüften LINBO vorhanden.
- Da derselbe Hook auch für Nicht-Windows-Einträge gesourct werden kann, prüft er
  den gemounteten Windows-Registrybaum unter `/mnt`, bevor er Cache, Ziel oder
  Registry verändert.

## rsync und Rechte

Das Clientmodul ist read-only und zeigt auf `/srv/linbo`:

```ini
[linbo]
path = /srv/linbo
read only = yes
uid = nobody
gid = nogroup
```

Treiber unter `/srv/linbo/drivers` müssen daher für `nobody:nogroup` les- und
traversierbar sein. Der Imagebaum hatte gemischte Eigentümer und keine ACLs.
Der Installer ändert diese Eigentümer nicht, sondern ergänzt benannte und
vererbte ACLs für den Dienst. Da ein späteres `mkdir(..., 0755)` das vererbte
Schreibrecht über die ACL-Maske auf `r-x` reduzieren kann, kontrolliert die
Readiness zusätzlich jedes gültige qcow2-Image-Verzeichnis. Ein erneuter
Installer-Lauf korrigiert die ACL bereits vorhandener Verzeichnisse.

## Hardwareinventar

LINBO legt pro Client automatisch
`/var/log/linuxmuster/linbo/<hostname>_hwinfo.gz` ab. Die Dateien enthalten:

- SMBIOS/DMI-Hersteller, Produkt und Version
- PCI-/USB-Vendor- und Device-IDs
- PCI-SubVendor/SubDevice
- Linux-Treiber und Module-Aliases

Die Erfassung wird im Client nur neu erzeugt, wenn `/cache/hwinfo.gz` fehlt.
Dafür muss die konfigurierte Cache-Partition bereits existieren und unter
`/cache` eingebunden werden können. Ein neuer Client kann daher LINBO erreichen
und ein `*_linbo.log` hochladen, ohne dass schon ein `*_hwinfo.gz` entsteht.
Alter und Stale-Status sind deshalb Bestandteil der API. Raum, Gruppe und IP
werden optional aus Sophomorix' `devices.csv` ergänzt.

Diese serverseitigen Dateien sind die einzige Hardwarequelle für Patchless.
Fehlt das Inventar, wird kein direkter Ersatzscan gegen den Client ausgeführt.
Stattdessen muss die Cache-Partition initialisiert und der Client erneut in
LINBO gestartet werden, damit LINBO eine aktuelle Inventardatei hochlädt.

## Bestätigter Windows-End-to-End-Ablauf

Mit linuxmuster/LINBO 7.4.5, dem Image `win11_pro_edu` und einem Windows-Client
vom Modell `LENOVO 21L4S00P00` wurde der vollständige Ablauf bestätigt:

- LINBO „Sync + Start“ wählte über DMI das zugeordnete Hardwareprofil und
  übertrug dessen Payload.
- Der im Golden Image vorbereitete Startup-Task führte den Installer als
  `SYSTEM` aus.
- PnPUtil meldete 156 Treiberpakete, davon wurden 143 dem Driver Store
  hinzugefügt; passende Geräte wurden unmittelbar gebunden.
- Der einmalige Batch entfernte sich nach dem terminal erfolgreichen Lauf.
- Nach dem von Windows angeforderten Neustart blieb der permanente Task
  erhalten, fand keinen neuen Batch und endete mit `LastTaskResult : 0`, ohne
  PnPUtil erneut auszuführen.

Ein späterer normaler Windows-Neustart wiederholt die Treiberinstallation
damit nicht. Ein neuer LINBO-Sync stellt den einmaligen Batch dagegen bewusst
erneut bereit, etwa nachdem ein serverseitiges Treiberprofil aktualisiert
wurde.

## Kein Client-SSH im Patchless-Betrieb

LINBO selbst stellt in seiner Clientumgebung administrative Funktionen bereit.
Patchless nutzt diese Schnittstelle jedoch nicht: Der Dienst öffnet keine
Verbindung zu Clients, erzeugt keinen eigenen SSH-Schlüssel, legt keinen Public
Key unter `/root/.ssh` ab und verändert `linbofs` im Normalbetrieb nicht.

Der Client erhält Matchregeln und Treiber ausschließlich über den nativen
`.driverpostsync`-Ablauf und das vorhandene read-only-rsync-Modul. Ein optionaler
administrativer `ssh -L`-Tunnel zum Server ist davon getrennt; er leitet nur die
Patchless-Weboberfläche weiter und stellt keine Verbindung zu LINBO-Clients her.

## Abhängigkeiten der frischen Installation

Bereits vorhanden waren unter anderem `rsync`, `unzip`, `setfacl` und OpenSSL.
Nicht vorhanden waren Node.js, npm, 7-Zip und `innoextract`.

Ubuntu 26.04 bot bei der Prüfung `7zip 26.00+dfsg-1` mit dem Binary `7zz` an;
`p7zip-full` war nicht mehr verfügbar. Service und Installer erkennen deshalb
zuerst `7zz`, verwenden `7z` nur als kompatiblen Fallback und lehnen Versionen
vor 25.01 geschlossen ab.
