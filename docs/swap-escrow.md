# HTLC swap escrow and replay protection

This specification uses the existing singleton bridge configuration per Solana
program deployment. All seeds below use the deployed bridge program ID.

| Account | PDA seeds | Retention |
| --- | --- | --- |
| Swap escrow record | `["swap", H]` | Permanent |
| Swap token vault | `["swap_vault", swap_escrow_pubkey]` | Close after terminal settlement empties it |
| Consumed Gridcoin deposit outpoint | `["swap_deposit_outpoint", txid, vout_le]` | Permanent |

`H` is the raw 32-byte SHA-256 digest of the preimage. Both directions share
the same swap address space. For the outpoint, decode the 64-character
Gridcoin RPC txid into 32 bytes in display order and encode the zero-based
output index as an unsigned 32-bit little-endian integer.

## Preimage validation

The client generates a fresh 32-byte preimage for each swap with
[`createHtlcSecret`](../clients/htlc-preimage.mjs). Hash the raw bytes,
including leading zeroes. For a Gridcoin RPC that takes hex, encode the
preimage as 64 hex characters and decode hex back to bytes before hashing
or submitting the preimage to Solana.

Both Solana HTLC instructions must reject preimages of any length other
than 32 and compare SHA-256 of the submitted bytes with the escrow hash
before moving tokens or changing the outcome. For each instruction, test
acceptance of a matching 32-byte preimage and rejection of an incorrect
32-byte preimage. Also test rejection of 31-byte and 33-byte preimages
against escrows whose stored hashes match those bytes. Verify failed
instructions leave balances and escrow state intact.

## Swap record

| Field | Representation and meaning |
| --- | --- |
| Secret hash | 32 bytes, also used in the PDA seeds |
| Direction | Deposit or withdrawal |
| Amounts | Gross and net unsigned 64-bit amounts in base units. The deposit vault holds net wGRC and the withdrawal vault holds gross wGRC. |
| Recipient | Solana wallet public key for a deposit or Gridcoin HTLC claim public key for a withdrawal |
| Withdrawal refund owner | Solana wallet public key that originally locked the wGRC, for withdrawals only |
| Deadlines | Signed 64-bit Unix timestamps in seconds. The user-funded leg uses `T1` and the bridge-funded leg uses `T2`. Require `T2 < T1`. |
| Deposit outpoint | Gridcoin txid and output index, for deposits only |
| Outcome | Pending, deposit released, deposit expired and burned, deposit canceled and burned, withdrawal settled and burned, or withdrawal refunded |

The consumed-outpoint record stores the swap escrow address. A terminal outcome
describes the Solana escrow. Track subsequent Gridcoin spends separately.

## Account lifecycle

- A quorum-authorized deposit initializes the swap record, vault, and outpoint
  record and mints into the vault in one atomic Solana transaction. A withdrawal
  initializes the swap record and vault and locks the user's tokens atomically.
  Require fresh initialization of the swap and deposit outpoint records. A
  failed transaction leaves both identifiers available for retry.
- Release, burn, and refund instructions verify the expected direction, the
  pending outcome, and the instruction's authorization and timing conditions.
  The token movement and terminal outcome commit together. A terminal record
  stays immutable after its vault closes.
- Never close, reset, or reinitialize the swap or outpoint records, including
  after a refund or cancellation. Program upgrades must preserve their
  uniqueness. During cutover, reconcile legacy deposit receipts and reject
  previously credited outpoints in the new flow. If a legacy receipt cannot be
  mapped to an outpoint, use a funding cutover boundary that excludes it.

## Acceptance checks

- Concurrent requests using the same hash across either direction can create
  at most one escrow.
- Two deposit requests using the same outpoint and different hashes can credit
  it at most once. Different outputs of the same transaction remain distinct.
- Failed creation can be retried. Successful creation or settlement can be
  reconciled by reading the existing record after a lost RPC response.
- Every terminal outcome blocks reuse of the hash and any associated deposit
  outpoint after vault cleanup. Repeated settlement cannot move tokens again.
