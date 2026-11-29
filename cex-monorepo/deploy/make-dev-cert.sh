#!/bin/sh
# A self-signed certificate for trying the stack on one machine (https://localhost). Browsers will warn about it.
# For a real deployment use a certificate from a public authority (for example Let's Encrypt via certbot) and point
# TLS_CERT_DIR at a directory holding its fullchain.pem and privkey.pem.
set -eu
dir="$(cd "$(dirname "$0")" && pwd)/certs"
mkdir -p "$dir"
openssl req -x509 -nodes -newkey rsa:2048 -days 365 \
  -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
  -keyout "$dir/privkey.pem" -out "$dir/fullchain.pem"
chmod 600 "$dir/privkey.pem"
echo "Wrote $dir/fullchain.pem and $dir/privkey.pem (valid for 365 days). They are listed in .gitignore."
