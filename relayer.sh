#!/usr/bin/env bash
set -euo pipefail

mkdir -p "$HOME/relayer"
cd "$HOME/solana-projects/wGRC-bridge"

#cargo build --release -p wgrc-relayer 2>&1 | tee -a "$HOME/relayer/debug.log"
bash bin/wgrc reconcile-reserve 2>&1 | tee -a "$HOME/relayer/debug.log"
bash bin/wgrc serve --enable-payouts 2>&1 | tee -a "$HOME/relayer/debug.log"
