# HTTPS-Reverse-Proxy

Der Anwendungsserver lauscht standardmäßig nur auf `127.0.0.1:3001` und
terminiert selbst kein TLS. Für dauerhaften Remotezugriff sollte ein lokaler
Reverse-Proxy HTTPS erzwingen. Der API-Key ist weiterhin erforderlich; ein
vorgeschaltetes SSO oder eine zusätzliche Admin-Authentifizierung ist sinnvoll.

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
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_request_buffering off;
        proxy_read_timeout 310s;
        proxy_send_timeout 310s;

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

Wenn nginx auf demselben Host läuft und die Anwendung weiterhin ausschließlich
an localhost gebunden ist, kann in `/etc/linbo-patchless/env` zusätzlich
`TRUST_PROXY=1` gesetzt werden. Dadurch gelten Rate-Limits pro ursprünglicher
Client-IP. Ein beliebiger oder externer Proxy darf nicht auf diese Weise
vertraut werden.

Nach Änderung der Konfiguration:

```bash
sudo nginx -t
sudo systemctl reload nginx
sudo systemctl restart linbo-patchless
curl -fsS https://linbo-drivers.example.internal/health
```

Zertifikate, DNS, Firewall und gegebenenfalls SSO bleiben standortspezifisch.
Port 3001 soll nicht zusätzlich in der Firewall freigegeben werden.
