# Gridcoin HTLC pilot build

## Operator inventory

The operator reported configuring `bridge.dev.json` on all three relayer
VMs. Each Gridcoin wallet returned the same 2-of-3 Testnet reserve address,
`2N7g6xVPeq9u9vSVotRyDmC4qgk4msq2Exm`, from `addmultisigaddress`
using the reserve keys in operator order.

| Operator | Relayer and attester host | Gridcoin host | Database |
| --- | --- | --- | --- |
| 1 | `solchaintest1` | `gridtestbridge1` | `d_wgrcbridge_dev1` |
| 2 | `solchaintest2` | `gridtestbridge2` | `d_wgrcbridge_dev2` |
| 3 | `solchaintest3` | `gridtestbridge3` | `d_wgrcbridge_dev3` |

| Operator | Solana attester public key | Gridcoin reserve public key |
| --- | --- | --- |
| 1 | `2FKpqMwdBNfgjtG44zSX1YmRa4g6qX4X8QQN7pJrtPLj` | `034d3a169c82702d6c445f58e70d019952e547b4906199e987debb5c9b1c12bd46` |
| 2 | `8Qg9mq6ELuqvBisowZk6XBaU6uequBm6REFcqpBzEgoe` | `0274b1b7f67f5305a110e5d8409b43b0bd67e72a21f2deb54e347f77103ba3d25d` |
| 3 | `Dtz7DybHkLbePzqcfDdVRKSVpTb7YBEuuGkUuvSBw34w` | `02df3a39191ab78c22909d63e1d375ad6b55e2cb088cce31c3f510c8d67c1978dd` |

## Initialize the Solana validator set

From the repository root on an Anchor 1.2.2 build host, run
`anchor test --provider.cluster localnet --validator legacy`. The legacy
backend loads the program with the configured provider wallet as upgrade
authority through `[test] upgradeable = true`. The bridge test covers admin
authorization, rejection of invalid keys, the recorded set and one-time
initialization. Build the program and IDL from the same revision.

For a Surfpool instance that cannot load SBPF v3, start it with
`surfpool start --offline --no-deploy --port 8909 --ws-port 8910 --slot-time 1000` and build a local-only v0
artifact with Anchor 1.2.2's platform-tools version.

```bash
cargo build-sbf --tools-version v1.57 --arch v0 \
  --manifest-path programs/wgrc-bridge/Cargo.toml \
  --sbf-out-dir target/surfpool-v0
```

Deploy `target/surfpool-v0/wgrc_bridge.so` to `http://127.0.0.1:8909`
with `solana program deploy --use-rpc --max-sign-attempts 30` and the test wallet as upgrade
authority. Run `npm test` against that RPC with the same wallet and the
IDL from the same source revision. The operator reported one passing
integration suite and zero failures on `solchaintest1`.

After the program upgrade has been tested, use the existing Devnet
upgrade procedure with the program upgrade authority. For initialization,
set `ANCHOR_PROVIDER_URL` to a supported Devnet endpoint and
`ANCHOR_WALLET` to the current bridge admin's local keypair path.

```bash
node scripts/initialize-validator-set.cjs --initialize
node scripts/initialize-validator-set.cjs --check
```

The script uses the three attester addresses in the operator inventory in
order and checks the finalized set. The on-chain account is created once
with version 1 and threshold 2. Quorum enforcement for HTLC instructions
is a separate implementation step.

The operator reported a successful Devnet upgrade using Agave 4.1.2 and
the SBPF v3 build. The initializer and the separate read-only check both
verified the finalized set at
`AuFLQbHhNFmgQUGsucFCxjJKCUphvg3Sjqs3YNBVSFzk`.

| Devnet transaction | Signature |
| --- | --- |
| Program upgrade | `5YnGmGxRaeceNTvi9E33Abe4HGAaGbdJchtxpypgXmkmewTvnm1DYwTeyYCuQakdtvkh9Ewf2wAvEhdP25heKPi6` |
| Validator-set initialization | `Z98tWhb7VsR5cy39hUS9Vb6bVBN2h9xrW4XasF87vWQ7onKTUdsoFxr5e2sBw2btuHxvMN4VGU6arJ2umHnUm4Y` |

## Reserve wallet ownership

The operator reported the following Testnet `validateaddress` results.
Each row shows the individual address and the three wallets' `ismine`
values. Each owning wallet returned the public key in the inventory above.

| Reserve address | gridtestbridge1 | gridtestbridge2 | gridtestbridge3 |
| --- | --- | --- | --- |
| `mjbo7FBj5iToTS9xQ8KvCE7wk3wZq3Sswn` | true | false | false |
| `msAW5g5joj5tKCfN5HooBtjGqewWjNAijZ` | false | true | false |
| `mqSxgWgn9yvZ1VTuFPryyFNLbdMs8Pt9o9` | false | false | true |

All three nodes returned the same multisig script type, these three
addresses in order, and `sigsrequired: 2` for the shared reserve.
The shared script returned `ismine: true` on every node. This field alone
does not show that any wallet can spend the reserve by itself.

- [x] Each operator reported signing the common challenge below. Local
  ECDSA verification of the signature bodies against the inventory public
  keys passed for all three matches and rejected all six mismatches.
- [x] The operator reported `PASS (9/9)` from Gridcoin `verifymessage`
  on `gridtestbridge1`, `gridtestbridge2`, and `gridtestbridge3`.
  Each node accepted the three matching signature and address pairs and
  rejected all six mismatches.
- [ ] Review who can access the wallets, backups, VM snapshots and
  unlock credentials. Record any shared control over two or more keys.

The pilot operator reported that each relayer can access its corresponding
Gridcoin VM and that the three reserve wallets have no passphrase. The
same operator set up and can administer all six VMs. The wallets hold
separate keys under shared administrative control. Administrative
independence is unmet. Backup and snapshot access has yet to be reviewed.

Run this in interactive Bash on each Gridcoin VM with the `gt` Testnet
alias. Rows are signatures and columns are addresses in operator order.
Expect true only on the diagonal. An RPC error is not a negative result.

```bash
(
  challenge='wGRC-Phase7.2-Reserve-Custody-5f078f790b77e84b4144c4f6439f18bf4101b3998960b4954abe168edb3bcf02'
  addresses=(
    mjbo7FBj5iToTS9xQ8KvCE7wk3wZq3Sswn
    msAW5g5joj5tKCfN5HooBtjGqewWjNAijZ
    mqSxgWgn9yvZ1VTuFPryyFNLbdMs8Pt9o9
  )
  signatures=(
    'IMKxJMoexN3ToP4N+h0gJpk3UZ1nz2WnclyKUu/uzbJxHKrCLOjF07ed0fJaM5Zklam7EV9s0O9fsDpqO20g3W0='
    'H28XfizTwhf6QYO8OtJVHrVhyZ3vUACQVO8pJmaiL3d3CPadC+Xo5+u9O8jW9bFsCl7oYj2v80YLVeq6dUHIcsY='
    'IOXOxhq9iQB08sXpAHurhte9FWWOOW0B6dAgYOMaV8W9MfoWDPySnJ/N0ZNOHYbtGU/hUem5+foUucpOJmmRQAA='
  )
  hostname
  for i in 0 1 2; do
    for j in 0 1 2; do
      result=$(gt verifymessage "${addresses[j]}" "${signatures[i]}" "$challenge") || exit 1
      printf 'signature %d / address %d = %s\n' "$((i+1))" "$((j+1))" "$result"
      expected=false
      if (( i == j )); then expected=true; fi
      [[ $result == "$expected" ]] || { echo FAIL; exit 1; }
    done
  done
  echo 'PASS (9/9)'
)
```

