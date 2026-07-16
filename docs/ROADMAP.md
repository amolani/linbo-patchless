# Roadmap und Verbesserungsideen

Die Reihenfolge bewertet Sicherheitsgewinn, Nutzen für Schulen und
Implementierungsaufwand.

## P0 – vor breitem Produktiveinsatz

1. **Privilegien trennen:** Der Web-/Archivprozess soll nicht den gesamten
   Imagebaum verändern können. Ein eng validierender Hook-Writer und ein
   separater, ressourcenbegrenzter Extraktionsworker reduzieren die Auswirkung
   einer Prozesskompromittierung.
2. **End-to-End-Testmatrix:** Testimage auf LINBO 4.3.x, 7.3.x und 7.4.x;
   anschließend echter Windows-Start mit signierten Netzwerk-, Storage- und
   Chipsatztreibern. Dabei TaskCache-Registrierung, SYSTEM-Principal,
   `C:\Drivers`-ACL, pnputil-Rückgabecodes 0/259/1641/3010 sowie Retry und
   persistentes Log
   auf realem NTFS prüfen.
3. **Produktiver HTTPS-Pfad:** Die vorhandene nginx-Vorlage mit realem
   Zertifikat, Firewall und optionalem SSO auf einem Schulserver testen und als
   unterstützten Installationsmodus automatisieren.
4. **Golden-Image-Readiness:** Task-/Marker-/ACL-Status eines Windows-Images in
   der Oberfläche anzeigen und Image-Zuweisungen ohne vorbereiteten SYSTEM-Task
   deutlich als nur teilautomatisch markieren.

## P1 – hoher Funktionsnutzen

1. **m:n-Zuweisungen:** Ein Treiberprofil mehreren Images gleichzeitig zuordnen,
   damit dieselbe Hardware beispielsweise unter Windows 10 und Windows 11 ohne
   duplizierte Treiberablage versorgt werden kann.
2. **INF-Index und Hardware-ID-Matching:** `PCI\\VEN_*` und `USB\\VID_*` aus
   hochgeladenen INF-Dateien extrahieren und direkt gegen das LINBO-Inventar
   prüfen. Das verhindert falsche Pakete besser als reines DMI-Matching.
3. **Treiber-Vorschau:** Vor der Image-Zuweisung anzeigen, welche Clients und
   Geräte ein Profil treffen und welche Hardware-IDs noch unversorgt sind.
4. **Rollout-Ringe:** Zuweisungen zunächst für einzelne Testhosts/Räume, danach
   für Gruppen und schließlich für das komplette Image aktivieren.
5. **Versionierte Profile:** Manifest mit Paketquelle, Hersteller, Version,
   Prüfsumme, Signaturstatus und nachvollziehbarem Rollback.
6. **Bootkritische Treiber:** Einen klar getrennten, besonders streng geprüften
   Offline-DISM-Workflow für Storage-/Boot-Treiber evaluieren. Der normale
   Startup-Task kann diese Klasse technisch nicht lösen.
7. **Crashfeste Releases:** Versionierte Installationsverzeichnisse mit einem
   atomar gewechselten `current`-Symlink statt des derzeitigen
   Zwei-Rename-Fensters im Host-Installer.
8. **Inventar-Refresh:** Unterstützter LINBO-Workflow, der ein veraltetes
   `/cache/hwinfo.gz` gezielt neu erzeugt, ohne generische Root-Kommandos über
   die Web-API freizugeben.

## P2 – Betrieb und Integration

1. Prometheus-Metriken und strukturierter Audit-Log für Profiländerungen.
2. Backup-/Restore-Kommandos für Profile, Zuordnungen und generierte Hooks.
3. WebUI-Integration in linuxmuster-webui mit dessen Anmeldung statt eines
   separaten Patchless-Ports.
4. Benachrichtigung bei veralteten Inventaren, fehlgeschlagenen Hook-Syncs und
   nicht signierten bzw. unpassenden Treiberpaketen.
5. GitHub-Actions auf vollständige Commit-SHAs pinnen und automatisierte,
   reviewpflichtige Abhängigkeitsupdates einrichten.

## Bereits umgesetzt

- serverseitiges LINBO-Hardwareinventar als einzige Hardwarequelle
- keine direkte Patchless-Verbindung zu LINBO-Clients, keine Client-Schlüssel
  und keine Schlüssel-Injektion in `linbofs`
- sichere Pfade, Archivlimits und isolierte Extraktion mit Rollback
- atomische, datensynchronisierte State-/Hook-Dateien, Tombstone-Bereinigung
  und diagnostisch ausgewertete Registry-Helferstatus
- serialisierte Profilmutationen, Extraktions-Recovery sowie journalisierte
  Wiederherstellung bzw. Bereinigung unterbrochener Profil-Löschungen
- idempotentes Golden-Image-Bootstrap für einen verifizierten, ACL-geschützten
  SYSTEM-Startup-Task; `!RunOnce` bleibt ausschließlich Kompatibilitätsfallback
- Bindung an die konkrete interne Server-IP mit localhost-Fallback sowie eine
  nginx-HTTPS-Vorlage
- reproduzierbares Debian-Paket mit gebündelten Node-Abhängigkeiten und
  automatisch erzeugtem CI-Artefakt
- vorbereitete Releases, die als vollständiger Verzeichnisbaum aktiviert und
  bei fehlgeschlagener Readiness zurückgerollt werden
- vollständiger Profil-/Datei-/Image-Workflow in der Weboberfläche
- systemd-Härtung, enge HTTP-Bindung, Healthchecks, Tests und CI
