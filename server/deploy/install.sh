#!/bin/bash
# Ставит или обновляет облако на этом сервере (Ubuntu 24.04, Node 22). Запуск: sudo server/deploy/install.sh
# Код: /opt/dwg-coords, данные: /var/lib/dwg-coords (их скрипт не трогает), снаружи: https через Caddy, порт 443.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "нужен sudo"; exit 1; }
here=$(cd "$(dirname "$0")" && pwd); src=$(dirname "$here"); app=/opt/dwg-coords

id dwgcoords >/dev/null 2>&1 || useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin dwgcoords
# порт 80 не нужен, а пакет Caddy при установке занял бы его своей страницей
if ! command -v caddy >/dev/null; then
  install -d /etc/caddy; install -m 644 "$here/Caddyfile" /etc/caddy/Caddyfile
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q -o Dpkg::Options::=--force-confold caddy
fi

install -d -m 755 $app $app/src $app/deploy
install -m 644 "$src/node.js" "$src/package.json" "$src/schema.sql" $app/
install -m 644 "$src/src/index.js" $app/src/
install -m 644 "$here/backup.mjs" $app/deploy/
install -m 644 "$here"/dwg-coords.service "$here"/dwg-coords-backup.{service,timer} /etc/systemd/system/
install -d /etc/systemd/system/caddy.service.d
install -m 644 "$here/caddy-hardening.conf" /etc/systemd/system/caddy.service.d/hardening.conf
install -m 644 "$here/Caddyfile" /etc/caddy/Caddyfile
caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile >/dev/null 2>&1 || { caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile; exit 1; }

systemctl daemon-reload
systemctl enable -q dwg-coords caddy; systemctl enable -q --now dwg-coords-backup.timer
systemctl restart dwg-coords
for _ in $(seq 20); do curl -fs -o /dev/null http://127.0.0.1:8787/api/health && break; sleep .5; done
curl -fs http://127.0.0.1:8787/api/health; echo
systemctl restart caddy
ufw status | grep -q '^443/tcp .*ALLOW' || ufw allow 443/tcp comment 'облако dwg-coords'