## HTLC working keys

The pilot shares two Gridcoin Testnet working keys across the three
validators. The claim key collects incoming deposit HTLCs after the
preimage is revealed. The refund key recovers outgoing withdrawal HTLCs
after expiry. Keep both separate from all three reserve keys.

Create one address per role on `gridtestbridge1` using the Testnet
`gt` command. If setup has already started, recover the public addresses
from the wallet records instead of generating replacements.

```bash
claim_address=$(gt getnewaddress 'wGRC-HTLC-Claim')
refund_address=$(gt getnewaddress 'wGRC-HTLC-Refund')

for address in "$claim_address" "$refund_address"; do
  gt validateaddress "$address" | jq '{address, isvalid, ismine, pubkey, iscompressed}'
done
```

- [x] Record both public addresses and compressed public keys and confirm
  that all five public keys are distinct. The operator reported
  `isvalid: true`, `ismine: true`, and `iscompressed: true` for both
  addresses on `gridtestbridge1`.

| Role | Testnet address | Compressed public key |
| --- | --- | --- |
| Claim | `n2oJWsDgvwSyU8svWJU5NwgKos9rc6CUAN` | `03a1708f41794bd6efb9d860c3343e42a86571613781985c894b413dff681fe054` |
| Refund | `mod23fBgo9xpn7hw569u6YNLzMRDdwLR92` | `03affd5aa2208d830b72eb54f2bbbeeef7e87153ea05e035721f2722bb67bbac29` |

- [x] The operator imported only the two working keys onto
  `gridtestbridge2` and `gridtestbridge3` using SSH and
  `-stdin importprivkey`. Both addresses reported `ismine: true`
  and matching compressed public keys on all three wallets.
- [x] All three Gridcoin VMs reported `PASS (5/5)` after import. Each
  wallet signed and verified a fresh challenge with both working keys and
  reported ownership of only its assigned reserve key.

## Devnet deposit escrow upgrade

The operator reported a successful SBPF v3 upgrade using Agave 4.1.2
after resuming the interrupted upload with its original buffer.
The upgrade signature was
`3iJTVVKGU7SZiMdjwcMgivto29U4yVazuiQjVLMmNvfMXuw71LdQza7mxKtXKCQ1KUUyA7w7pQeQ9eUMBBw15KRx`.
The validator-set check verified
`AuFLQbHhNFmgQUGsucFCxjJKCUphvg3Sjqs3YNBVSFzk`. The supply check
reported 87,576 wGRC against a cap of 2,000,000 wGRC. The status script
reported 0 GRC in the queried reserve at that time. Later HTLC tests
verified specific reserve outputs. Full reserve coverage remains open.

## Prepare a Gridcoin Testnet HTLC deposit

Run on the user's Linux wallet host with the pinned Gridcoin build, Node
22 or later, repository dependencies and matching bridge IDL. Set
`GRC_RPC_URL`, `GRC_RPC_USER`, and `GRC_RPC_PASSWORD` for the user's
Testnet wallet. Set `RECIPIENT` to the intended Devnet wallet public key.
On a separate host, set `GRC_RPC_URL` explicitly. The default is
`http://127.0.0.1:25715`. The client reads the user-wallet RPC settings
from its environment.

```bash
export ANCHOR_PROVIDER_URL=https://api.devnet.solana.com
install -d -m 700 "$HOME/wgrc-recovery"
file="$HOME/wgrc-recovery/deposit-001.json"
node scripts/htlc-deposit.cjs prepare "$file" 1.00000000 "$RECIPIENT"
```

Preparation generates a new refund address and signs a funding transaction.
Review the recipient, fee, amount, deadlines and outpoint. The default T2 is
12 hours from preparation and T1 is six hours later. Keep the JSON private.
It contains the preimage and signed transaction. Back up the file and the
wallet containing the newly generated refund key separately before funding.
The checksum detects accidental edits. Keep the original file protected.

The operator reported successful live preparation against
`gridtestbridge1`. The signed transaction was prepared for 1 Testnet GRC
with a 0.001 GRC funding fee. The HTLC address was
`2NDbmWtw3FLebcz1gN4sD3C9QifZ38uB26h` and the decoded funding outpoint was
`a7ed008a0e9d03a4200aac5836e0dc5ae86573ba1269271914d423c48dd5a99a:1`.
The client returned `state: prepared`, with T2 at `1797980051` and
T1 at `1798001651`. Funding and approvals are recorded below.

Only broadcast during a coordinated pilot with the Devnet escrow handlers
deployed and validators ready. Check status after any uncertain response.
Retry with the same file to reuse the signed transaction.

```bash
node scripts/htlc-deposit.cjs broadcast "$file"
node scripts/htlc-deposit.cjs status "$file"
```

For recovery after T1, use the restored Testnet refund wallet. Register
the saved `redeemScript` using `addredeemscript` if needed, compare the
returned address with the recorded HTLC address, then use
`refundhtlc <txid> <vout> <user_testnet_destination>` for the saved unspent
outpoint once Gridcoin permits the refund. Track the refund to confirmation.

## Deposit inspection and attestation

Install dependencies with `npm install` and use the current bridge IDL
on each host. Set `ANCHOR_PROVIDER_URL=https://api.devnet.solana.com`.
On the depositor's trusted wallet host, use the private recovery file
and the local Testnet wallet CLI. Verify the refund address belongs to
this deposit before piping its WIF. Keep tracing disabled.

```bash
set +x
set -o pipefail
refund=$(jq -er .refundAddress "$file")
gt dumpprivkey "$refund" | node scripts/deposit-approval.cjs export "$file" proposal.json
```

The export reads a compressed WIF from stdin and signs the depositor
digest. Send only `proposal.json` to the validators. Each relayer uses
its own bridge RPC configuration. Before funding run
`node scripts/deposit-approval.cjs preflight proposal.json` on every VM.
Compare the digest and recipient. Preflight skips funding checks and
produces no attestation. The pinned build lacks `gettxout`. Inspection
scans inputs in detailed active blocks from funding through the tip
(up to 1,440 blocks after funding), and checks the mempool for spends.
It rejects incomplete data or a tip or mempool change during inspection.

