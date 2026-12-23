#!/usr/bin/env bash
# usage: start-node.sh <genesis.json|dev> <http port>
set -euo pipefail
G=$1; P=$2; D=$(mktemp -d /tmp/tempo-XXXX)
C=(); [ "$G" = dev ] || C=(--chain "$G")
T=0x20c000000000000000000000000000000000000
exec tempo node --dev --dev.block-time 500ms "${C[@]}" --datadir $D --log.file.directory $D/logs \
 --tempo.bootnodes-endpoint none --disable-discovery --no-persist-peers --http --http.addr 127.0.0.1 --http.port $P \
 --port $((P+20000)) --authrpc.port $((P+1000)) --ipcdisable --http.api all --builder.gaslimit 3000000000 \
 --faucet.enabled --faucet.private-key ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 \
 --faucet.amount 1000000000000 --faucet.node-address http://127.0.0.1:$P --faucet.address ${T}0 ${T}1
