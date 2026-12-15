# HTLC funding order and deadlines

The user generates and keeps the preimage private, then funds the first leg.
The bridge funds the second leg only after independently verifying the first
leg at the pilot confirmation or finality threshold. The user reveals the
preimage only after verifying the bridge-funded leg and its terms.

| Direction | User funds first, with later deadline T1 | Bridge funds second, with earlier deadline T2 |
| --- | --- | --- |
| Deposit | Gridcoin HTLC | Solana wGRC escrow |
| Withdrawal | Solana wGRC escrow | Gridcoin HTLC |

## Testnet timing policy

Use integer Unix seconds. For the pilot, require `T1 - T2 >= 21,600` seconds
(6 hours). At first funding require at least 8 hours until T2. Before committing
to second-leg funding require at least 4 hours until T2 and 10 hours until T1.
These are initial pilot parameters to verify against observed chain latency.

Check deadlines on Solana using the program clock. For off-chain funding
decisions, check both chain views and a synchronized UTC clock, using the
latest of the observed times when measuring remaining time. Use the pinned
Gridcoin build's consensus locktime rules to determine whether a Gridcoin
refund can be included. Stop approving new funding if either chain view is
stale, a required depth or finality is missing, or the remaining time falls
below the minimum. Recheck immediately before authorizing or broadcasting
second-leg funding. Once a fully signed Gridcoin transaction may exist, use
the recovery rules below even if the broadcast cutoff has passed.

The first-leg window budgets 4 hours for funding, confirmations and
coordination before the second-leg cutoff. The second-leg window budgets
4 hours for inclusion and confirmation, including a 1-hour Solana deposit
challenge window measured from escrow creation, and time for the user to
verify and claim. The 6-hour gap budgets time to observe and relay a preimage,
retry after a service or RPC interruption, and confirm the resulting
transaction before the later deadline. Test the budget with the pilot
confirmation policy and injected delays before relying on it.

## Deposit expiry

On Solana, allow release at or after the end of the challenge window and
strictly before T2. At and after T2, allow a pending escrow to expire and burn.
Publish the preimage in the release transaction and track the resulting
Gridcoin claim through confirmation. The user's Gridcoin refund becomes
eligible under the Gridcoin locktime rules for T1. If release succeeds but the
reserve claim misses the window and the user refunds first, record and alert
on the backing shortfall. The timeout gap reduces this exposure.

## Withdrawal expiry

Treat T2 as the Gridcoin refund locktime. A pending refund can race a claim
until a spend confirms. Continue accepting a valid withdrawal preimage while
the Solana escrow is pending, including after T1. Settlement and refund
must consume the same pending state atomically.

At or after T1, allow the Solana refund only when one of these conditions holds:

- No Gridcoin funding proposal was authorized. Refunding seals the escrow
  against any future authorization. Reserve signers require the finalized
  on-chain funding authorization before signing.
- A proposal was authorized and quorum attests to a confirmed Gridcoin
  refund to the reserve, or a confirmed conflicting spend that makes the
  sole authorized funding transaction impossible. Bind the attestation to
  the escrow, proposal digest, and relevant Gridcoin transaction. Specify
  this attestation's encoding before implementing withdrawal refunds.

If a funding transaction may exist and neither condition holds, keep the
Solana funds escrowed while operators resolve the Gridcoin outcome. Absence
from the mempool or a missing broadcast response alone cannot prove that
the funding transaction will never confirm. If a Gridcoin claim wins,
relay the preimage and settle the Solana escrow.

## Boundary checks

| Case | Expected result |
| --- | --- |
| T1 minus T2 is 21,599 or 21,600 seconds | Reject or accept the gap, respectively |
| First funding has 28,799 or 28,800 seconds until T2 | Reject or pass the timing check, respectively |
| Second funding has 14,399 or 14,400 seconds until T2 | Reject or pass the timing check, respectively, subject to all other checks |
| First leg lacks required depth or finality, or a chain view is stale | Reject second-leg funding |
| Deposit release at challenge end, at T2 minus 1 second, or at T2 | Allow the first two if otherwise valid; allow expiry only at T2 |
| Withdrawal at T1 minus 1 second or at T1 | Refund is ineligible before T1; at T1 it still requires a safe Gridcoin outcome or no authorized proposal |
| Gridcoin claim wins the race after T2 and the preimage is relayed after T1 | Settle the pending Solana withdrawal; never refund it |
| Authorized funding has an unknown broadcast outcome | Keep the escrow pending until claim, confirmed refund, or confirmed invalidation |