The operator reported a passing signed proposal preflight on
`solchaintest1` at finalized Devnet slot 535872967 for the prepared
1 GRC deposit above. The digest was
`02bf5ee47d72ce8b72096be7ce68c46ea2d3b0244bcd61c7ab8aacb6b2916e71`.
The same digest, recipient, amount, and outpoint passed on
`solchaintest2` at finalized slot 535873907 and `solchaintest3` at
finalized slot 535874229. Funding was unchecked in all three runs.
The funded inspection and attestations are recorded below.

After six confirmations run on each participating relayer with
`WGRC_ATTESTER_KEYPAIR` pointing to its own Solana attester JSON.

```bash
node scripts/deposit-approval.cjs inspect proposal.json
node scripts/deposit-approval.cjs attest proposal.json "approval-$(hostname -s).json"
```

Attestation repeats inspection and writes the validator address, hex
digest and base64 Ed25519 signature to a new file. Collect two distinct
approvals for the same digest. The pilot accepts a Gridcoin tip within
30 minutes and a finalized Devnet slot within two minutes of local UTC.

### Coordinator mint submission

On a fresh offline Surfpool ledger, deploy the local v0 build as above.
With the local provider URL and deployment wallet still exported, run

```bash
node --test tests/deposit-approval.cjs tests/deposit-mint.cjs &&
WGRC_SURFPOOL_TIME_TRAVEL=1 npm test
```

The integration suite uses synthetic Gridcoin terms and temporary signers.
Look for `Coordinator quorum mint verified in pending escrow` followed by
the release, cancellation and expiry success message. No funding or real
approval files are needed. Restart with a fresh ledger before repeating.

For a funded Testnet deposit only, the coordinator uses the public proposal,
two approval files, its assigned Gridcoin RPC and a funded Devnet fee payer
in `ANCHOR_WALLET`. This command submits a real Devnet transaction.

```bash
ANCHOR_PROVIDER_URL=https://api.devnet.solana.com node scripts/deposit-approval.cjs mint \
  proposal.json approval-solchaintest1.json approval-solchaintest2.json
```

The command repeats funded inspection, including deadlines and replay checks,
then verifies two distinct configured signatures over the current digest.
Both native verification instructions immediately precede the mint in one
transaction. Record the transaction signature, swap and vault. The tokens
remain in pending escrow. If confirmation times out, check the swap and
outpoint on Devnet before retrying. Never send a second funding payment.

### Deposit 001 live pilot status

The operator reported that `solchaintest1` and `solchaintest2` attested the
same proposal digest at 20 Gridcoin confirmations. The coordinator on
`solchaintest2` rechecked funding at 22 confirmations and reported a successful
Devnet mint of 1 wGRC into escrow.

| Evidence | Value |
| --- | --- |
| Gridcoin funding block | `b976a3154d542e6235e42ec217ed2e36b81ab7916abb1ee37b402c8e8bffb01a` |
| Devnet mint transaction | `3Uo2kMcUzw3a3q8vbXPzxBKPnF1VjqJBkP96iEq2QQur7PSqgjc9EsucwE6tsihbvLnPZ6qusJMa2wRQkhKUc3NW` |
| Swap | `DS1ruu6q2HjEefFP4MdnkhW5o2FjDmRibnioLWaURm6J` |
| Vault | `BzSFnp7pCMQp5NEr43sbtpKaFWt8rcjNiCrEUGsKCHSg` |

The operator verified the pending vault held 100000000 base units and
released 1 wGRC after the challenge period. The finalized swap reported
`released`.

| Settlement evidence | Value |
| --- | --- |
| Devnet release transaction | `3u9asnMmXWUw7KQVYTLEEqQ7nkfyEHpzPxpoRSDwr5wXpAqeLC2RUWQF3KY3EXH2gowF4zCMneV1T5AvobP8Sg5A` |
| Recipient token account | `9BPhbnYfAacZC61gfgEcN6X5y1YFf6rAkc1FVsfRPKhx` |
| Gridcoin claim transaction | `579ddc20687a02fac116484fd904a171e4f9577fcea30a14a1ce3e0eadea225e` |
| Reserve credit | `0.99900000 GRC` at output 0 to `2N7g6xVPeq9u9vSVotRyDmC4qgk4msq2Exm` |

