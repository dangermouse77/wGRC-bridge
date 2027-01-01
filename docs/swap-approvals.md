# HTLC swap approvals v1

The commands below describe the current file-based pilot.
[Phase 7.5](../README.md#75--decentralized-validator-coordination) proposes
publishing the public proposal, votes and reserve signing contributions in
[Solana accounts](../DESIGN-MULTI-OPERATOR.md#decentralized-validator-coordination).
Keep the approval payloads distinct from the transport encoding. Any change
to signed bytes requires an explicit version and new compatibility tests.
Solana attester votes and Gridcoin reserve signatures enforce separate
quorums. Neither substitutes for the other.

Validators sign the 32 raw bytes of `SHA256(payload)` with their configured
Solana Ed25519 attester keys. Encode the fields below in order, with no padding,
length prefixes, or trailing bytes. Integer fields are little-endian. Signed
integers use two's complement. Keys and digests are raw bytes.

## Common prefix

| Field | Encoding |
| --- | --- |
| Domain | 9 ASCII bytes, `wGRC-swap` |
| Protocol version | `u16`, value 1 |
| Action | `u8`, 1 for deposit mint, 2 for withdrawal funding |
| Gridcoin genesis hash | 32 bytes, decoded from RPC hex in display order |
| Solana genesis hash | 32 bytes, decoded from base58 |
| Solana program ID | 32 bytes |
| Bridge configuration PDA | 32 bytes |
| wGRC mint | 32 bytes |
| Validator-set version | `u64` |
| Secret hash | 32 bytes, `SHA256(preimage)` |
| Gross amount | `u64`, base units |
| Net amount | `u64`, base units |
| Successful-swap fee | `u16`, basis points |
| T1 | `i64`, user-funded leg's Unix deadline in seconds |
| T2 | `i64`, bridge-funded leg's Unix deadline in seconds |

The prefix is 246 bytes. Treat the genesis hashes as pinned bridge
configuration values. Require both clients and validators to check them
against their RPC networks. The program checks the prefix against the bridge
configuration and applies the fee and deadline rules for the action.

## Deposit mint

Append these fields in order. The full payload is 412 bytes.

| Field | Encoding |
| --- | --- |
| Solana recipient wallet | 32 bytes |
| Gridcoin HTLC claim public key | 33-byte compressed secp256k1 key |
| Gridcoin HTLC refund public key | 33-byte compressed secp256k1 key |
| Funding txid | 32 bytes, decoded from RPC hex in display order |
| Funding output index | `u32`, zero-based |
| Gridcoin redeem-script commitment | 32 bytes, `SHA256(raw redeem script)` |

The depositor signs `SHA256(ASCII("wGRC-depositor") || payload)` using the
private key corresponding to the HTLC refund public key. Encode the signature
as the 32-byte big-endian ECDSA `r` followed by the 32-byte big-endian `s`.
Require low-S and verify against the refund public key. The depositor signs
after the funding txid and output index are known. Validators verify this
signature before attesting and independently reconstruct the redeem script
from the claim key, refund key, secret hash, and T1. They check the commitment
and the actual confirmed, unspent output, including its script and gross
value. Substituting the recipient changes the signed digest.

## Withdrawal funding

Append these fields in order. The full payload is 444 bytes.

| Field | Encoding |
| --- | --- |
| Solana withdrawal escrow PDA | 32 bytes |
| Solana withdrawal refund owner | 32 bytes |
| Gridcoin HTLC claim public key | 33-byte compressed secp256k1 key |
| Gridcoin HTLC refund public key | 33-byte compressed secp256k1 key |
| Gridcoin redeem-script commitment | 32 bytes, `SHA256(raw redeem script)` |
| Funding HTLC output index | `u32`, zero-based |
| Unsigned Gridcoin funding transaction commitment | 32 bytes, `SHA256(raw unsigned transaction)` |

Use the exact Gridcoin wire serialization produced by the pinned Gridcoin
build for the unsigned proposal, with every input script empty and no
signature or witness data. Hash the bytes decoded from transaction hex.
This commits to the transaction version, input outpoints and order, sequences,
all output scripts and amounts in order, and locktime. Validators compare the
payload with the finalized Solana escrow and check the proposed transaction,
including the net HTLC amount, reserve change, and network fee, before
attesting or signing any reserve input. Reconstruct the redeem script using T2.
Reserve input signatures use native Gridcoin transaction signing. They are
separate from validator attestations.

## Unsigned withdrawal proposals

Run the offline builder and validator checks from the repository root.

```bash
node --test tests/withdrawal-propose.cjs tests/withdrawal-inspect.cjs
```

For a finalized Devnet withdrawal, the coordinator supplies explicit
Gridcoin Testnet reserve outpoints in transaction order and an exact fee
in base units. Set the fee ceiling independently on each validator. Example
with a 0.001 GRC fee and one reserve input:

```bash
export ANCHOR_PROVIDER_URL=https://api.devnet.solana.com
export WGRC_MAX_FUNDING_FEE_BASE_UNITS=100000
node scripts/withdrawal-propose.cjs "$SWAP" proposal.json 100000 "$TXID:$VOUT"
node scripts/withdrawal-inspect.cjs proposal.json
```

Append additional `TXID:VOUT` arguments as needed. Inputs must cover the
entire escrow amount plus the fee. Positive change returns to the pinned
multisig reserve. Exact coverage produces one HTLC output. The builder
checks the decoded transaction and saves only `swap` and `unsignedHex`
in a new file. Reuse that file across validators and retries because a
new Gridcoin transaction timestamp changes the approval digest.

The builder creates no signatures, locks no inputs and submits no
transactions. A proposal still needs unique on-chain authorization and
settlement support before the reserve can safely fund it.

## Withdrawal inspection

Each validator uses its own bridge RPC configuration and a locally chosen
maximum network fee in Gridcoin base units. For example, 100000 caps the
fee at 0.001 GRC. The proposal JSON contains exactly two fields, `swap`
(the Solana withdrawal PDA in base58) and `unsignedHex` (lowercase Gridcoin
transaction hex). Use an IDL built from the matching bridge revision.

```bash
ANCHOR_PROVIDER_URL=https://api.devnet.solana.com \
WGRC_MAX_FUNDING_FEE_BASE_UNITS=100000 \
node scripts/withdrawal-inspect.cjs proposal.json
```

The inspector requires a finalized Devnet withdrawal and Gridcoin Testnet.
It assumes zero operator fees and rebuilds the unsigned transaction with
the local node's default input sequences and output order. For reserve inputs
older than 1,440 blocks it [resumes a local chain scan](../runbooks/gridcoin-htlc-pilot.md#historical-reserve-verification).
Recent inputs are scanned directly. Both paths check the current mempool.
Compare the returned digest across validators. Inspection writes only local
checkpoints. Reserve signing requires a separate quorum and binding step.

## Withdrawal funding authorization

The program initializes one permanent PDA at
`["withdrawal_funding", swap_pubkey]` after verifying two distinct
approvals over the action-2 payload. The record holds the swap, digest,
unsigned transaction commitment, script hash and HTLC output index.
An unfunded refund must supply that same PDA and requires it to be empty.
Once bound, timeout alone is insufficient. Use settlement or the
[funded recovery path](#withdrawal-recovery-authorization).
Before locking, run the [client preflight](../runbooks/gridcoin-htlc-pilot.md#withdrawal-client-preflight).
It discards its unsigned template. Build the actual proposal from the finalized lock.

The Devnet client `scripts/withdrawal-bind.cjs` accepts
`attest PROPOSAL OUTPUT`, `bind PROPOSAL APPROVAL1 APPROVAL2`, and
`check PROPOSAL`. Each mode repeats inspection with the local fee ceiling.
Attestation uses `WGRC_ATTESTER_KEYPAIR` and submission uses `ANCHOR_WALLET`.
During the eligible funding window, retry with the same proposal after
an uncertain response. A matching finalized record satisfies the retry.
A conflicting digest fails inspection. Reserve signers must require the
matching finalized authorization before signing.

## Reserve signing and funding

The coordinator passes the same proposal to two independent reserve wallets
after the authorization finalizes. Each signer repeats proposal inspection,
checks the exact unsigned bytes against the finalized digest, and uses its
own Gridcoin RPC. The reserve redeem script must be registered in each wallet.

```bash
# First signer
node scripts/withdrawal-fund.cjs sign proposal.json partial.json
# Second signer, after copying proposal.json and partial.json
node scripts/withdrawal-fund.cjs sign proposal.json complete.json partial.json
# Coordinator, after checking the completed artifact and funding window
node scripts/withdrawal-fund.cjs broadcast proposal.json complete.json
```

Use the Devnet provider and the local fee ceiling from withdrawal inspection.
The coordinator must retain the completed artifact for recovery. On retry,
broadcast checks the saved txid with the node first. If the node knows the
transaction, it reports that status. Otherwise it repeats inspection and native
signature verification before submitting the saved bytes during the funding
window. Transfer the completed artifact as carefully as a signed transaction.

The funding tests use simulated Gridcoin RPC responses. The Solana settlement
and recovery instructions [passed on Surfpool](../VALIDATION.md#74--withdrawals)
at `48bed99`. [Withdrawal 002](../runbooks/gridcoin-htlc-pilot.md#withdrawal-002-live-settlement)
verified the two-wallet signing RPC, native verification, broadcast and
settlement on the test networks. [Withdrawal 004](../runbooks/gridcoin-htlc-pilot.md#withdrawal-004-funded-refund)
verified action 3, kind 1 on Testnet and Devnet. Two validators approved
the confirmed refund to the reserve. Kind 2 (conflicting spend) remains
covered by Surfpool only. All three
relayers need matching local IDLs. Compare `sha256sum target/idl/wgrc_bridge.json`
if decoding fails with `Account not found: withdrawalEscrow`.

## Withdrawal recovery authorization

Action 3 uses the first 180 bytes of the v1 prefix through validator version,
then the swap PDA (32 bytes), immutable funding digest (32), evidence kind
(1), funding txid (32) and confirmed spend txid (32), totaling 309 bytes.
Txids use RPC display order. Kind 1 identifies a confirmed refund of the
bound HTLC to the reserve. Kind 2 identifies a confirmed conflicting spend
of a bound input and uses zeroes for the funding txid. Two distinct
validators sign SHA-256 of these bytes after independently verifying six
active-chain confirmations. The refund instruction requires T1 and pays
the original owner under the zero-fee pilot policy.

The Devnet/Testnet client accepts the original unsigned proposal file.
Use the same RPC and validator configuration as funding. Set a local
`WGRC_MAX_REFUND_FEE_BASE_UNITS` for refunds. Each validator runs inspect
and attest independently. The owner uses their own Anchor wallet to recover.

```bash
node scripts/withdrawal-recover.cjs inspect "$proposal" "$funding_txid" "$spend_txid"
node scripts/withdrawal-recover.cjs attest "$proposal" "$funding_txid" "$spend_txid" "recovery-$(hostname -s).json"
node scripts/withdrawal-recover.cjs recover "$proposal" "$funding_txid" "$spend_txid" "$owner_tokens" "$vote1" "$vote2"
```

For kind 2 substitute literal `conflict` for the funding txid. The client
only accepts reserve-only outputs for a conflict. For kind 1 the single
input must spend the authorized HTLC via its refund branch and pay the
reserve. These commands never create a Gridcoin spend. Solana verifies
the quorum, while validators check the Gridcoin evidence. Test against
the pinned wallet before live use.

## Quorum verification

The read-only `verify_swap_approvals` instruction checks a v1 payload
against the pilot genesis hashes, program ID, bridge and mint PDAs, and
the current validator-set account. Submit two native Ed25519 instructions
immediately before the verifier. Each uses the single-signature inline
layout produced by `Ed25519Program.createInstructionWithPublicKey` with
the attester public key, its detached signature and the 32-byte payload
digest. A coordinator with three approvals can select any two distinct
configured signers. The coordinator can pay the transaction fee.

The read-only check creates no authorization record. For deposits, place
the two Ed25519 instructions immediately before `mint_htlc_deposit`.
That instruction reconstructs the signed payload from the deployment,
validator set and fixed-width deposit terms, then verifies quorum in the
mint transaction. The pilot pins the Testnet claim key and requires
zero fees until fee configuration is implemented. Validators check the
depositor signature and Gridcoin funding off chain.

The swap, vault, outpoint and canonical legacy receipt initialize atomically.
The receipt reserves the same deposit ID used by the original deposit client.
During the first hour any configured validator can cancel and burn the
deposit. From challenge end until T2, any caller can submit a matching
32-byte preimage for release to the recorded recipient. The transaction
and `DepositReleased` event publish the secret. At T2 anyone can expire
and burn the deposit. Each outcome processes the entire vault balance,
including unsolicited transfers, and returns vault rent to the caller.
The permanent swap and outpoint records prevent reuse.

Run `WGRC_SURFPOOL_TIME_TRAVEL=1 npm test` on an isolated local Surfpool
ledger to advance through both deadlines. Without this flag the suite
exercises cancellation and early rejection only for these handlers.

The operator reported a passing Surfpool suite for the quorum-gated mint
on `solchaintest1`. The suite exercised minting into escrow, rejection of
insufficient approvals and changed terms, the supply cap, and replay
protection across the HTLC and legacy deposit paths.

The operator also reported a passing Surfpool lifecycle run on
`solchaintest1` with time travel enabled. The suite confirmed release
with a matching 32-byte preimage, rejection of incorrect and wrong-length
preimages and an incorrect destination, validator-only cancellation
during the challenge window, and permissionless expiry after T2. It
checked token balances, vault closure and permanent replay records.
The local deployment signature was
`3VucochsjuqqfRhEm6TeTaUjpn75dVH6JW2ZReQ58UJxS9G6XdqUJNMHDkMrq16cuceKpJmxeisqCXSTWkZm3jDT`.

The existing single-operator instructions retain their current authority.

The operator reported a passing Surfpool integration run on
`solchaintest1` after deploying the SBPF v0 build. The suite accepted
all three validator pairs and rejected missing approvals, duplicate or
unconfigured signers, mismatched terms, external message references,
and invalid deployment or validator-set bindings.

Count distinct keys in the named validator-set version over the same digest.
For a deposit, the Solana program must construct or validate the full payload
from the instruction accounts and arguments and verify the attester signatures
before minting. Before reserve signing, withdrawal validators must verify that
the same funding digest has quorum and is recorded as the sole authorized
proposal for that escrow. Retries use the recorded proposal. The escrow and
outpoint records enforce one-time use independently of signature verification.

Use fixtures that change one field at a time, including either network, action,
validator version, recipient, deposit output index, and withdrawal change
output. Check that each mutation changes the digest and invalidates the original
approval. Include a depositor signature for a different recipient, a repeated
attester, and an otherwise valid approval from a previous validator set.
