#!/bin/sh
# Brings up one Impulsa store: nueva-tienda.sh <slug> <display name> <payTo G...> <product id> <price USDC>
set -e
SLUG="$1"; NAME="$2"; PAYTO="$3"; PRODUCT="$4"; PRICE="$5"
B=/root/.agentpos/impulsa
CF=/opt/agentpos/apps/facilitator/deploy/Caddyfile
mkdir -p $B/$SLUG
cat > $B/$SLUG/agentpos.config.json <<JSON
{
  "siteUrl": "https://$SLUG.agentes.impulsaapp.cl",
  "displayName": "$NAME",
  "payTo": "$PAYTO",
  "platform": "impulsa",
  "impulsa": { "slug": "$SLUG" },
  "locale": "es",
  "fiatCurrency": "CLP",
  "policy": { "maxOrderUsdc": "10" },
  "stellar8004": { "enabled": true, "feedback": true }
}
JSON
echo "{ \"$PRODUCT\": \"$PRICE\" }" > $B/$SLUG/precios.json
chown -R 1000:1000 $B/$SLUG
RUN="docker run --rm --env-file $B/impulsa.env -v $B/$SLUG:/data agentpos-sidecar:impulsa node /app/packages/site/bin/agentpos.js"
$RUN scan --no-llm 2>&1 | tr '\r' '\n' | grep -i "found\|error" | tail -2
$RUN confirm --prices precios.json 2>&1 | tail -2
$RUN publish 2>&1 | grep -i "error\|hint\|published" | head -4
if ! grep -q "impulsa-$SLUG:" $B/docker-compose.yml; then
  sed -i "/^networks:/i\  impulsa-$SLUG:\n    <<: *store\n    volumes: [\"/root/.agentpos/impulsa/$SLUG:/data\"]\n" $B/docker-compose.yml
fi
docker compose -f $B/docker-compose.yml up -d 2>&1 | grep -i "$SLUG" | tail -1
if ! grep -q "$SLUG.agentes.impulsaapp.cl" $CF; then
  cp $CF /root/Caddyfile.bak-$(date +%Y%m%d-%H%M%S)
  printf '\n%s.agentes.impulsaapp.cl {\n\treverse_proxy impulsa-%s:8402\n\tencode gzip\n}\n' "$SLUG" "$SLUG" >> $CF
  docker exec deploy-caddy-1 caddy validate --config /etc/caddy/Caddyfile 2>&1 | tail -1
  docker exec deploy-caddy-1 caddy reload --config /etc/caddy/Caddyfile 2>&1 | tail -1 | cut -c1-80
fi
$RUN wallet link 2>&1 | sed 's/\x1b\[[0-9;]*m//g' | grep -E "PENDING|LINKED|agentpos-|^  G"
