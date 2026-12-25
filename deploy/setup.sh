#!/bin/bash
# Puts Tomato Live on a new Ubuntu 24.04 server, with HTTPS. Paste it as "User data" when you create the server,
# or run it with sudo. Running it again updates the code and keeps the data. Ports 80 and 443 must be open.
set -euo pipefail
REPO=https://github.com/Prm01/OpenAIHack.git
DIR=/opt/tomato

export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -yq docker.io docker-buildx docker-compose-v2 git openssl curl
systemctl enable --now docker
# 2 GB of swap, so a small server can build the image.
if [ ! -f /swapfile ]; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

if [ -d "$DIR/.git" ]; then git -C "$DIR" pull --ff-only; else git clone --depth 1 "$REPO" "$DIR"; fi
cd "$DIR"
# The secrets are made here, on the server, once. sslip.io gives every IP address a name, which a certificate needs.
if [ ! -f .env ]; then
  umask 077
  IP=$(curl -fsS https://checkip.amazonaws.com)
  cat > .env <<ENV
COMPOSE_FILE=docker-compose.yml:deploy/server.yml
COMPOSE_PROFILES=app
SITE=${IP//./-}.sslip.io
JWT_SECRET=$(openssl rand -hex 32)
PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test
EVAL_MODE=true
SAMPLE_CITY=12.97,77.59
ADMIN_EMAIL=admin@tomato.test
ADMIN_PASSWORD=$(openssl rand -hex 16)
ANTHROPIC_API_KEY=
ENV
fi
docker compose up -d --build --wait
echo "Tomato Live is on https://$(grep ^SITE= .env | cut -d= -f2)"
