#!/bin/sh
# Uses the mounted certificate (e.g. from `tailscale cert`); falls back to a self-signed one for local tests.
set -eu
mkdir -p /etc/nginx/tls
if [ ! -s /etc/nginx/tls/tls.crt ] && [ -s /certs/tls.crt ]; then
  cp /certs/tls.crt /certs/tls.key /etc/nginx/tls/
fi
if [ ! -s /etc/nginx/tls/tls.crt ]; then
  echo "nginx: no certificate mounted – generating a self-signed one (local testing only)"
  openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj "/CN=fintrack.local" -keyout /etc/nginx/tls/tls.key -out /etc/nginx/tls/tls.crt 2>/dev/null
fi
exec nginx -g 'daemon off;'
