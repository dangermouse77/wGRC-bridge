mint='4cwiLPuXXsYqsWJCWi31HYSJVWpGMj7YySxAj3HTgF8S'
vault='4LmG8rab4cDB6kH3vKQZnCuX35EqxAQxmHC1fxWiFHPM'
funding_wallet="$HOME/.config/solana/devnet.json"

echo "wGRC in faucet before: "
spl-token --url devnet balance --address "$vault"

spl-token --url devnet transfer "$mint" $1 "$vault" \
  --owner "$funding_wallet" --fee-payer "$funding_wallet"

echo "wGRC in faucet after: "
spl-token --url devnet balance --address "$vault"
