#!/usr/bin/env bash
# GCE runs this script as root. Both Docker volumes and certificates are on the persistent boot disk.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
metadata() {
  curl --fail --silent --show-error --retry 3 -H 'Metadata-Flavor: Google' "http://metadata.google.internal/computeMetadata/v1/instance/$1"
}
revision=$(metadata attributes/book-revision)
[[ "$revision" =~ ^[0-9a-f]{40}$ ]]
ip=$(metadata network-interfaces/0/access-configs/0/external-ip)
[[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
install -d /var/lib/arihant-deploy
marker="/var/lib/arihant-deploy/$revision-$ip"
if [[ -f "$marker" ]]; then
  systemctl start docker nginx arihant-cert-renew.timer
  exit 0
fi

apt-get -o DPkg::Lock::Timeout=300 -o Acquire::Retries=3 update
apt-get -o DPkg::Lock::Timeout=300 -o Acquire::Retries=3 install -y docker.io docker-compose-v2 git nginx ca-certificates
systemctl enable --now docker
app=/opt/arihant-order-book
if [[ ! -d "$app/.git" ]]; then
  git clone https://github.com/arpitmalik23/arihant-ncd-order-book.git "$app"
fi
git -C "$app" fetch origin main
git -C "$app" checkout --detach "$revision"
cd "$app"
docker compose -p arihant-book up --build -d --wait --wait-timeout 180

install -d /var/lib/arihant-acme /etc/letsencrypt
cat >/etc/nginx/sites-available/arihant <<'NGINX'
server {
  listen 80 default_server;
  server_name _;
  location /.well-known/acme-challenge/ { root /var/lib/arihant-acme; }
  location / { return 404; }
}
NGINX
unlink /etc/nginx/sites-enabled/default 2>/dev/null || true
ln -sfn /etc/nginx/sites-available/arihant /etc/nginx/sites-enabled/arihant
nginx -t
systemctl enable --now nginx
systemctl reload nginx
docker run --rm -v /etc/letsencrypt:/etc/letsencrypt -v /var/lib/arihant-acme:/var/lib/arihant-acme \
  certbot/certbot:v5.4.0 certonly --non-interactive --agree-tos --register-unsafely-without-email \
  --webroot --webroot-path /var/lib/arihant-acme --ip-address "$ip" --cert-name arihant-api \
  --preferred-profile shortlived --keep-until-expiring
cat >>/etc/nginx/sites-available/arihant <<'NGINX'
upstream orderbook {
  server 127.0.0.1:8080;
  keepalive 64;
  keepalive_timeout 3s;
}
server {
  listen 443 ssl http2 default_server;
  keepalive_requests 30000;
  server_name _;
  ssl_certificate /etc/letsencrypt/live/arihant-api/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/arihant-api/privkey.pem;
  location / {
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_read_timeout 180s;
    proxy_pass http://orderbook;
  }
}
NGINX
nginx -t
systemctl reload nginx

cat >/etc/systemd/system/arihant-cert-renew.service <<'UNIT'
[Unit]
Description=Renew the public API certificate
After=docker.service nginx.service
[Service]
Type=oneshot
ExecStart=/usr/bin/docker run --rm -v /etc/letsencrypt:/etc/letsencrypt -v /var/lib/arihant-acme:/var/lib/arihant-acme certbot/certbot:v5.4.0 renew --quiet
ExecStartPost=/usr/bin/systemctl reload nginx
UNIT
cat >/etc/systemd/system/arihant-cert-renew.timer <<'UNIT'
[Unit]
Description=Check the short-lived API certificate every 12 hours
[Timer]
OnCalendar=*-*-* 00,12:00:00
RandomizedDelaySec=20min
Persistent=true
[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now arihant-cert-renew.timer
curl --fail --silent --show-error --connect-to "$ip:443:127.0.0.1:443" "https://$ip/readyz"
touch "$marker"
echo 'Order book deployment ready.'
