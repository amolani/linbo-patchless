# Referenzprüfung: linuxmuster/LINBO 7.4

Stand: 15. Juli 2026. Der frisch installierte Referenzserver wurde für die
Native-Portierung ausschließlich lesend untersucht. Installiert waren:

- Ubuntu 26.04 LTS
- `linuxmuster-base7 7.4.5`
- `linuxmuster-linbo7 7.4.5`
- `linuxmuster-tools7 7.4.6`
- `linuxmuster-api7 7.4.3`
- `linuxmuster-webui7 7.4.2`
- `/srv/linbo/linbo-version`: `LINBO 7.4.5: Smells Like Teen Spirit`

Die Python-Portierung aus `native/linuxmuster-tools` und
`native/linuxmuster-api` ist auf diesem Server noch nicht installiert worden.
Die Prüfung bestätigt deshalb die vorhandenen linuxmuster-Pfade und den
LINBO-Datenvertrag, aber noch keinen produktiven Lauf der nativen Tools-/API-
Integration.

Der anschließend beschriebene Windows-End-to-End-Test wurde mit dem
eigenständigen Referenzstand v1.1.1 durchgeführt. Er belegt, dass der von der
Portierung beibehaltene Profil-, Hook- und Windows-Vertrag in der Praxis
funktioniert. Der native Hook-Renderer wurde zusätzlich bis auf seinen neuen
Ownership-Header bytegenau mit diesem getesteten Hook verglichen; ein realer
`Sync + Start` mit den transplantierten Python-Modulen steht dennoch noch aus.

## Bestätigte Serverpfade

Reale Images lagen als
`/srv/linbo/images/<image>/<image>.qcow2` vor. Companion-Dateien befinden sich
im gleichen Verzeichnis. Die für die Portierung vorgesehenen Wurzeln existieren
damit in der erwarteten Struktur:

```text
/srv/linbo/drivers
/srv/linbo/images
```

Die vorhandene `linuxmuster-api` bindet ihre LINBO-Routen unter `/v1` ein. Die
Native-Portierung ergänzt dort einen authentifizierten Router und verwendet die
bereits vorhandene linuxmuster-Rollenprüfung. Sie benötigt keinen zusätzlichen
Webdienst, eigenen API-Schlüssel oder separaten Port.

## LINBO-Hookvertrag

`linbo_sync` sourct nach der normalen `.postsync` die Datei
`/cache/<imagebase>.driverpostsync`. `linbo_download_image` lädt sowohl
`<imagefile>.driverpostsync` als auch `<imagebase>.driverpostsync`; die
Portierung verwendet den zweiten, stabilen Pfad:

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
  Clientcache liegende Kopie nicht verlässlich. Deshalb schreibt die Portierung
  bei null Profilen einen Cleanup-Tombstone.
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
  beschädigt werden. Der Hook synchronisiert deshalb in ein Verzeichnis auf
  demselben Dateisystem, aktiviert per `mv` und behält bis dahin den letzten
  vollständigen Cache. `/usr/bin/mv` und BusyBox-`mv` sind im geprüften LINBO
  vorhanden.
- Da derselbe Hook auch für Nicht-Windows-Einträge gesourct werden kann, prüft
  er den gemounteten Windows-Registrybaum unter `/mnt`, bevor er Cache, Ziel
  oder Registry verändert.

## rsync und Dateirechte

Das Clientmodul ist read-only und zeigt auf `/srv/linbo`:

```ini
[linbo]
path = /srv/linbo
read only = yes
uid = nobody
gid = nogroup
```

Treiber unter `/srv/linbo/drivers` müssen deshalb für `nobody:nogroup` les- und
traversierbar sein. Der Imagebaum hatte auf dem Referenzserver gemischte
Eigentümer. Vor einem nativen Rollout muss im jeweiligen Upstream-Paket geklärt
und getestet werden, unter welcher Identität Profile und
`.driverpostsync`-Dateien geschrieben werden. Die Portierung verändert weder
Image-Eigentümer noch qcow2-Dateien.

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
Alter und Stale-Status sind deshalb Bestandteil der nativen API. Raum, Gruppe
und IP werden optional aus Sophomorix' `devices.csv` ergänzt.

Die Native-Portierung liest dieses vorhandene Serverinventar. Ein zusätzlicher
Live-Zugriff auf Clients ist für Profilerkennung und Zuordnung nicht
vorgesehen.

## Bestätigter Windows-Datenvertrag

Mit linuxmuster/LINBO 7.4.5, dem Image `win11_pro_edu`, einem Windows-Client
vom Modell `LENOVO 21L4S00P00` und dem Referenzstand v1.1.1 wurde der
vollständige Datenpfad bestätigt:

- LINBO „Sync + Start“ wählte über DMI das zugeordnete Hardwareprofil und
  übertrug dessen Payload.
- Der im Golden Image vorbereitete Startup-Task führte den einmaligen
  Treiberbatch als `SYSTEM` aus.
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

Dieser Test validiert den von der Python-Portierung beibehaltenen Datenvertrag,
nicht deren Integration in die installierten linuxmuster-Pakete. Die offene
Abnahme besteht deshalb aus Transplantation in `linuxmuster-tools` und
`linuxmuster-api`, Hook-Reconciliation und einem erneuten realen
`Sync + Start` auf einem entbehrlichen Testclient.
