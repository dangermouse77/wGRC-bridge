# A design for wGRC in which every deposit and withdrawal is an HTLC swap

You want to build a bridge, so here is the shape I would build. The aim is that the operator's word is needed in as few places as possible, and that what any single failure can cost is bounded and visible to everyone.

What cannot be removed. Gridcoin cannot read Solana, and a Solana program cannot verify the Gridcoin chain. Two things therefore stay trusted in any wrapped design: the keys that hold the GRC reserve, and the keys that can cause a mint. This design puts each behind m-of-n and makes every use of them checkable by anyone.

## Roles

- **Validators:** n independent operators. Each runs its own Gridcoin node and its own Solana RPC, and holds one attester key (Solana) and one reserve key (Gridcoin). m of n must agree before anything is minted or paid out.
- **Reserve:** an m-of-n multisig address on Gridcoin. Multisig outputs do not stake, so the reserve changes only by deposits and withdrawals.
- **Program:** the mint authority stays the program's PDA, as you have it. Minting requires m attester signatures checked by the program, in place of the single mint_operator.
- **Working keys:** one bridge claim key and one bridge refund key, held by every validator. They can move only the coins of swaps in flight, never the reserve.

## Deposit (GRC to wGRC)

1. The client generates 32 random bytes for s and computes H = SHA256(s) over exactly those bytes. The user funds a Gridcoin HTLC: receiver the bridge claim key, sender the user's own key, hash H, timeout T1.
2. Each validator rebuilds the contract address from those four fields, as the createhtlc help describes, and checks the funded output, its amount and its depth. Before attesting, the validator can also run `decodescript` on the redeem script and check for `preimage_size: 32` in the `htlc` object. With m attestations the program mints the amount into an escrow under H with expiry T2, earlier than T1. It never mints to a user account directly.
3. The user submits s to the program before T2. The program checks the hash, releases the wGRC to the recipient recorded in the escrow, and records s.
4. The bridge claims the GRC with s and pays it straight to the reserve address.

If step 2 never happens, the user refunds after T1. If the user never reveals s, the escrow burns after T2 and the user refunds after T1.

## Withdrawal (wGRC to GRC)

1. The client generates 32 random bytes for s and computes H = SHA256(s) over exactly those bytes. The user moves wGRC into an escrow under H with refund time T1, naming the Gridcoin public key that will claim.
2. The validators check that escrow on Solana and co-sign a reserve transaction that funds a Gridcoin HTLC: receiver the user's key, sender the bridge refund key, hash H, timeout T2, earlier than T1.
3. The user claims the GRC, which publishes s on Gridcoin.
4. Anyone submits s to the program, which burns the escrowed wGRC. No operator key is needed for this step.

If step 2 never happens, the user takes the wGRC back after T1. If the user never claims, the bridge refunds the GRC to the reserve after T2.

This maps onto what you have. mint_deposit becomes a mint into escrow plus a release on the secret, and settle_withdrawal takes the secret in place of the operator's signature and a txid.

## Rules that carry the weight

- The side that knows the secret funds first and has the longer timeout. Here that is always the user, so the bridge never commits anything before the user has.
- Keep hours, not minutes, between the two timeouts of a swap, and use clock-time timeouts on both chains. The gap is the time the second party has to act on the revealed secret.
- One escrow per hash. Key the escrow account by H, so a hash cannot be used twice.
- **Secret length.** The Solana program must require a secret of exactly 32 bytes both when it releases a deposit and when it settles a withdrawal. This matches the Gridcoin HTLC so both contracts in a swap accept the same secrets.
- A withdrawal that expires keeps a small fee. Otherwise anyone can tie up reserve coins at no cost by opening withdrawals and not claiming them.
- Record the Gridcoin contract (txid and output) in the deposit escrow. Every wGRC released then has a public secret and a named Gridcoin contract that anyone can look up.
- A Gridcoin refund needs the contract's redeem script. Your client should save it for the user at step 1 of a deposit.

## What each failure can cost

| Failure | Worst case | What bounds it |
| --- | --- | --- |
| Validators offline | Swaps time out and refund | No loss. A deposit's GRC waits until T1 |
| The bridge does not claim between the reveal and T1 | That deposit's wGRC is unbacked | The gap between the timeouts. Any validator can claim |
| A claim or refund key is copied | The GRC of swaps in flight | The in-flight amount. These keys never hold the reserve |
| m attester keys are copied | Unbacked wGRC is minted | A mint limit per period, the supply cap, a pause by any one validator, and a public mismatch with Gridcoin |
| m reserve keys are copied | The reserve | The threshold. A smaller working reserve, with the rest under a higher threshold |
| The upgrade authority is copied | Everything on the Solana side | A multisig with a delay, or no upgrade authority once the program is stable |
| A Gridcoin reorganisation deeper than the chosen depth, after release | That deposit's wGRC is unbacked | The depth, and a size limit per deposit |

## Further hardening, in order of value

1. A release delay on deposits, during which any single validator can cancel an escrow whose Gridcoin contract it cannot find. Minting unbacked wGRC then needs m keys and the silence of every other validator.
2. Any one validator can pause. m are needed to resume.
3. A published check that anyone can run: the wGRC supply against the reserve balance plus the Gridcoin contracts in flight.
4. No freeze authority on the mint, unless you have a stated reason for one.

## State of the Gridcoin side

`createhtlc` now writes a claim branch that starts with `OP_SIZE <32> OP_EQUALVERIFY` (#3633). This enforces the same 32-byte preimage length used by the Decred, Liquality and COMIT swap contracts. For this form, `claimhtlc` rejects secrets of any other length and reports a size error. The `htlc` object returned by `decodescript` contains `preimage_size: 32` for the new script and omits `preimage_size` for scripts from earlier builds.

For the same receiver, sender, hash and timeout, `createhtlc` produces a different address after #3633. Every validator and the user's wallet need a build that includes this change so they derive the same address and can claim and refund the contract.

The 32-byte preimage change (#3633), the two-party `createhtlc` (#3611) and the change that makes claims and refunds standard transactions (#3610) are in the development branch and awaiting release, so this is testnet work for now.

*Jim Owens*
