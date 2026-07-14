# HTTPS-Reverse-Proxy

Bei einer frischen Paketinstallation lauscht der Anwendungsserver auf der
eindeutig erkannten internen Server-IP; ist diese Erkennung nicht möglich,
verwendet er `127.0.0.1:3001`. Er terminiert selbst kein TLS. Für den Betrieb
hinter einem lokalen Reverse-Proxy wird `PATCHLESS_HOST=127.0.0.1` gesetzt und
der Proxy erzwingt HTTPS. Da die Anwendung keine eigene Anmeldung besitzt,
muss der Proxy den Zugriff per linuxmuster-SSO/OIDC/LDAP, mTLS oder mindestens
HTTP Basic Authentication auf Administratoren begrenzen.

Beispiel für nginx:

```nginx
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name linbo-drivers.example.internal;

    ssl_certificate     /etc/ssl/certs/linbo-drivers.fullchain.pem;
    ssl_certificate_key /etc/ssl/private/linbo-drivers.key;

    client_max_body_size 2g;

    location / {
        auth_basic "LINBO Patchless Administration";
        auth_basic_user_file /etc/nginx/linbo-patchless.htpasswd;

        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_request_buffering off;
        proxy_read_timeout 1200s;
        proxy_send_timeout 1200s;

        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
    }
}

server {
    listen 80;
    listen [::]:80;
    server_name linbo-drivers.example.internal;
    return 301 https://$host$request_uri;
}
```

Für das gezeigte Basic-Auth-Beispiel die Passwortdatei einmalig anlegen:

```bash
sudo apt install apache2-utils
sudo htpasswd -c /etc/nginx/linbo-patchless.htpasswd <adminname>
sudo chown root:www-data /etc/nginx/linbo-patchless.htpasswd
sudo chmod 0640 /etc/nginx/linbo-patchless.htpasswd
```

An Standorten mit zentraler Anmeldung sollte dieser Block durch die dortige
SSO-/OIDC- oder LDAP-Integration ersetzt werden. Ein ausschließliches
Weiterleiten ohne Authentifizierung ist nicht unterstützt.

Wenn nginx auf demselben Host läuft und die Anwendung weiterhin ausschließlich
an localhost gebunden ist, bleibt `PATCHLESS_HOST=127.0.0.1` unverändert. Da
nginx den öffentlichen Hostnamen weitergibt, müssen in
`/etc/linbo-patchless/env` außerdem diese Werte gesetzt werden:

```ini
PATCHLESS_HOST=127.0.0.1
PATCHLESS_ALLOW_PLAINTEXT_REMOTE=false
PATCHLESS_ALLOWED_HOSTS=linbo-drivers.example.internal
TRUST_PROXY=1
```

`TRUST_PROXY=1` sorgt dafür, dass Rate-Limits pro ursprünglicher Client-IP
gelten. Ein beliebiger oder externer Proxy darf nicht auf diese Weise vertraut
werden. `PATCHLESS_ALLOWED_HOSTS` akzeptiert keine Wildcards und schützt die
localhost-API gegen DNS-Rebinding.

Nach Änderung der Konfiguration:

```bash
sudo nginx -t
sudo systemctl reload nginx
sudo systemctl restart linbo-patchless
curl -fsS https://linbo-drivers.example.internal/health
```

Zertifikate, DNS, Firewall und gegebenenfalls SSO bleiben standortspezifisch.
Port 3001 soll nicht zusätzlich in der Firewall freigegeben werden.