The claim spent the original funding outpoint. The operator subsequently
observed 18 confirmations on `gridtestbridge1` in block
`a841532e1c29e883815598d7622cdeb3c3c32d528d95a34165e361d8f4d612ee`.
Deposit 001 is complete under the pilot's six-confirmation settlement rule.
At 19 confirmations, the operator decoded the claim again and verified that
output 0 paid 0.99900000 GRC to the multisig address configured as
`gridcoin_deposit_address`. The decoded output establishes the destination
and amount. A wallet-wide `getbalance` does not report an address-specific
reserve balance. [Withdrawal 002](#withdrawal-002-live-settlement) later
verified and spent output 0.

### No-quorum refund rehearsal

The operator funded `511b6a21899efc717fa789481f53f7028fd63cecde9a6788743f3e913ed002b3:1`
with 1 Testnet GRC. Attestation before six confirmations was rejected.
`solchaintest1` produced one approval at eight confirmations. Inspection
at finalized Devnet slot 535920881 found the swap and outpoint unused.

On `gridtestbridge1`, the refund wallet owned the refund key and the saved
redeem script reproduced the funded HTLC address. Refund attempts before T1
were rejected. A later attempt returned refund transaction
`ef0c179a769871e1039091c61dba4e0656ba68e98c0ed92f6f57e7e93ce57814`.
The decoded refund spent the original deposit outpoint and paid 0.99900000
GRC at output 0 to `mg82pXccd1zcM9ZRu2GC7Rsmvey1wTsayG`. The operator
observed one confirmation in block
`b79070e67ea2aec7c16621989632d6fc45009e3ced83a6e514ca47a5e78d87f8`.
The operator later observed 930 confirmations on `gridtestbridge1` in the
same block, passing the six-confirmation threshold.

### No-reveal expiry and refund rehearsal

The operator verified that the Devnet escrow held 100000000 base units
(1 wGRC) in its pending vault. With the preimage kept private, the operator
expired the escrow on `solchaintest2` after T2 (`1798067915`).
The finalized outcome was `expired`, the vault closed, and the observed
mint supply decreased by 100000000 base units.

After T1 (`1798089515`), `gridtestbridge1` used the saved redeem script
and the depositor's refund key to refund the original Testnet HTLC. The
operator verified the input and destination at seven confirmations,
passing the six-confirmation threshold.

| Evidence | Value |
| --- | --- |
| Gridcoin funding outpoint | `e8e1f755dfbf6f78ada70eeab3c9470b032b1cca3a9fc6946b4494b7081f0e76:1` |
| Devnet expiry transaction | `iHPDkH1kX9eBiq8zqAVgHzbcu7emuFtchxix7LUxNz56z4AoW5Mfchp3P5e5v9GnSWXz7kJ8wLtEbTbi3eQjuog` |
| Gridcoin refund transaction | `079ced8ffd512268bb3bd452d36182733f5c486b2b38a44da563cbea22d9ea8b` |
| Gridcoin refund block | `a2c3e40f2fd4de2a3b7d176b62ee8435fb2f4dc2e49fc2e847b02f2b638cacc4` |
| Refund output | `0.99900000 GRC` at output 0 to `mfmCY1be38HJktPcXjdX1Ad93AGEeaDn1c` |

## Relayer connectivity

On 2026-12-20 the operator ran `node scripts/check-pilot.cjs` from the
repository root on each relayer. All nine checks passed. Each relayer
queried its assigned database and Gridcoin Testnet node from the inventory
above and retrieved a finalized Solana Devnet slot.

| Relayer | UTC start | Gridcoin height | Finalized Devnet slot |
| --- | --- | ---: | ---: |
| `solchaintest1` | 12:45:25 | 3370005 | 535146125 |
| `solchaintest2` | 12:49:48 | 3370005 | 535147221 |
| `solchaintest3` | 12:58:02 | 3370010 | 535149280 |

Nodes 1 and 2 reported the same tip at height 3370005,
`0b39c8593b8b1dc4450acfa17c6ba0015df39c8454015b058abe864592bd7599`.
Node 3 was checked later and reported
`1e8dab5ccecf0ee543629a38d5c8c96905484d44bdcdeff1a7f19c946ff3b6c4`
at height 3370010. Its hash at 3370005 was not sampled.

The three databases share one PostgreSQL server. All three relayers used
`https://api.devnet.solana.com` and returned Devnet genesis
`EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`. Separate Solana RPCs
and independent key custody remain unverified.

### Separate Solana Devnet providers

Use one provider per VM. The pilot accepts these HTTPS URL formats in
`ANCHOR_PROVIDER_URL`. Replace KEY locally with the provider-issued key.

| Relayer | Proposed Devnet URL |
| --- | --- |
| `solchaintest1` | `https://api.devnet.solana.com` |
| `solchaintest2` | `https://devnet.helius-rpc.com/?api-key=KEY` |
| `solchaintest3` | `https://solana-devnet.g.alchemy.com/v2/KEY` |

Keep the URL in the relayer's private environment. For systemd edit the
existing `ANCHOR_PROVIDER_URL=` line in `~/.config/wgrc-bridge/service.env`
(mode 600). For a manual Bash session, use the following from the repo root.
Paste the full URL when prompted. Run any manual relayer commands from
that same shell. An unset variable defaults to the public endpoint in
the pilot check and launcher.

```bash
read -rs -p 'Devnet HTTPS URL: ' ANCHOR_PROVIDER_URL
printf '\n'
export ANCHOR_PROVIDER_URL
node scripts/check-pilot.cjs
```

Verify the reported host on each VM. The check verifies Devnet genesis,
a finalized slot and a program account query. A zero account count alone
does not establish whether the bridge is deployed. Run
`node relayer/scan-solana.cjs 0 > /dev/null` to exercise the read-only
watcher with the built IDL. Check its exit status. For an existing active
systemd service, apply the new environment at the next controlled restart.
Record the three hosts, timestamps, slots and watcher results before
checking off separate endpoints. Keep URLs with keys out of logs and git.

## Pinned Gridcoin build

Use source revision `a84c3f1f782bd0e6102ad6e0ee103ff4e2bbbda8`
for all three Gridcoin Testnet operators and the user's Gridcoin wallet.
This is the merge commit for the exact 32-byte HTLC change. GitHub's
commit comparison confirms that it contains the two-party HTLC change,
the standard-input policy change, and the 5.5.3.1-testnet release commit.
[Pinned source](https://github.com/gridcoin-community/Gridcoin-Research/commit/a84c3f1f782bd0e6102ad6e0ee103ff4e2bbbda8)
· [Exact-length change](https://github.com/gridcoin-community/Gridcoin-Research/pull/3633)
· [Two-party HTLCs](https://github.com/gridcoin-community/Gridcoin-Research/pull/3611)
· [Standard-input policy](https://github.com/gridcoin-community/Gridcoin-Research/pull/3610)

The upstream [CMake Functional Tests run](https://github.com/gridcoin-community/Gridcoin-Research/actions/runs/47742548170)
passed at this revision. The three operator VMs passed the unfunded
redeem-script comparison. See the [pilot validation record](#pilot-validation-record)
for the remaining checks.

## Build and run the upstream HTLC tests

Use a fresh source checkout on a Linux build host with the dependencies in the
[pinned CI workflow](https://github.com/gridcoin-community/Gridcoin-Research/blob/a84c3f1f782bd0e6102ad6e0ee103ff4e2bbbda8/.github/workflows/cmake_functional.yml).

```bash
git clone https://github.com/gridcoin-community/Gridcoin-Research.git
cd Gridcoin-Research
git checkout --detach a84c3f1f782bd0e6102ad6e0ee103ff4e2bbbda8
git rev-parse HEAD
cmake -S . -B build -DENABLE_DAEMON=ON -DENABLE_TESTS=ON
cmake --build build --parallel
build/src/test/test_gridcoin --run_test=htlc_tests
python3 test/functional/test_runner.py --configfile="$PWD/build/test/config.ini" rpc_htlc.py
```

Use `-DENABLE_GUI=ON` in a separate build directory if the user needs the GUI
wallet. Record the source revision, built executable version and SHA-256,
and both test results alongside the binaries.

## Validate on the three operator VMs

1. Verify the running binaries on `gridtestbridge1`, `gridtestbridge2`, and
   `gridtestbridge3`, and the user's wallet, against the build record. Confirm
   each node is synced to Gridcoin Testnet. Record the genesis hash, best block,
   and height. Use six confirmations as the initial pilot policy for funding
   and terminal spends, and record observed delays against the timing budget.
2. Use distinct test-wallet claim and refund keys. Run unfunded
   `createhtlc <claim_pubkey_hex> <refund_pubkey_hex> <sha256_hex> <unix_timeout>`
   with identical inputs on every node. Compare the returned redeem script
   bytes and P2SH address. Repeat with the same keys reversed and verify the
   result differs. Save the original redeem script before funding.
3. Fund a small Testnet HTLC and wait for six confirmations. Register the
   exact redeem script in the claim wallet with
   `addredeemscript <redeem_script_hex>` if the wallet does not have it.
   Check that the returned P2SH address matches the funded output. Run
   `claimhtlc <txid> <vout> <preimage_hex> <destination>` from the claim wallet
   using the correct 32-byte preimage. Record the spend txid and confirm
   acceptance by a second node and eventual confirmation on all three.
4. Fund a separate output with a hash of a 31-byte preimage. Verify the claim
   fails even though the preimage matches the hash. Record the rejection
   and recover the test funds via the refund path.
5. For an unclaimed output, confirm `refundhtlc <txid> <vout> <destination>`
   fails before the clock-time lock becomes eligible. After eligibility,
   verify relay to a second node and confirmation on all three. Record
   funding outpoints, spend txids, locktimes, rejection messages, and depths.

Keep the Phase 7.1 validation open until the pilot binary hashes, contract
match, and live claim and refund results are recorded.

## Historical reserve verification

All three pilot wallets returned an empty filtered listunspent and no spent
flag for the 0.999 GRC reserve output at 6,801 confirmations. Those results
do not establish spend status. On each relayer, use its assigned Testnet
node and run twice as the same account used for proposal inspection:

```bash
cd ~/solana-projects/wGRC-bridge
unset GRC_BRIDGE_RPC_URL GRC_BRIDGE_RPC_USER GRC_BRIDGE_RPC_PASSWORD
unset GRC_RPC_URL GRC_RPC_USER GRC_RPC_PASSWORD
input=9520333d8bbbcaf6c2067720ff7cc12cfb3a05cbd17b9d82d5f8e14a5b20b427:1
node scripts/reserve-history.cjs "$input"
node scripts/reserve-history.cjs "$input"
```

Check the reported node, origin block, amount (89800000 base units) and
unspent status. Compare at the same tip. If the tip moves, rerun the
command. The first historical scan checks decoded inputs from the funding
block through the snapshot tip. Each validator keeps its own trusted
checkpoints under ~/.local/state/wgrc/reserve-testnet-v1 with progress saved
every 128 blocks. Never import another validator's checkpoint. Append
`--rebuild` for an independent full rescan if local state is suspect.
An orphaned checkpoint forces a rescan. Missing history, a disconnected
block or any confirmed or pending spend prevents approval. A successful
check describes that node's snapshot only and does not reserve the input.

## Withdrawal client preflight

Use a freshly built IDL. On `gridtestbridge1`, create a dedicated Testnet
claim address with `gt getnewaddress 'wGRC-Withdrawal-Claim-005'`.
Back up the wallet. For this pilot the same wallet knows the reserve
redeem script and owns the claimant key. A production claimant needs
independent key custody. On `solchaintest1` use the owner wallet and
the assigned Gridcoin RPC from `relayer/bridge.dev.json`.

```bash
cd ~/solana-projects/wGRC-bridge
export ANCHOR_PROVIDER_URL=https://api.devnet.solana.com
export ANCHOR_WALLET="$HOME/.config/solana/devnet.json"
unset WGRC_SURFPOOL_TIME_TRAVEL GRC_RPC_URL GRC_RPC_USER GRC_RPC_PASSWORD
unset GRC_BRIDGE_RPC_URL GRC_BRIDGE_RPC_USER GRC_BRIDGE_RPC_PASSWORD
export WGRC_MAX_FUNDING_FEE_BASE_UNITS=100000
umask 077
install -d -m 700 "$HOME/wgrc-recovery"
file="$HOME/wgrc-recovery/withdrawal-005.json"
input=5cebb0e54374d2dc399a72cc59e77e2b83373af7116c89783055db071ef8371b:1
read -r -p 'Public Gridcoin claim address: ' claim
node scripts/htlc-withdrawal.cjs prepare "$file" 0.10000000 "$claim"
node scripts/htlc-withdrawal.cjs simulate "$file"
node scripts/htlc-withdrawal.cjs preflight "$file" 100000 "$input"
node scripts/htlc-withdrawal.cjs status "$file"
```

This example uses Withdrawal 004 change. Verify it is still unspent before use.
Only prepare once. It writes the preimage with exclusive creation and
mode 0600. Back up the file privately. T2 is 12 hours from preparation,
T1 is 18 hours. At least eight hours must remain before T2 at lock.
Simulation checks only Solana. A full preflight must show both
`simulation: passed` and `gridcoin: passed`. Expect `absent` before locking.
Recheck this change output before reuse. The validator scan requires
six confirmations and uses the historical verifier for older reserve inputs.
Preflight neither reserves inputs nor proves both signing wallets can sign. The example
funding fee is 0.001 GRC, separate from the eventual claim fee.

### State-changing steps for a scheduled rehearsal

Only after checking the deployment, both signing wallets and recovery
readiness, run `node scripts/htlc-withdrawal.cjs lock "$file" 100000 "$input"`.
This repeats preflight and submits only the Solana lock. Check `status`
after any timeout. Reuse the same file. Send the public swap PDA to the
coordinator for [proposal and binding](../docs/swap-approvals.md).
If funding was never bound, use `node scripts/htlc-withdrawal.cjs refund "$file"`
at or after T1. Otherwise use quorum recovery or settlement.

After funding, set `funding_txid` to the confirmed Testnet funding ID.
Run `node scripts/htlc-withdrawal.cjs verify-claim "$file" "$funding_txid"`.
It checks the finalized pending escrow, exact authorized transaction,
HTLC amount, script and unspent status, six confirmations and the pilot
four-hour T2 and ten-hour T1 margins. This conservative claim cutoff can
leave a late withdrawal for recovery. The claim publishes the preimage.
Use a fresh owned payout address in `destination` and a trusted local
wallet or an SSH tunnel to the assigned wallet for that operation.

```bash
# Separate terminal on solchaintest1
ssh -p 9977 -N -o ExitOnForwardFailure=yes -L 127.0.0.1:35715:127.0.0.1:25715 dm@gridtestbridge1
```

```bash
# Original terminal, after verifying the funding and destination
GRC_BRIDGE_RPC_URL=http://127.0.0.1:35715 node scripts/htlc-withdrawal.cjs claim "$file" "$funding_txid" "$destination"
```

Verify the resulting spend and payout independently. An uncertain claim
response may already have exposed the preimage. Inspect the spend before
any retry. Use the existing settlement relay for the published preimage.

## Withdrawal 002 live settlement

On 30 December 2026 the operator completed the first live withdrawal from
Solana Devnet to Gridcoin Testnet using the reserve credit from Deposit 001.
Withdrawal 001 had expired before locking and its swap was absent.

The Devnet program upgrade finalized at slot 538441861. The subsequent
IDL publication failed. The clients used the local IDL. Synchronizing
`target/idl/wgrc_bridge.json` fixed stale account definitions on relayers
2 and 3. All three then computed the same proposal digest. Validators 1
and 2 signed it. All three confirmed the finalized binding.

| Solana Devnet evidence | Value |
| --- | --- |
| Swap | `Hsw1EMRzN55HE1yCUuhMgHxX2Y4qPYPS4ZvqTZBpzQc2` |
| Vault | `AjXzyphXHc2dNXFifDuFWEpo6BEVHe8K9soxNdfAgQZT` |
| Lock | `25PGXwSUP73PduyxTpyBja3rQcHPrxruom2LkNgG2yd6uw2kRMkvM7XXRVWf741CdofhpAxYtG99ZEo6Ee574hKy` |
| Bound digest | `4b8aac211ade9b1f6ec4fb881eae3c518aab5e23b3661d85d70ae9b1b456334c` |
| Binding | `4hh2fuXX9JjDxFzLgVYGXuNfbPQRcsDWz3CBgm6jZUWig8baWNZDTBzX3h1HWz2cSPbpTLBm6Zzu5XJoQ7Kqu3V2` |
| Settlement | `3T7buNhgpoyXk71hw7usr58yzAhEbBvoU4w2G2xhsUvLQq9jtm7Jg1Mft9zqM9apCbyc8Sg1NokKozBpGn8PBjzi` |

The first reserve wallet produced a partial 300-byte transaction. The
second completed it at 372 bytes. The saved bytes passed native verification
before broadcast. A changing tip interrupted the first claim inspection.
A fresh read passed at 173 confirmations. The claim ran at 176 funding
confirmations through an SSH tunnel.

| Gridcoin Testnet evidence | Value |
| --- | --- |
| Spent reserve input | `579ddc20687a02fac116484fd904a171e4f9577fcea30a14a1ce3e0eadea225e:0` |
| Funding transaction | `5cebb0e54374d2dc399a72cc59e77e2b83373af7116c89783055db071ef8371b` |
| Funding block | `e0349f983defc5de7c24a8f70d5ce5207455ccff2580db5e1bba1784248bc619` |
| Output 0, claimed | 0.100 GRC to `2NC9bnBmGbdnQu4Y5pDXL9132QtERAHSGuQ` |
| Output 1, unspent at verification | 0.898 GRC to `2N7g6xVPeq9u9vSVotRyDmC4qgk4msq2Exm` |
| Claim transaction | `986d96da52fa8a477bef798652caa8ff0c5bbd0687fa80b4afb518d98a6d29d1` |
| Claim block, six confirmations | `ea56030fe17d8cef1a17460a8cc6ce332921d79271d0bdfa6184a1afe96f9d66` |
| Claim output 0 | 0.099 GRC to `mmDG59LxUdbuhoPtsckuu55ARctPZmbkfm` |

After checking the payout, the owner piped the matching preimage from
the recovery file to the settlement client. The swap changed from
`pending` to `settled`. The vault held 0.1 wGRC before settlement and
the finalized account lookup returned null afterwards. Mint supply fell
from 8,757,700,000,000 to 8,757,690,000,000 base units (87,577 to
87,576.9 wGRC).

The 0.999 GRC input reconciles to 0.898 change, 0.099 payout, 0.001
funding fee and 0.001 claim fee. The reserve decreased by 0.101 GRC for
a 0.1 wGRC burn. Account for the extra funding fee in reserve policy.
Node 1 saw change at 187 confirmations and nodes 2 and 3 at 190 in the
same funding block. All three rejected the old input. To repeat the
negative test, expect `Output already spent or has a pending spend`:

```bash
node scripts/reserve-history.cjs 579ddc20687a02fac116484fd904a171e4f9577fcea30a14a1ce3e0eadea225e:0
```

## Withdrawal 003 unfunded refund

On 30 December 2026 the owner locked 0.1 wGRC on Devnet. The relayers
withheld funding authorization. The owner balance fell from 668.9 to
668.8 wGRC and the vault held 0.1 wGRC. An early refund attempt failed
in the client. The escrow remained pending with a null funding digest.

| Evidence | Value |
| --- | --- |
| Swap | `34QEBpfsd9V6KKKVg4TkwnGsT6p7FMVnBwrAPSDMqfA9` |
| Vault | `3NT8CJvWjmTLVA3Rd6z57C6q4B5BGjf5WN5m3z1gzGdu` |
| Lock | `46JFbwYA7bd8NQiuWHekxwz3AMtBBuVFwVjjZk3ineVZDXZzhRCjMgD3VuCcpZobu82TYAoSxUnYh9qjhcFdZZyP` |
| Refund | `4iweZZrtZkLM3j9WMkSa1sjCsp3noaN4aXBaug8DATam8sTSVisCG2QR32C23WrxFmnXHSYbt9218TAA4xjtAR7y` |
| T1 | 31 December 2026, 09:50:42 CET (Unix `1798707042`) |

At 10:00:27 CET the timing check showed 585 seconds past T1. The
withdrawal was still pending and unbound. The owner submitted the refund
and the finalized record showed `refunded`. The vault closed, the owner
balance returned to 668.9 wGRC and supply stayed at 87,576.9 wGRC.
The pilot charged no expiry fee. A second client attempt returned
`No pending withdrawal`. Neither rejection required a Devnet transaction.

All three nodes reported Withdrawal 002 change output
`5cebb0e54374d2dc399a72cc59e77e2b83373af7116c89783055db071ef8371b:1`
unspent at 198 confirmations before the test and at 930, 930, 931
confirmations respectively afterwards. The output remained 0.898 GRC.

## Withdrawal 004 funded refund

On 31 December 2026 the owner locked 0.1 wGRC on Devnet. Two reserve
wallets signed the authorized transaction spending Withdrawal 002 change.
The client verified the HTLC at 14 confirmations. The owner withheld the
preimage. On 1 January 2027 the Testnet wallet refunded the HTLC to the
multisig reserve after T2. The owner submitted two matching recovery
approvals after T1 and the swap reached `refunded`.

| Evidence | Identifier |
| --- | --- |
| Swap | `4aQcmiTB54pc8gAax2Ps7KNJLBfAsdWUZNcY4TSw1F9B` |
| Devnet lock | `2HMT9xTwYvRZZgbDryGDdZsEBLnUvw7wsoXVAELuZgUjX4dD4cSK6gfg2sMgCfDz8S5ZC4nW82Qo3FTn4SfDvnAe` |
| Funding authorization | `5WGvwDSZqL2FNPtrTZegVJLWkpXx3U5NHzsxWQzSWeJ6KfUXC4qdYD9dmR3ghxoQxn6AtcJJU9uih8H15j8Rzx19` |
| Funding digest | `0821de4195eccace3776bfee2c194ed975b5a69b38adb66958d05edfa2a8840a` |
| Testnet funding | `9520333d8bbbcaf6c2067720ff7cc12cfb3a05cbd17b9d82d5f8e14a5b20b427` |
| Testnet refund | `9c8e2883f3612b685bccd7e132eb2fbf60f102b0b66fab8a01b6cccdcbfcf1d9` |
| Recovery digest | `f5c2f33fd7212b3027764705b1ae8350310dca6654cdbcad42b3c576e32b2b15` |
| Devnet recovery | `tSMCHp9rhwK7roA8hC4GkfFVTvK3SbjyiDZb4seTg9tJo4ejCHvzVGk6UBx3w58hUXgo7hLBh8obq59YeDdxq1i` |
| Closed vault | `BMLJJkxPqYLwrm68tY1ipjg1kjASmw7Eug47AND4XF34` |

The owner balance returned to 668.9 wGRC. Supply remained 87,576.9 wGRC
with zero pending withdrawals, zero expiry fee and no additional burn.
The vault lookup returned `AccountNotFound` as expected after closure.

### Reserve reconciliation

Funding output 0 was the spent HTLC. Checking it as reserve change correctly
returned `Reserve output mismatch`. Use the two reserve outpoints below on
each relayer with its assigned Testnet RPC. Confirmation counts are snapshots.

```bash
node scripts/reserve-history.cjs 9520333d8bbbcaf6c2067720ff7cc12cfb3a05cbd17b9d82d5f8e14a5b20b427:1
node scripts/reserve-history.cjs 9c8e2883f3612b685bccd7e132eb2fbf60f102b0b66fab8a01b6cccdcbfcf1d9:0
```

| Node | Change confirmations | Refund confirmations | Unspent total |
| --- | ---: | ---: | ---: |
| gridtestbridge1 | 955 | 28 | 0.896 GRC |
| gridtestbridge2 | 957 | 30 | 0.896 GRC |
| gridtestbridge3 | 960 | 33 | 0.896 GRC |

Each node saw both outputs unspent at the same tip within its final pair of
checks. The original 0.898 GRC covered 0.797 change, 0.099 returned to
`2N7g6xVPeq9u9vSVotRyDmC4qgk4msq2Exm` and two 0.001 GRC fees.
The wallet-based status report showed zero because its `listunspent` view
omitted the multisig outputs. These checks cover only the selected outputs.
The pilot remains undercollateralized.

## Withdrawal 005 late claim

In the post-T2 claim-wins rehearsal, Gridcoin confirmed the claim and rejected
the refund attempt with RPC error `-25` and no refund txid. The error text
alone does not identify the reason for the initial rejection. Both nodes
reported the same claim block at 8 and 9 confirmations.

| Evidence | Value |
| --- | --- |
| HTLC funding outpoint | `126dc6a664da1b985afdcb596f274e519a7c765a07696735046ba2228f5e6a08:0` |
| Reserve change at funding output 1 | 0.696 GRC |
| Gridcoin claim | `cbe2805d228adbb7f8252e4c6c07dda1a65149c523a278dc5c27f19f34a0646c` |
| Claim block | `e1a46d4c68e4812ee838a38cbe0e3bd66086bc8eee4df9c20d1fda9f140cdedd` |
| Claim payout at output 0 | 0.099 GRC to `n4ADryZMHK3VGaaAWQ46AKtGJ3HQNLDMWn` |
| Solana swap | `82ij5hJpkFpPizdcTBfERJzF7WJfijFaCkgsadNeEANM` |
| Devnet settlement | `3zFmie3T9kAruxq8YzzGS3Fx4SQeNjCZqEZYFxwZD4aKN2nH9vj59c6qaf6VMoQZoi1hC9xh4WLCsP2442GsCMAy` |
| Closed vault | `9A6bn5SQWe8cXfhBkuad4VoJEpnPDdBfJdNwaCKuxPUR` |

The operator extracted the preimage from the confirmed claim. Solana finalized
the swap as `settled` and burned 0.1 wGRC. Supply fell from 87,576.9 to
87,576.8 wGRC. The finalized vault lookup returned `AccountNotFound`,
as expected after closure.

This run verifies the claim-wins workflow. The operator verified the confirmed
Gridcoin spend before settling. The current Solana instruction checks the
preimage and the escrow state. The refund-wins case with a competing claim
and possible preimage exposure remains open.

## Withdrawal rehearsals

The [offline Surfpool run](../VALIDATION.md#74--withdrawals) at `48bed99`
passed with synthetic Gridcoin evidence. Before funding, verify the withdrawal client, Devnet program and
validator set, current unspent reserve outputs, fee budget and multisig
signing RPCs on the assigned Testnet nodes.

| Live case | Evidence to record |
| --- | --- |
| Successful claim | [Passed on 30 December 2026](#withdrawal-002-live-settlement) |
| No funding authorization | [Passed on 31 December 2026](#withdrawal-003-unfunded-refund) |
| Funded without claim | [Passed on 1 January 2027](#withdrawal-004-funded-refund) |
| Post-T2 late claim wins | [Passed in Withdrawal 005](#withdrawal-005-late-claim) |
| Refund wins against a competing late claim | Pending |

If an authorized transaction has an unknown outcome, keep the escrow locked.
Record the confirmed spend before choosing settlement or recovery. The pilot
charges zero expiry fee. Keep private keys and unpublished preimages out of
the record.

## Public proposal rehearsal

Use a fresh offline Surfpool ledger on solchaintest1 with the updated IDL,
the v0 bridge and time travel enabled. Run `npm test`. The suite creates
local validators, a funded Solana escrow and synthetic Gridcoin bytes.
It exercises unauthorized publication, incomplete and corrupt uploads,
draft cleanup, two-chunk publication, a separate read-only client, retry
and sealed immutability before the existing quorum binding race. Expect
`Public withdrawal proposal sealed, retrieved and verified before binding`.
The operator observed that milestone on `solchaintest1` at `461ff4c`
with `--slot-time 1000`. All five coordination tests and the full
integration suite passed.
For 7.5.3 rebuild the IDL and v0 program before deploying to a fresh
ledger. Run `node --test tests/coordination.cjs` and
`cargo test -p wgrc-bridge coordination::tests` before the integration run.
Expect `Asynchronous withdrawal votes and atomic reserve input locks passed`
followed by the binding, burn and recovery milestones. The test submits
separate validator transactions, rejects split and duplicate votes, changes
a vote, races two swaps for one input and checks rollback before retrying
with a new proposal. No Gridcoin wallet or manual file transfer is required.
The operator observed the milestone on `solchaintest1` at `f2c21c8`.
The seven JavaScript coordination tests, three Rust coordination tests
and full integration suite passed.

The live Gridcoin inspection and cross-host discovery require a separate
Devnet rehearsal after deployment.

## Public reserve signing rehearsal

Run `node --test tests/withdrawal-contribute.cjs tests/withdrawal-fund.cjs`
on solchaintest1. Rebuild the IDL and v0 program and deploy to a fresh
offline Surfpool ledger as in the public proposal rehearsal. Run `npm test`
with time travel enabled. Look for
`Public Gridcoin reserve contributions verified for two distinct signers`.
The suite uses synthetic Gridcoin bytes and local secp256k1 keys. It tests
an absent binding, a competing proposal, an unauthorized publisher, a
resumed two-chunk upload, retries and rejection of a copied signature.
Confirm compatibility with actual Testnet wallet signatures separately
using the [pilot client](../docs/coordination.md#public-reserve-contributions).

## Isolated validator rehearsal

Planned for [Phase 7.5](../README.md#75--decentralized-validator-coordination)
after the coordination accounts and workers are implemented. The existing
manual JSON handoffs do not pass this test.

1. Give each operator a separate database, keys, private Gridcoin wallet RPC
   and Solana RPC access. Block direct traffic between operator environments.
   Preserve each node's access to its own services and the public networks.
   Exclude SCP, shared storage, shared databases and central message relays.
2. Run with validators 1, 2 and 3 online. Repeat with only 1 and 2, 1 and 3,
   then 2 and 3. Use fresh swaps and independently verified unspent inputs
   for each run. Start each pair without preloaded approvals from the third.
3. Repeat deposit release and expiry, withdrawal settlement, unfunded refund
   and funded recovery. Let workers discover proposals and votes from Solana
   and spends from Gridcoin. Never move a user's recovery file between nodes.
4. Interrupt the proposer after binding and the broadcaster after submission.
   Restore one worker with its own keys and an empty local database. Test
   quorum loss separately. Preserve time-critical exits during interruptions.
5. Record the connectivity restrictions, active pair, program and validator
   version, proposal digests, signatures, txids, outpoints, confirmation depths
   and terminal balances. Compare supply and reserve changes at named tips.
   Mark any manual coordination or duplicate economic effect as a failure.
   Record results in the [validation matrix](../VALIDATION.md#75--decentralized-validator-coordination).

## Pilot validation record

- [x] Three-operator unfunded redeem-script comparison. The operator reported
  that `gridtestbridge2` and `gridtestbridge3` returned the same redeem script
  as `gridtestbridge1` using the same explicit public keys, hash, and timeout
  despite using different wallets. No GRC was sent for this probe.
- [x] Reversed-key probe on the three operator VMs. With the same dummy hash
  and timeout `1797497604`, all three returned the same reversed redeem
  script and address `2N4nMoGBNiUftbwU9DNaHbGmJ7JP3xuNiTo`. Both differ
  from the original probe, and the RPC returned the expected swapped
  sender and receiver keys.
- [x] The user's wallet on `gridtestnet` matched the three operators'
  redeem scripts and P2SH addresses for both key orders, using the same
  dummy hash and timeout `1797497604`.
- [x] Record the pinned operator build, all three running binary hashes,
  and passing local upstream HTLC tests.
- [x] Confirm a 32-byte claim and observe the spend on a second node before
  confirmation.
- [x] Record the confirmed claim's depth on the other operator nodes.
- [x] Record rejection of a correct 31-byte preimage for a separate contract.
- [x] Record the early refund rejection for the unclaimed output.
- [x] Observe relay and confirmation of the refund once the lock is eligible.
- [x] Record the confirmed refund's depth on the other operator nodes.

The reference output from `gridtestbridge1` used timeout `1797497604`, a
32-byte dummy hash ending in `01` with all preceding bytes zero, and address
`2Mux4etCQyk2X6BUXRVkDRHg6yeBzijmxFP`. The script begins with
`6382012088`, the claim branch's 32-byte size check.

```text
Claim public key:  02818be49ef0abeb6260d13b2eb149dd123906733946c39cfc16de480e713a7dfc
Refund public key: 0296dc1ee7cf9aeeb7b27625b6e2cb3c7a52a96d87e0cfc72e60bc91c34adde682
Redeem script:     6382012088a8200000000000000000000000000000000000000000000000000000000000000001882102818be49ef0abeb6260d13b2eb149dd123906733946c39cfc16de480e713a7dfcac670404a3236bb175210296dc1ee7cf9aeeb7b27625b6e2cb3c7a52a96d87e0cfc72e60bc91c34adde682ac68
```

### Funded 32-byte claim

| Evidence | Observed result |
| --- | --- |
| Funding outpoint | `1465ade90fcfba38fff1f03107d14c638721e0b66497f4e8e9c60c7e0f32ddf7:1` |
| Funded output | 1.00000000 Testnet GRC to `2MuhL9SoSyU8CEm9S1nvDG3dMtyLTT5YjhG` |
| Funding depth before claim | 27 confirmations on `gridtestbridge1` |
| Claim transaction | `130d522b63fb27defb746ce7dfea15bb99447c95dd056de2b9b614a981314a1b` |
| Pre-confirmation relay | Claim txid observed in `getrawmempool` on `gridtestbridge3` |
| Confirmed receipt | 0.99900000 Testnet GRC to `n18WaYskEz8wRzXryeyfgxauYxXqCNQ3TH` at 13 confirmations on `gridtestbridge2` |

The initial claim on `gridtestbridge2` returned RPC error `-4` because its
wallet lacked the redeem script. Importing the original script with
`addredeemscript` returned the funded P2SH address. Retrying `claimhtlc`
against the same outpoint succeeded.

### Rejected 31-byte claim

The operator reported funding 77 Testnet GRC to
`2N6Fw31YQeLe4K2X6v3Cce14Dea4Bgendo7` in transaction
`a770a14e29d87fdd1f04eed21a75b56277100ce650d059fbd78d2c160b245c72`.
After importing the redeem script on `gridtestbridge2`, the operator
attempted to claim output 1 using the 31-byte preimage used to derive the
contract hash. RPC returned error `-8`, “The preimage must be 32 bytes
for this contract.” VM 3's mempool was empty afterward.

The funding transaction showed 77 Testnet GRC at output index `1` and
11 confirmations. On `gridtestbridge1`, `refundhtlc` against that outpoint
returned RPC error `-25`, “HTLC timeout has not yet passed.” The node
reported current time `1797597685` and timeout `1797682688`
(2026-12-19 12:18:08 UTC). A second early attempt at `1797675300`
returned the same error.

### Funded HTLC refund

After the lock became eligible, `gridtestbridge1` refunded the same
outpoint with transaction
`b7eaac99428f033dca3a26cc1ad97abe89a88a7d16cbc42c380e8c223f90fa8e`.
`gridtestbridge3` observed the transaction in its mempool before
confirmation. The refund credited 76.99900000 Testnet GRC to
`mm428N1XjFRjmoJymdjqXMztg2omjdYe6k` in the refund wallet.
`gridtestbridge1` reported inclusion in block
`96f1b863b5deccf8f381a29777ab280d64370a23d5a52c92fefe695708713fba`
and later reported 42 confirmations.

### Confirmation depth across operator nodes

| Node | Claim confirmations | Refund confirmations |
| --- | ---: | ---: |
| `gridtestbridge1` | 1,994 | 42 |
| `gridtestbridge2` | 13 | 93 |
| `gridtestbridge3` | 1,996 | 95 |

These counts were observed at different times. All three nodes reported
claim block `da10cc02f3f92d198f46b1e0ad1d6262dfc3f42df86be615669d3845f7ec4b90`
and refund block `96f1b863b5deccf8f381a29777ab280d64370a23d5a52c92fefe695708713fba`.

### Build provenance and local tests

On `gridtestbridge1`, the source checkout was at
`a84c3f1f782bd0e6102ad6e0ee103ff4e2bbbda8` with no tracked changes.
The build reported `v5.5.3.2-a84c3f1f782b`. The `htlc_tests` suite
passed all 15 cases, and `rpc_htlc.py` passed. Both commands exited with
status 0.

The artifact `build/bin/gridcoinresearchd` and the running Testnet daemon
on each of `gridtestbridge1`, `gridtestbridge2`, and `gridtestbridge3`
all had SHA-256
`64bd6b6508d0f5f58d1d2c8a0fe7cf454e95df33d3961e64861c0c766dc71df7`.
VMs 2 and 3 were cloned from VM 1.

After the unfunded wallet checks, the operator installed an official
Testnet build on `gridtestnet`. The running `gridcointestnetd` reports
`v5.5.3.3-unk` and has SHA-256
`28fa28a103cf8327b93eb6a390adf3fd9bf729d8fdad4b701eb543631d582608`.
The earlier matching scripts describe the wallet build used at the time.
Record the replacement build's release provenance and fresh probe results
before closing the Gridcoin pilot.
