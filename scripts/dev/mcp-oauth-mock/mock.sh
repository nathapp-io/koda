#!/bin/bash
# Local MCP server + OAuth authorization server for live checks of project MCP OAuth (authorization_code and
# client_credentials). Development tool only: in-memory state, a throwaway CA, never for production.
#
#   NETWORK=<compose network> mock.sh start   run container `koda-mcp-oauth-mock` on the koda deployment's Docker
#                                             network with the alias $MOCK_HOST; ports published on 127.0.0.1 only.
#                                             Find the network with `docker network ls` (`<compose project>_default`).
#                                             Optional env: ACCESS_TTL_SEC, AUTO_APPROVE=1, SCOPE,
#                                             CC_CLIENT_ID + CC_CLIENT_SECRET (enables client_credentials).
#   mock.sh certs                             make the CA + server cert for $MOCK_HOST (start does it once)
#   mock.sh stop | logs [n] | state
#
# Layout: MCP endpoint http://$MOCK_HOST:$RS_PORT/mcp (plus its protected-resource metadata); authorization server
# https://$MOCK_HOST:$AS_PORT (metadata, dynamic client registration, /authorize with an Approve / Deny page,
# /token). Why one name and a Docker alias: the API runs in Docker and the runner on the host, and both must reach
# the mock by the same name. Inside Docker the alias answers; on the host, public DNS resolves *.localtest.me to
# 127.0.0.1, which reaches the published ports. The authorization server is https because koda refuses a non-https
# authorization URL and the MCP SDK refuses a non-https token endpoint on a non-loopback host.
#
# Wiring a koda deployment to it (undo afterwards):
#   1. Instance MCP private hosts (Admin > Security, or PATCH /api/admin/security/mcp-hosts):
#      "$MOCK_HOST:$RS_PORT" and "$MOCK_HOST:$AS_PORT".
#   2. The API must trust certs/ca.pem: mount it into the api container and set NODE_EXTRA_CA_CERTS to its path
#      (Bun honours it for node:https and fetch), then recreate the api container.
#   3. Add a project MCP server with URL http://$MOCK_HOST:$RS_PORT/mcp and OAuth authentication. For
#      client_credentials also set client id = $CC_CLIENT_ID, issuer = https://$MOCK_HOST:$AS_PORT, and store
#      $CC_CLIENT_SECRET as the project provider key `mcp-<serverId>`.
#   4. Connect from the project settings. The browser warns about the mock's certificate: trust certs/ca.pem, or in
#      Chrome type `thisisunsafe` on the warning page. Approve the tools the first thread lists (read-mode threads
#      need them marked read-only); approvals apply to threads started afterwards.
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
NAME=koda-mcp-oauth-mock
IMAGE=${IMAGE:-oven/bun:1.4.5-alpine}
MOCK_HOST=${MOCK_HOST:-mcp-mock.localtest.me}
RS_PORT=${RS_PORT:-18943}
AS_PORT=${AS_PORT:-18944}

certs() {
  local c="$DIR/certs"
  mkdir -p "$c" && chmod 700 "$c"
  if [ -s "$c/ca.pem" ]; then echo "certs exist in $c"; return; fi
  openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=koda MCP OAuth mock CA" \
    -keyout "$c/ca-key.pem" -out "$c/ca.pem" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -subj "/CN=$MOCK_HOST" -keyout "$c/server-key.pem" -out "$c/server.csr" 2>/dev/null
  printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n' "$MOCK_HOST" > "$c/ext.cnf"
  openssl x509 -req -in "$c/server.csr" -CA "$c/ca.pem" -CAkey "$c/ca-key.pem" -CAcreateserial -days 30 \
    -extfile "$c/ext.cnf" -out "$c/server.pem" 2>/dev/null
  rm -f "$c/server.csr" "$c/ext.cnf"
  chmod 600 "$c"/*-key.pem
  echo "CA $c/ca.pem; server cert for $MOCK_HOST (30 days)"
}

start() {
  : "${NETWORK:?set NETWORK to the Docker network of the koda deployment, see docker network ls}"
  [ -s "$DIR/certs/server.pem" ] || certs
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  local envs=(-e MOCK_HOST="$MOCK_HOST" -e RS_PORT="$RS_PORT" -e AS_PORT="$AS_PORT"
    -e TLS_CERT=/mock/certs/server.pem -e TLS_KEY=/mock/certs/server-key.pem)
  for v in ACCESS_TTL_SEC AUTO_APPROVE CC_CLIENT_ID CC_CLIENT_SECRET SCOPE; do
    [ -n "${!v:-}" ] && envs+=(-e "$v=${!v}")
  done
  docker run -d --name "$NAME" --network "$NETWORK" --network-alias "$MOCK_HOST" \
    -p "127.0.0.1:$RS_PORT:$RS_PORT" -p "127.0.0.1:$AS_PORT:$AS_PORT" \
    -v "$DIR:/mock:ro" --memory 128m "${envs[@]}" "$IMAGE" bun /mock/server.ts >/dev/null
  sleep 1
  docker logs "$NAME" 2>&1 | tail -2
}

case "${1:-}" in
  certs) certs ;;
  start) start ;;
  stop) docker rm -f "$NAME" >/dev/null && echo stopped ;;
  logs) docker logs "$NAME" 2>&1 | tail -"${2:-40}" ;;
  state) curl -s "http://127.0.0.1:$RS_PORT/_mock/state" ;;
  *) sed -n 2,29p "$0"; exit 2 ;;
esac
