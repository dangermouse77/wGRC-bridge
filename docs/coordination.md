# Validator coordination v1

Phase 7.5.1 defines the Testnet and Devnet layouts. Phase 7.5.2 adds public
withdrawal proposal uploads. Phase 7.5.3 adds votes and exclusive reserve
inputs. Phase 7.5.4 adds public Gridcoin signing contributions.

## Public withdrawal proposals

Run the [Surfpool rehearsal](../runbooks/gridcoin-htlc-pilot.md#public-proposal-rehearsal)
before upgrading Devnet. The following CLI commands target Devnet after
deployment. Each operator uses its assigned Gridcoin Testnet RPC and sets
`WGRC_MAX_FUNDING_FEE_BASE_UNITS`. The publishing validator sets
`WGRC_ATTESTER_KEYPAIR` and uses `ANCHOR_WALLET` for transaction fees and rent.

After the finalized lock, the proposer creates the normal local proposal
using [withdrawal-propose](swap-approvals.md#unsigned-withdrawal-proposals).

```bash
node scripts/withdrawal-public.cjs publish proposal.json
```

Publication repeats inspection and checks signed size conservatively
(260 extra bytes per reserve input). The program reconstructs action 2 from
the escrow and commitments. The proposer signs begin, writes and seal.
The client skips persisted chunks on retry with the same file and keys.
The seal instruction reads all chunk accounts in index order and verifies
the commitment. Each validator has one slot per swap. The slot stays
occupied after sealing. A different validator can publish another candidate.

On a second validator set SWAP from the finalized withdrawal. List reads
the three deterministic slots, including drafts. Set PROPOSAL_PDA to a
listed address. Fetch requires a sealed proposal and rechecks its complete
payload against the local Gridcoin node and finalized Solana escrow.

```bash
node scripts/withdrawal-public.cjs list "$SWAP"
node scripts/withdrawal-public.cjs fetch "$SWAP" "$PROPOSAL_PDA" received.json
node scripts/withdrawal-inspect.cjs received.json
```

Fetch creates an optional local copy for inspection and reserve signing. Compare the
digest with the published result. Publication alone confers no spending
authority. Only a finalized funding binding permits reserve signing.

Use `node scripts/withdrawal-public.cjs discard "$PROPOSAL_PDA"` to close
an unsealed draft and its chunks before starting over. The proposer can
discard immediately. After the funding cutoff any signer can clean up.
Rent goes to the recorded payer. Sealed records remain allocated in this phase.

## Asynchronous withdrawal approvals

Upgrade the program and regenerate the IDL together before using the new
binding interface. Reconcile any outstanding legacy bindings separately.
The upgrade does not retroactively reserve their inputs.

On two different validators, set the local fee ceiling, fee payer
(`ANCHOR_WALLET`) and that validator's own `WGRC_ATTESTER_KEYPAIR`.
Use the same swap and sealed proposal addresses from public discovery.
Each validator can run the first command at a different time.

```bash
node scripts/withdrawal-bind.cjs vote "$SWAP" "$PROPOSAL_PDA"
node scripts/withdrawal-bind.cjs status "$SWAP" "$PROPOSAL_PDA"
```

Voting downloads the sealed bytes and repeats both chain checks. A native
Ed25519 instruction verifies the funding digest. The attester must also sign
the transaction, so replaying a detached signature cannot change its vote.
A retry for the same proposal adds no weight. To switch candidates before
binding, review the new terms and append `--replace` to the vote command.
The read-only status lists matching and competing validators for a pending
swap. It does not inspect Gridcoin.

Once two validators match, any fee payer with a configured Gridcoin node
and fee ceiling can repeat inspection and submit the binding.

```bash
node scripts/withdrawal-bind.cjs bind "$SWAP" "$PROPOSAL_PDA"
node scripts/withdrawal-bind.cjs status "$SWAP" "$PROPOSAL_PDA"
```

Require the finalized `boundDigest` to equal `digest` before reserve signing.
On an uncertain response, check status and retry the same binding. The
program reads two current vote PDAs, reassembles the sealed bytes, parses
Gridcoin v2 unsigned inputs and creates one lock per outpoint in wire order.
Any conflict rolls back the whole transaction. No approval files are needed.
Binding creates no Gridcoin signatures or broadcasts. Locks remain allocated
in this phase, including after recovery. Never reuse a locked input.

## Public reserve contributions

After upgrading the program and IDL, each pilot validator uses its own
attester, payer, fee ceiling and Gridcoin Testnet wallet. Use the addresses
from public proposal discovery and a fresh private cache path per proposal.
Run these commands from the repository root on each participating relayer.

```bash
node scripts/withdrawal-contribute.cjs publish "$SWAP" "$PROPOSAL_PDA" \
  "$HOME/wgrc-recovery/$PROPOSAL_PDA-$(hostname -s).json"
node scripts/withdrawal-contribute.cjs verify "$SWAP" "$PROPOSAL_PDA"
```

The client downloads the sealed transaction, repeats Gridcoin inspection
and requires a matching finalized binding before calling the signing wallet.
Each wallet independently signs the original unsigned bytes. Keep the local
cache until sealing completes. Repeating publish resumes missing chunks
with the same payer and bytes. Each validator gets one immutable sealed slot.

Solana authenticates the publishing validator and checks the binding, length
and chunk commitment. Readers independently verify the original transaction
bytes and one low-S DER SIGHASH_ALL signature per input against the reserve
key at the validator's pilot inventory index. Verify lists valid and rejected
publishers and requires two valid slots for success. An incomplete slot adds
no weight. Two public signatures can enable a third party to spend the inputs.
Treat the funding as potentially live. Assembly and broadcast follow in 7.5.5.

## Binary format and addresses

Use the [Anchor structs](../programs/wgrc-bridge/src/coordination.rs) in
declaration order and the [client codec](../scripts/coordination.cjs).
Each account starts with the first eight bytes of SHA256 of ASCII
`account:<Rust type name>`, then version 1 (u8) and rent payer (32 bytes).
All arrays are fixed size, integers little endian and booleans one byte
(0 or 1). Public keys use raw bytes. Check program ownership, exact size,
discriminator, version, canonical PDA and the referenced parent before use.

Use the existing [approval bytes](swap-approvals.md) verbatim. D is SHA256
of the entire payload. C is SHA256 of its first 180 bytes including action,
both networks, deployment and validator version. S is the existing swap PDA
derived from the secret hash, or the bound swap for recovery. V is the
configured attester pubkey. Derive PDAs under the bridge program with the
canonical bump. Each comma separates seeds. The first seed is ASCII.

| Type | Bytes including discriminator | Seeds |
| --- | ---: | --- |
| DepositProposal | 517 | deposit_v1, D |
| WithdrawalProposal | 529 | withdrawal_v1, D |
| WithdrawalUpload | 40 | upload_v1, S, V |
| RecoveryProposal | 350 | recovery_v1, D |
| ProposalApproval | 169 | vote_v1, C, S, V |
| RecoveryApproval | 169 | recover_vote_v1, C, S, V |
| ReserveInput | 109 | input_v1, Gridcoin genesis, txid in RPC display order, vout u32 |
| ReserveSignature | 141 | signature_v1, withdrawal proposal PDA, V |
| CoordinationChunk | 586 | chunk_v1, parent PDA, zero-based index u8 |

WithdrawalUpload is a discovery index containing just the discriminator
and proposal public key. Its parent proposal supplies the version and payer.
An input is exclusive across swaps and validator versions. Its funding
field points to the permanent withdrawal funding PDA. A vote occupies one
slot across competing proposals for the same action, swap and version.
The validator signs D with Ed25519. Store its 64-byte signature so a relay
can reconstruct the native verification instructions. Verify the deposit
refund-key proof separately. Use the action-specific lengths 412, 444 and
309 bytes. Check the expected context against finalized state. Reconstruct
the recovery digest from the immutable binding and confirmed evidence.

## Publication and retention rules

1. Charge each creator the cluster rent exemption for the exact allocation.
   Return rent only to the recorded payer. Require a configured proposer for
   withdrawals, a valid depositor proof for deposits and a configured validator
   for recovery or signing. Restrict each proposer to one active upload per
   swap and role. Verify fees from input values and exact outputs.
2. Store unsigned Gridcoin wire bytes under WithdrawalProposal and signed
   transaction bytes under ReserveSignature. Each parent declares 1–4096
   bytes. Allocate up to eight 512-byte chunks. Only the authenticated writer
   can populate a chunk. Set bit i of received for chunk i. Identical retries
   are idempotent. Reject conflicting writes. Assemble in index order, check
   zero final padding, then hash exactly length bytes. Compare with funding
   payload bytes 412–443 or the signature parent's commitment. Seal only a
   complete match. Sealed data is immutable. Verify wallet signatures and
   unsigned-byte equivalence independently before use.
3. Use finalized chain time and the [pilot deadlines](swap-timing.md).
   Stop new funding when fewer than four hours remain to T2 or ten to T1.
   Reclaim incomplete withdrawal drafts at the cutoff. Reject oversized
   transactions before authorization, including their worst-case signed size.
   Only sealed proposals qualify for votes. A validator can replace its own
   pending vote before binding. Require two current distinct matching votes
   in the binding transaction, check the active set, and reserve every input
   atomically. Only the current on-chain votes can authorize new funding.
4. Preserve bound proposals, contributions and input locks across timeouts
   and restarts. A signed payment may still confirm. Retain public evidence
   until the swap is terminal and all affected outpoints are reconciled.
   Close chunks before parents. Retain terminal swap, deposit replay and
   funding records. A competing spend can invalidate funding while leaving
   other inputs unspent. Require confirmed invalidation before releasing
   those locks. Keep unresolved cases open.

The [fixtures](../tests/coordination.cjs) pin deterministic addresses and
exercise malformed inputs. Live tests must additionally measure transaction
fit, rent refunds and cleanup under the [validation plan](../VALIDATION.md#75--decentralized-validator-coordination).
