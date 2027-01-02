# wGRC Bridge

**An open-source, bidirectional bridge between Gridcoin and Solana.**

See [VALIDATION.md](VALIDATION.md) for test instructions, validation results, and outstanding validation milestones.

See [COOKBOOK.md](COOKBOOK.md#reconciliation-acknowledgements) for the reconciliation acknowledgements procedure.

wGRC Bridge aims to bring Gridcoin (GRC) into the Solana ecosystem as **Wrapped Gridcoin (wGRC)**, an SPL token backed 1:1 by native GRC held in a publicly identifiable reserve.

The project is designed to enable Gridcoin holders to access Solana decentralized finance (DeFi), including decentralized exchanges such as Raydium, while preserving a redemption mechanism back to native Gridcoin.

> **Project status: Early development / Proof of Concept**
>
> The bridge is not production-ready. Smart contracts, relayer operations, reserve management, and security mechanisms require implementation, testing, and independent review. Do not use with real funds.

## Overview

Gridcoin is a cryptocurrency that rewards participation in scientific research through the BOINC distributed computing ecosystem.

Solana provides a high-performance blockchain supporting SPL tokens, decentralized exchanges, and programmable financial applications.

wGRC Bridge connects these ecosystems through a bidirectional wrapping mechanism.

**Gridcoin → Solana**

1. A user sends native GRC to the bridge's public Gridcoin reserve address.
2. The transaction includes an `OP_RETURN` payload identifying the recipient's Solana address.
3. The relayer detects the deposit and verifies the transaction and its confirmations.
4. An authorized operator invokes the Solana bridge program.
5. The program mints the corresponding amount of wGRC to the recipient.

**Solana → Gridcoin**

1. A user requests redemption of wGRC.
2. The Solana program locks the requested wGRC in a dedicated escrow vault and records a pending withdrawal with the Gridcoin destination.
3. The relayer verifies the finalized request and coordinates the reserve payout.
4. Once the payout reaches the required Gridcoin confirmations, the operator submits its transaction ID to Solana. The bridge burns the locked wGRC and marks the request settled in the same transaction.
5. If the operator establishes that the payout did not occur and can no longer confirm, it can cancel the request and return the locked wGRC to a token account owned by the requester.

The configured mint operator also signs settlement and cancellation. Each
request can reach one terminal state. Pending requests can be resolved while
the bridge is paused. Requests created under the original burn-first program
remain legacy records and require separate payout reconciliation.

The intended conversion ratio is:

**1 wGRC = 1 GRC**

This is a redemption target backed by bridge reserves, not a guarantee of market price or immediate liquidity.

## Architecture

The project consists of four main components.

### 1. Solana Smart Contract

Implemented in Rust using the Anchor framework.

Responsible for:

- Creating and managing the wGRC SPL token mint.
- Authorizing mint operations.
- Preventing duplicate minting of the same deposit identifier.
- Locking wGRC on request, burning it after payout confirmation, and returning it on safe cancellation.
- Recording withdrawal requests on-chain.
- Managing bridge administrators and operators.
- Supporting emergency pause functionality.

The smart contract does not communicate directly with Gridcoin or PostgreSQL.

### 2. Bridge Relayer

A Rust service responsible for monitoring both blockchains and coordinating cross-chain operations.

Planned responsibilities:

- Monitor Gridcoin blocks and transactions.
- Detect deposits to the bridge reserve address.
- Decode and validate wGRC `OP_RETURN` payloads.
- Wait for configurable Gridcoin confirmations.
- Submit authorized mint transactions to Solana.
- Monitor finalized Solana withdrawal requests.
- Coordinate Gridcoin redemption payments and submit settlement or cancellation instructions.
- Handle restarts, retries, and blockchain reorganizations.
- Reconcile reserve balances, circulating supply, and outstanding redemption obligations.

The relayer is designed to operate without a public HTTP API or web interface.

### 3. PostgreSQL Backend

PostgreSQL provides persistent operational state for the relayer.

Planned data includes:

- Gridcoin deposits and confirmation status.
- Solana mint transactions.
- Withdrawal requests.
- Gridcoin payout transactions.
- Blockchain synchronization checkpoints.
- Audit events.
- Reserve reconciliation results.

Database migrations will be version-controlled.

The blockchain records remain the authoritative source for on-chain activity. PostgreSQL is used for coordination, recovery, and operational auditing.

### 4. Command-Line Interface

A unified `wgrc` client supports deposit and withdrawal submission and read-only
status and supply reports. From the repository root on Testnet/Devnet:

```bash
# Deposit 1000 GRC and receive wGRC on Solana
bash bin/wgrc deposit 1000 \
  --solana-address <SOLANA_ADDRESS>

# Lock 500 wGRC and request native GRC
bash bin/wgrc withdraw 500 --gridcoin-address <GRIDCOIN_TESTNET_ADDRESS>

# Inspect on-chain bridge settings, supply cap, and available mint capacity
bash bin/wgrc status

# Inspect minted, burned, escrowed, and outstanding token supply
bash bin/wgrc supply
```

`deposit` uses the active funded sending wallet's Gridcoin RPC, validates the
Solana supply cap, creates and signs the transaction, saves it under
`deposits/<txid>.json`, and broadcasts it. It does not wait for confirmations
or mint immediately. The bridge daemon discovers confirmed deposits and mints
wGRC. It also discovers withdrawals, pays GRC, and settles escrow after the
required confirmations when payout initiation is enabled. User commands require
Node and npm dependencies; they do not require PostgreSQL credentials or the
compiled Rust relayer. Processing commands remain in the operator section of
`wgrc --help` for manual testing and recovery, not normal user submission.

If broadcasting fails or times out, retain the saved file and retry the same
transaction with `bash bin/wgrc broadcast-deposit deposits/<txid>.json`.
Do not rerun `deposit` to recover an uncertain broadcast, since that creates a
new payment. The existing helper scripts remain available.

`withdraw` uses the token owner's `ANCHOR_WALLET` to lock wGRC in escrow.
It validates the Testnet destination through Gridcoin RPC and rejects the
configured reserve address as the destination. It submits no GRC payout.
Requests are saved under `withdrawals/<withdrawal-address>.json` before
submission. If the response is uncertain, reuse the printed nonce with the
same amount, destination, and wallet:
`bash bin/wgrc withdraw 500 --gridcoin-address <ADDRESS> --nonce <SAVED_NONCE>`.
An existing finalized matching request is returned without locking tokens
again. Omitting `--nonce` creates a new request.

`status` and `supply` need only Solana RPC access and the generated IDL; neither
prompts for a password nor signs a transaction. `status` reports finalized
bridge settings and capacity, not daemon health or proof of GRC backing.
Operators use `reconcile-reserve` and service logs for those checks.

For GRC awaiting minting, run `bash bin/wgrc supply --pending-deposits` with
Gridcoin RPC connected to the **reserve wallet**. This optional read-only
inspection prompts for the RPC password if needed and adds, for example,
`Locked in pending deposits: 77 GRC`. It totals unspent valid bridge deposit
outputs with no matching finalized Solana receipt, including unconfirmed
outputs visible to that wallet. Ordinary reserve funding, minted deposits,
and change are excluded. The line shows confirmation progress for the
unminted deposit with the most active-chain confirmations. The Devnet
default is six. Set `WGRC_MIN_CONFIRMATIONS` to the same value as your
relayer if it uses a different threshold. "Locked" here means held at the reserve awaiting
minting, not a Gridcoin script-level lock. Spent deposit outputs and deposits
not visible to the wallet are outside this figure, so it is not a complete
audit of unpaid obligations. The cross-chain reads are observational, not an
atomic snapshot. Retry if chain state changes during inspection.
Plain `supply` stays password-free and labels pending deposits as not checked.

Operators can also run `bash bin/wgrc supply --pending-payouts`, or combine
both flags, to display `GRC payouts awaiting confirmation: 1 GRC`.
This requires the updated compiled relayer, configured PostgreSQL access, and
Gridcoin Testnet RPC. It reads unfinished payout records, matches finalized
Solana withdrawals, validates payout outputs, and totals observed payments
below the configured confirmation threshold. Fees are excluded. Confirmed
payments awaiting Solana settlement are not counted in this line, even while
their wGRC remains escrowed. Saved transactions not found on Gridcoin are
reported separately as unknown, not assumed broadcast. No payouts or
settlements are submitted by this report. The figure is an observational
snapshot of recorded payouts, not a complete reserve audit.

The client interacts with Gridcoin RPC and the Solana bridge program.

## Gridcoin Deposit Protocol

The bridge is designed to use a **single public Gridcoin reserve address** for deposits.

Recipient identification is embedded in the deposit transaction using `OP_RETURN`, avoiding the need to create individual Gridcoin deposit addresses for every user.

### OP_RETURN Payload — Version 1

| Field | Size | Description |
|---|---:|---|
| Magic | 4 bytes | ASCII `WGRC` |
| Version | 1 byte | `0x01` |
| Solana recipient | 32 bytes | Raw Solana public key |

Total payload size: **37 bytes**.

Binary representation:

```text
WGRC | 0x01 | SOLANA_PUBLIC_KEY
```

Hexadecimal prefix:

```text
5747524301
```

The relayer must validate the transaction, its destination, its amount, and the payload before authorizing minting.

The [v1 deposit specification](docs/protocol.md) defines the transaction
format, network-separated deposit ID, confirmation rules, and commands to
create and validate a deposit on Gridcoin Testnet.

## Token Specification

| Property | Value |
|---|---|
| Token name | Wrapped Gridcoin |
| Symbol | wGRC |
| Blockchain | Solana |
| Token standard | SPL Token |
| Decimals | 8 (proposed) |
| Backing asset | Native Gridcoin (GRC) |
| Target backing ratio | 1:1 |
| Initial maximum outstanding supply | 2,000,000 wGRC; configurable by the bridge administrator |
| Mint authority | Bridge program PDA |
| Burn mechanism | Operator settles an escrowed withdrawal after Gridcoin payout confirmation |
| Metadata | Metaplex metadata with a hosted JSON file and violet Gridcoin logo |
| Mainnet mint address | Not deployed |

The final token precision must be compatible with the Gridcoin network's native amount representation. Conversions must be exact and must never introduce unbacked units.

### Configurable supply cap

The bridge enforces an initial maximum outstanding supply of **2,000,000 wGRC**
(200,000,000,000,000 base units), matching the operator's stated initial GRC
backing capacity from Deep Space Computing AG. This limit is an issuance
control, not evidence that reserves have been funded; reserve reconciliation
remains necessary.

Every mint checks `current SPL supply + deposit amount <= maximum` on-chain.
An excess mint fails atomically without issuing tokens or creating a deposit
receipt. Concurrent mints cannot exceed the cap because they write the same
mint account. Escrowed withdrawals still count toward supply; completed burns
free capacity again. Only the current bridge administrator (`bridge.admin`)
can change the cap, including after an admin transfer. The mint operator alone
cannot. The cap cannot be lowered below existing supply.

The deposit scripts check finalized Solana capacity before creating and before
broadcasting a Gridcoin deposit. These checks do not reserve capacity. Another
deposit or an admin cap change can consume it before minting. Solana cannot
reject or reverse a native Gridcoin transaction: a deposit already broadcast
can still confirm, while its excess mint is rejected and stays pending in the
relayer for operator review. There is no automatic GRC refund. Resolve backing
and capacity before retrying; a guaranteed cross-chain rejection would require
a separate reservation/refund protocol.

**Deployment required:** these changes are not active on the deployed program
until it is upgraded. Stop mint workers, run `anchor build` to regenerate the
program and IDL, and upgrade the existing program using the upgrade authority.
Then use the bridge administrator wallet to initialize the separate supply-limit
PDA. The existing bridge account layout is unchanged. Both fresh deployments
and upgrades require this one-time initialization; minting fails closed until
it completes. Update all mint clients to include the `supplyLimit` account.

```bash
# ANCHOR_WALLET must point to the current bridge administrator's keypair.
bash bin/supply_limit.sh initialize       # Initial cap: 2,000,000 wGRC
bash bin/supply_limit.sh show             # Supply and cap in base units
bash bin/supply_limit.sh set 2000000      # Change cap in whole wGRC or up to 8 decimals
```

These scripts currently target Devnet. Use plain numbers without thousands
separators. No PostgreSQL migration is needed.

### Read the Devnet supply

From the repository root, run `npm install`, `anchor build` to generate the
IDL, and then `npm run supply`. The command defaults to Devnet and accepts
an RPC override through `ANCHOR_PROVIDER_URL`. It needs no wallet.

The report sums deposit receipts for total minted and pending requests for
locked wGRC. It subtracts the SPL mint supply from total minted to count
burns, including direct SPL burns. Circulating supply (minted minus burned)
includes escrowed wGRC. The report also shows supply outside pending
escrow. The escrow figure counts the requested amounts.

### Publish the Devnet token icon

Host `metadata/wgrc.json` at a public HTTPS URL. The JSON references the
official violet Gridcoin logo. If a wallet requires a raster image, use a
public PNG URL for its `image` field.

Build and deploy the upgrade with the Devnet program upgrade authority. Then
create the metadata account once using the bridge admin wallet:

```bash
anchor build
anchor deploy --provider.cluster devnet
export ANCHOR_PROVIDER_URL=https://api.devnet.solana.com
export ANCHOR_WALLET="$HOME/.config/solana/devnet.json"
node scripts/create-token-metadata.cjs '<public HTTPS URL of wgrc.json>'
```

The admin wallet becomes the Metaplex update authority. If bridge
administration changes, transfer metadata authority separately.

## Network Environments

The bridge supports two independently configured environments.

| Development | Production |
|---|---|
| Gridcoin Testnet | Gridcoin Mainnet |
| Solana Devnet | Solana Mainnet Beta |
| PostgreSQL development database | PostgreSQL production database |
| Test reserve and keys | Production reserve and keys |
| Test SPL mint | Production SPL mint |

Configuration files:

```text
relayer/
├── bridge.dev.example.json
└── bridge.prod.example.json
```

Sensitive information must never be committed to the repository.

Database credentials, Gridcoin RPC authentication, and private key material must be supplied through secure runtime configuration.

Production minting and withdrawals should remain disabled until the bridge has passed its security and operational readiness checks.

## Repository Structure

Planned layout:

```text
wgrc-bridge/
├── programs/
│   └── wgrc-bridge/
│       └── src/
│           └── lib.rs
clients/
├── deposit/
│   ├── wgrc-deposit.sh
│   └── wgrc-deposit.py
└── withdraw/
    ├── index.html
    ├── withdraw.js
    ├── styles.css
    ├── protocol.mjs
    └── build.cjs
├── cli/
│   └── wgrc/
├── relayer/
│   ├── Cargo.toml
│   └── src/
│       ├── main.rs
│       ├── config.rs
│       ├── gridcoin.rs
│       ├── solana.rs
│       ├── deposits.rs
│       ├── withdrawals.rs
│       ├── database.rs
│       └── reconciliation.rs
├── migrations/
├── config/
│   ├── devnet.toml
│   └── mainnet.toml
├── tests/
├── docs/
│   ├── protocol.md
│   ├── architecture.md
│   ├── security.md
│   └── recovery.md
├── .github/
│   └── workflows/
│       └── ci.yml
├── Anchor.toml
├── Cargo.toml
├── LICENSE
└── README.md
```

## Development

### Requirements

The intended development stack includes:

- Linux
- Rust and Cargo
- Solana CLI
- Anchor framework
- Node.js and a JavaScript package manager for Anchor tests
- Gridcoin Core with JSON-RPC access
- PostgreSQL
- Git

Exact supported versions will be documented as the implementation stabilizes.

### Building the Solana Program

Once the Anchor workspace is initialized:

```bash
anchor build
```

Inspect the configured program IDs:

```bash
anchor keys list
```

The program ID must be consistent across the source code, Anchor configuration, deployment keypair, and relayer configuration.

Development and production must use separate keys, token mints, databases, and reserve addresses.

## Security Model

**wGRC Bridge is initially designed as an operator-managed bridge, not a trustless cross-chain protocol.**

The Solana program cannot independently verify Gridcoin consensus or prove that GRC reserves exist.

Authorized bridge operators and the relayer are responsible for validating deposits and executing redemptions.

The initial design therefore includes important trust assumptions:

- Authorized mint operators must not issue wGRC without valid GRC deposits.
- Gridcoin reserve custodians must safeguard the backing assets.
- Redemption operators must honor valid withdrawal obligations.
- Infrastructure must prevent duplicate payouts.
- Administrative keys must be protected.
- The bridge must remain solvent.

Planned security controls include:

- Deterministic deposit identifiers.
- On-chain replay protection.
- Persistent transaction state.
- Idempotent transaction broadcasting.
- Separate operational and administrative permissions.
- Emergency pause controls.
- Reserve and supply reconciliation.
- Detailed audit logging.
- Independent security review before production deployment.

The Solana program trusts the operator's payout confirmation and cancellation
decisions. Users depend on the operator to resolve pending requests. The relayer
must serialize payout and cancellation decisions per request and persist a
payout transaction before broadcasting it, so a restart can resume tracking
the same transaction. A timeout alone cannot authorize cancellation. Once a
payout has confirmed, the relayer must retry Solana settlement if needed.

### Reserve Accounting

The intended solvency invariant is:

```text
Confirmed GRC reserves
    >=
Total wGRC supply
    - wGRC escrowed for confirmed payouts awaiting Solana settlement
    + Unpaid legacy burn-first redemption obligations
```

Pending escrow is included in SPL supply and counts once. Track and reconcile
confirmed payouts awaiting settlement against their specific escrow records.
Any reserve assets committed to other obligations must be excluded from available backing.
The [Testnet reconciliation report](runbooks/relayer-devnet.md#reconcile-the-reserve)
also counts escrow settlements without a verifiable payout as unresolved obligations.

### Gridcoin Staking

The project aims to investigate whether the native GRC reserve can participate in Gridcoin staking while maintaining full backing and redemption liquidity.

Any staking rewards must be accounted for separately from the GRC required to back outstanding wGRC and unpaid withdrawals.

Staking participation must not compromise reserve safety or redemption availability.

## Decentralization Roadmap

The initial bridge will use a limited number of trusted operators.

Long-term goals include:

- Independent relayer implementations.
- Multiple bridge operators.
- Transparent reserve monitoring.
- Shared operational governance.
- Reduced dependence on a single administrator.
- More robust key management and authorization policies.
- Community participation in bridge governance.

Open-source software alone does not make a bridge decentralized. Custody, mint authorization, and operational control must also evolve.

## DeFi Integration

One of the project's primary goals is to make Gridcoin accessible to Solana DeFi.

Potential applications include:

- wGRC transfers between Solana wallets at lightning speed.
- wGRC/USDT liquidity pools on Raydium.
- wGRC Faucet as Smart Contract
- Decentralized token swaps.
- Integration with compatible Solana wallets.
- Write any smart contract backed by wGRC
- Additional DeFi integrations as the ecosystem develops.

Liquidity pools are independent of the bridge's reserve mechanism.

Providing liquidity introduces financial risks, including impermanent loss, token price volatility, and smart contract risk.

No liquidity pool or exchange listing is guaranteed.

## Roadmap

Validation milestones and their completion status are tracked in [VALIDATION.md](VALIDATION.md#validation-milestones).

### Phase 1 — Solana Smart Contract

- [x] Implement Anchor bridge program.
- [x] Create wGRC SPL mint.
- [x] Implement deposit receipts and replay protection.
- [x] Implement escrowed withdrawals with payout settlement and cancellation.
- [x] Implement administration and emergency controls.
- [x] Deploy on Solana Devnet.

### Phase 2 — Gridcoin Deposit Protocol

- [x] Define the v1 deposit payload specification.
- [x] Implement deposit transaction creation.
- [x] Implement transaction and confirmation validation.

### Phase 3 — Relayer and PostgreSQL

- [x] Implement the Rust relayer command for a single deposit.
- [x] Create the PostgreSQL deposit schema and migration.
- [x] Implement Gridcoin Testnet deposit discovery with PostgreSQL checkpoints.
- [x] Implement finalized Solana Devnet withdrawal discovery with PostgreSQL checkpoints.
- [x] Connect Gridcoin deposit discovery to automatic Devnet mint processing.
- [x] Implement Testnet payout preparation, recovery, and Devnet escrow settlement.
- [x] Implement automatic retries and recovery for unfinished redemption payouts.
- [x] Implement a read-only reserve reconciliation report.

### Phase 4 — CLI and Integration Testing

The initial unified CLI and service runner are implemented. Build with
`cargo build --release -p wgrc-relayer`, then run
`bash bin/wgrc serve 3339204 --once` for one cycle, or omit `--once` for
continuous operation. For subsequent starts, omit the height with
`bash bin/wgrc serve --enable-payouts`; the saved checkpoint is used automatically.
An explicit start height is required only when the reserve has no checkpoint. The service
coordinates discovery, minting, payout and cancellation recovery, and periodic
reconciliation. Gridcoin scans yield after 50 block/rewind steps per cycle
(configurable with `WGRC_GRIDCOIN_BATCH_SIZE`) so catch-up does not occupy
the entire scan phase until the chain tip is reached. Checkpoints are preserved.
New payouts require explicit `--enable-payouts` and should stay
disabled for unattended operation until the live concurrency checks pass.
See [bridge service operations](docs/bridge-service.md) for the systemd
template, configuration, shutdown behavior, and live validation procedure.

Stop existing relayer workers, apply
`relayer/migrations/005_redemption_cancellations.sql`, and restart with the
updated code. Cancel an unpaid withdrawal with
`bash bin/cancel_redemption.sh WITHDRAWAL_ADDRESS`. Cancellation and payout
preparation share the same PostgreSQL advisory lock. Cancellation refuses
any saved payout, including an unconfirmed one, and commits a permanent intent
before submitting to Solana. The intent blocks payouts even after a timeout.
Retry the same cancellation command to finish or recover it, then run the
Solana watcher to refresh withdrawal status. Do not delete cancellation intents
or bypass this command with direct operator cancellation transactions.
This coordination requires all workers to use the updated relayer and the same
database; it does not change the smart contract or restrict direct operator calls.

Live Gridcoin Testnet and Solana Devnet runs verified both cancellation-winning
and payout-winning outcomes with overlapping commands. In the payout-winning
run, cancellation was refused, the saved payout settled at six confirmations,
and reconciliation found no open issues or shortfalls. Cancellation during
settlement remains open. See the [live cancellation results](VALIDATION.md#cancellation-coordination-and-six-confirmation-redemption).

Node workers have a 120-second deadline, configurable with
`WGRC_WORKER_TIMEOUT_SECONDS` (1–3600). The supervisor terminates timed-out
workers and their process tree, including on Linux `solchain`. Database lock
waits are limited to 15 seconds and statements to 30 seconds. A timeout does
not prove a blockchain submission failed. Resume the same operation; payout
recovery reuses saved bytes, and mint/cancellation retries check finalized
state. Continuous redemption recovery retries automatically. The service retries
failed watcher commands on its next cycle; standalone watchers can still exit
on errors.

Payout preparation checks the source transaction of each candidate reserve
output. Outputs from transactions containing `OP_RETURN` remain protected
until that exact outpoint has a committed finalized mint record in
`wgrc.deposits`. This covers deposits that the watcher has not discovered yet
and mints awaiting database recovery. Ordinary reserve funding and payout
change remain eligible. Unknown or malformed data transactions are also
protected conservatively. If eligible funds cannot cover the payout and fee,
preparation stops before signing; finish mint processing or fund the reserve
separately, then retry. Existing saved payouts retain their original bytes
and inputs during recovery. This protection applies to relayer payout
preparation; external wallet spending and staking require separate controls.

Deposit input protection itself requires no migration; cancellation
coordination requires migration 005 above.

- [x] Implement initial unified `wgrc` operator CLI.
- [x] Implement user-facing `deposit`, `withdraw`, `status`, and `supply` commands.
- [x] Implement a service runner and systemd template with opt-in queued payouts.
- [x] Coordinate relayer cancellation with payouts using durable cancellation intent.
- [x] Bound worker execution and database lock waits.
- [X] Run the whole bridge as a supervised service on `solchain`, coordinating discovery, minting, queued payouts, recovery, and periodic reconciliation with graceful shutdown and restart.
- [x] Protect unminted deposit outputs from relayer payout input selection, including deposits not yet discovered by the watcher.
- [ ] Publish operational documentation.

### Phase 5 — External Wallet Integration

Users sign and submit bridge transactions through their own wallets outside the
relayer. The relayer monitors both chains and handles minting, reserve payouts,
and withdrawal settlement. User wallet keys stay with the wallets.

- [x] Create `wgrc-deposit.sh` (Bash) and `wgrc-deposit.py` (Python). Both
  scripts build a GRC deposit to the bridge reserve with the recipient’s Solana
  address in the deposit payload, then use the user’s `gridcoinresearchd`
  wallet to sign and broadcast the transaction. The relayer validates the
  confirmed deposit and mints wGRC to the specified recipient.
- [x] Implement a withdrawal page that connects to Phantom. The
  user enters the wGRC amount and destination Gridcoin address, then approves
  the Solana transaction in Phantom to lock wGRC in escrow. The relayer
  processes the GRC payout and settles the withdrawal after payout confirmation,
  burning the escrowed wGRC as part of settlement.
- [X] Publish the built withdrawal page on GitHub Pages.

The user-facing clients live under `clients/`:

```text
clients/
├── deposit/
│   ├── wgrc-deposit.sh
│   └── wgrc-deposit.py
└── withdraw/
    ├── index.html
    ├── withdraw.js
    ├── styles.css
    ├── protocol.mjs
    └── build.cjs
```

The Bash script can run on its own with Bash 4.4 or newer,
`gridcoinresearchd`, `jq`, `curl`, `openssl`, `xxd`, and `base64`.
Run it where `gridcoinresearchd -testnet` can reach your funded wallet
using your Gridcoin configuration. Set `GRC_CLI` or `GRC_CONF` to select a
different executable or configuration file. The script uses
`createrawtransaction`, then funds, signs, and broadcasts through that
wallet. It checks the supply cap using public Solana Devnet RPC.

```bash
export WGRC_TESTNET_RESERVE_ADDRESS='<public Testnet bridge reserve address>'
recipient='<your Solana Devnet public key>'
bash clients/deposit/wgrc-deposit.sh 1 --solana-address "$recipient"
```

The Python entry point uses the Node.js deposit code from this checkout.
Install the repository dependencies and use Python 3 and Node.js 22 or newer.
Provide the public bridge IDL at `target/idl/wgrc_bridge.json` for the
read-only Devnet supply-cap check. Generate it with `anchor build` or copy
it from a matching bridge build. Set the public reserve address as above
and use the RPC credentials for your funded Gridcoin Testnet wallet.
The default RPC URL is `http://127.0.0.1:25715`.

```bash
export GRC_RPC_USER='<your wallet RPC username>'
read -rsp 'Gridcoin RPC password: ' GRC_RPC_PASSWORD
export GRC_RPC_PASSWORD
echo
python3 clients/deposit/wgrc-deposit.py 1 --solana-address "$recipient"
```

The client saves the signed transaction under `deposits/` in your working
directory before broadcasting. If broadcast is uncertain, run the same
client with `retry deposits/<txid>.json`. It looks for the original txid and
rebroadcasts the saved bytes if needed. The [Phase 5 validation plan](VALIDATION.md#phase-5--external-wallet-integration)
covers the live client runs.

Build the Phantom withdrawal page with the repository's npm dependencies installed:

```bash
npm run build:withdraw
python3 -m http.server 8080 --bind 127.0.0.1 --directory target/withdraw-page
```

Open `http://localhost:8080` in a browser with Phantom. Select Solana Devnet in
Phantom and use a wallet funded with Devnet SOL and wGRC. Enter the amount and a
Gridcoin Testnet payout address, then approve the transaction in Phantom.
The page checks the Solana RPC network before signing and saves the withdrawal
account in this browser so a reload can recover or retry the same request.

Publish the contents of `target/withdraw-page/` as the GitHub Pages artifact.
The build copies the pinned Solana browser library into that directory so the
published page serves its JavaScript from the same origin. It uses public
Devnet RPC and public bridge addresses. No Anchor build or operator
configuration is required for the withdrawal page.

### Phase 6 — wGRC Faucet

Build a Solana Devnet faucet so anyone with a Solana wallet can claim wGRC
to try transfers, withdrawals, and other test integrations. Each claim
draws a whole-token reward uniformly from 1 through the configured maximum.
Each wallet address
can make one successful claim per rolling 24-hour period.

- [x] **Implement the faucet program.** Fund a program-controlled token vault
  with existing Devnet wGRC. A claim transfers tokens from the vault to the
  signing wallet's associated token account. The faucet uses existing supply
  and requires no bridge mint authority or Gridcoin reserve access.
- [x] **Enforce the claim interval on-chain.** Store the last successful claim
  in a program-derived account keyed by wallet address. Use Solana's clock
  to check eligibility. Update the record and transfer tokens atomically so
  concurrent submissions can only claim once and failed claims leave the
  wallet eligible. The limit applies per wallet address.
- [x] **Build the GitHub Pages claim page.** The static faucet at `faucet/` ships
  in `target/withdraw-page/` with `npm run build:withdraw`. Users connect Phantom, see
  the reward range and their next eligible claim time, and approve the
  transaction in their wallet. Show the transaction signature after
  confirmation and explain when the vault lacks funds. Claimants need
  Devnet SOL for transaction fees and any new account rent.
- [X] **Publish the page.** Select GitHub Actions under repository Settings → Pages,
  then run **Publish wGRC Pages** from `main`. Open `faucet/` under the deployment URL.
- [X] **Validate on Devnet.** Verify a funded claim, an immediate repeat
  refusal, a claim at the 24-hour boundary, and simultaneous submissions
  from the same wallet. Verify a second wallet can claim independently
  and an insufficient vault balance leaves the claim record unchanged.
  Confirm each successful claim decreases the vault balance and increases
  the recipient balance by the same amount, with total wGRC supply unchanged.

The faucet is a separate Anchor program in `programs/wgrc-faucet/`. Before
deploying, set its program ID to the faucet deployment keypair's public key
in `declare_id!` and update the faucet entries in `Anchor.toml`. The checked-in
ID is a development placeholder. The faucet accepts the existing Devnet wGRC
mint at `4cwiLPuXXsYqsWJCWi31HYSJVWpGMj7YySxAj3HTgF8S`.

The faucet deployment's upgrade authority calls `initialize` with the initial
claim maximum in base units (100,000,000 per wGRC). Initialization creates the
faucet configuration PDA (seed `faucet`) and ensures it has an associated
token account for wGRC. Fund that vault with a normal wGRC transfer. The
initializing authority can call `set_claim_amount` to change the maximum for future claims.
Each claimant signs `claim`, which creates their associated token account
and claim record when needed. The record uses seeds `claim` and the wallet
public key.

After upgrading the existing Devnet faucet with `anchor program deploy
--program-name wgrc_faucet --provider.cluster devnet`, configure the range
to 1–30 wGRC with the faucet authority wallet:

```bash
ANCHOR_PROVIDER_URL=https://api.devnet.solana.com \
ANCHOR_WALLET="$HOME/.config/solana/devnet.json" \
  node scripts/set-faucet-max.cjs 30
```

Keep at least the maximum reward in the vault so every outcome can be paid.
The draw uses recent Solana slot hashes and rejection sampling to avoid
modulo bias. Slot hashes are public, so users can simulate claims or time
submissions. This randomness is intended for the Devnet faucet.
Existing vault and cooldown accounts carry over. Claim clients must supply
the SlotHashes sysvar using the upgraded IDL.

### Phase 7 - Multioperator Bridge

Implement James C. Owens's [multi-operator bridge design](DESIGN-MULTI-OPERATOR.md)
on Gridcoin Testnet and Solana Devnet. Keep the mint-authority on the Solana Smart Contract PDA (Program Derived Address), supply cap,
chain watchers, recovery logic, and [single-operator validation cases](VALIDATION.md).
Build quorum authorization first. The first end-to-end milestone is a confirmed
Gridcoin deposit that two independent validators approve, the user claims on
Solana, and a validator sweeps into the multisig reserve. This implementation
uses a **fixed 2-of-3 quorum** on Solana and a **2-of-3 Gridcoin multisig
reserve**. Exactly three distinct validators are configured at deployment, and
any two can authorize a quorum action. The signing set stays fixed for the
lifetime of the deployment. Production deployment approval belongs to Phase 8.

#### 7.1 — Define the swap and its trust boundaries

- [x] Specify one Solana escrow per secret hash `H = SHA256(s)`, across both
  directions. Record the amount in base units, recipient, direction, deadlines,
  and terminal outcome. Keep replay protection after settlement or account
  cleanup. Also consume each deposit outpoint (Gridcoin txid and output index)
  at most once. See [HTLC swap escrow and replay protection](docs/swap-escrow.md).
- [x] Specify the exact bytes validators approve. Bind the protocol version,
  both networks, bridge instance, validator-set version, and all swap terms,
  including the Gridcoin contract and outpoint for a funded deposit. Bind the
  Solana recipient to the depositor's authenticated intent so an observer
  cannot redirect a public deposit. See [HTLC swap approvals v1](docs/swap-approvals.md).
- [x] The user knows the secret and funds first, with the later wall-clock
  deadline `T1`. The bridge funds second, with the earlier deadline `T2`.
  Set the gap in hours and define minimum time remaining before either funding
  step. Budget for confirmations, the deposit challenge window, delayed
  observations, and transaction inclusion. See the [HTLC timing policy and
  boundary checks](docs/swap-timing.md).
- [X] Pin and exercise a Gridcoin test build supporting two-party `createhtlc`,
  standard `claimhtlc` and `refundhtlc` spends, and the exact 32-byte Gridcoin
  claim rule from #3633. Every validator and the user's wallet must use a build
  that includes #3633 because it changes the HTLC address for the same swap
  terms. Record the tested revision, relay behavior, and confirmation policy
  before an end-to-end run. The source pin and validation steps are in the
  [Gridcoin HTLC pilot runbook](runbooks/gridcoin-htlc-pilot.md).
  - [x] All three operator VMs produced matching unfunded redeem scripts
    for identical inputs and agreed on the result with the keys reversed.
  - [x] A valid 32-byte claim relayed to VM 3 and reached 13 confirmations
    on VM 2. A matching 31-byte preimage on a separate contract was rejected.
  - [x] The refund was rejected before the timeout. Once eligible, it relayed
    to VM 3 and reached 42 confirmations on VM 1.
  - [x] Verify both spends reached at least six confirmations on all three
    operator nodes, with matching block hashes for each spend.
  - [x] Verify the user's wallet matches the three operator VMs for both
    unfunded probes.
  - [x] Verify the three running operator binaries match the pinned build
    artifact and record passing local upstream HTLC tests.
- [ ] In both directions, generate a fresh random 32-byte secret `s` and hash
  exactly those bytes. Require exactly 32 bytes on Solana for deposit release
  and withdrawal settlement. Test that both instructions accept a matching
  32-byte preimage and reject preimages of other lengths. Verify that
  `claimhtlc` also rejects preimages of other lengths.
  - [x] Add and test shared client-side 32-byte secret generation and hashing.
  - [x] Verify Gridcoin accepts a matching 32-byte claim and rejects a matching
    31-byte preimage.
  - [x] Wire the shared helper into both HTLC clients and verify the matching
    hash and exact length in both Solana HTLC instructions. Complete and
    test deposit release in Phase 7.3 and withdrawal settlement in Phase 7.4,
    as each HTLC client and instruction becomes available.

#### 7.2 — Establish independent validators and quorum custody

- [ ] Run three validators with separate Gridcoin nodes, Solana RPCs, and
  durable local state. Each holds one Solana attester key and one Gridcoin
  reserve key. Create a 2-of-3 non-staking Gridcoin multisig reserve. Distribute
  the separate bridge claim and refund keys for in-flight HTLCs.
  - [x] Record three distinct attester and reserve public keys, configure the
    three relayer VMs, and confirm the same 2-of-3 reserve address on all
    Gridcoin nodes. See the [pilot operator inventory](runbooks/gridcoin-htlc-pilot.md#operator-inventory).
  - [x] Verify each relayer can reach its assigned database, Gridcoin node,
    and Solana Devnet RPC. See the [connectivity results](runbooks/gridcoin-htlc-pilot.md#relayer-connectivity).
  - [ ] Configure and verify separate Solana RPCs for the three validators.
  - [x] Check [reserve wallet ownership](runbooks/gridcoin-htlc-pilot.md#reserve-wallet-ownership)
    and the 2-of-3 script on all three Gridcoin nodes.
  - [x] Verify possession of each reserve key with a signing challenge.
  - [ ] Review reserve wallet administrative and backup access.
  - [x] Set up, distribute, and verify the separate
    [HTLC claim and refund keys](runbooks/gridcoin-htlc-pilot.md#htlc-working-keys).
- [x] Initialize the Solana bridge with exactly three distinct validator keys.
  See the [Devnet initialization procedure](runbooks/gridcoin-htlc-pilot.md#initialize-the-solana-validator-set).
- [x] Require at least two distinct configured validators to approve identical
  terms. Bind approvals to the bridge deployment and its validator-set
  version.
- [ ] Rehearse signer replacement as a deployment migration. Pause new
  swaps, reconcile outstanding swaps and reserve balances, and move reserve
  funds to the new 2-of-3 multisig with two signatures under the existing
  spending policy.
- [ ] Exercise the quorum before enabling escrow funding. One signer, a repeated
  signer, mixed proposals, and approvals for another deployment must all fail. Two
  matching approvals must succeed with the third validator offline. Retrying
  through another coordinator must produce the same on-chain outcome.

#### 7.3 — Deliver the first complete deposit (GRC to wGRC)

Deposit 001 completed on Gridcoin Testnet and Solana Devnet. Two configured
validators approved the same 1 GRC deposit. The coordinator minted into
escrow, the finalized release delivered 1 wGRC, and the Gridcoin claim
credited 0.999 GRC to the configured multisig reserve. The reserve output
was verified at 19 confirmations. See the
[live pilot evidence](runbooks/gridcoin-htlc-pilot.md#deposit-001-live-pilot-status).

- [x] Verify the Solana deposit escrow lifecycle on Surfpool, including
  quorum-gated minting, preimage release, validator cancellation and
  permissionless expiry. See the [approval verification results](docs/swap-approvals.md#quorum-verification).
- [x] The client generates a fresh 32-byte secret and funds a Gridcoin HTLC
  with the bridge claim key, the user's refund key, hash `H`, and deadline
  `T1`. Save the redeem script and refund details for the user before broadcast.
- [ ] Each validator reconstructs the contract address and verifies the output
  script, unspent outpoint, amount, depth, and time remaining on its own node.
  Before attesting, check that `decodescript` on the redeem script reports
  `preimage_size: 32` in the `htlc` object.
  With a quorum, `mint_htlc_deposit` mints into the recorded escrow subject to the
  supply cap. During a release delay, any validator can cancel a disputed
  deposit and burn the escrowed tokens.
- [x] After the delay and before `T2`, a matching 32-byte preimage releases
  wGRC to the recorded recipient and publishes the secret on Solana. Any
  validator can use it to claim the GRC directly into the reserve. Track the
  claim through confirmation and verify the actual reserve output.
- [x] Demonstrate both recovery paths. Without quorum the user refunds GRC
  after `T1`. With a funded escrow and no reveal, anyone can trigger the burn
  after `T2` and the user refunds GRC after `T1`.
  - The no-quorum rehearsal produced one approval and found no Devnet escrow.
    Gridcoin rejected the early refund, then mined the refund of 0.999 GRC
    from the original HTLC outpoint. The refund was later observed at
    930 confirmations. See the
    [no-quorum refund evidence](runbooks/gridcoin-htlc-pilot.md#no-quorum-refund-rehearsal).
  - The no-reveal rehearsal passed. After T2, the Devnet escrow expired,
    its vault closed, and the observed supply decreased by 1 wGRC. After T1,
    the Testnet refund paid 0.999 GRC to the depositor's refund destination
    and was verified at seven confirmations. See the
    [no-reveal expiry and refund evidence](runbooks/gridcoin-htlc-pilot.md#no-reveal-expiry-and-refund-rehearsal).
- [ ] Verify refund from the saved redeem script with the original client offline.

#### 7.4 — Deliver withdrawals (wGRC to GRC)

On 30 December 2026, [Withdrawal 002](runbooks/gridcoin-htlc-pilot.md#withdrawal-002-live-settlement)
completed the first pilot round trip. The 2-of-3 reserve spent the output
from Deposit 001 to fund a 0.1 GRC HTLC. The claimant received 0.099 GRC
after the claim fee. Solana Devnet recorded settlement, closed the vault
and burned 0.1 wGRC. The reserve paid a separate 0.001 GRC funding fee.
This verifies both directions on the test networks. Full reserve coverage
and independent operator custody remain open.

Run [historical reserve verification](runbooks/gridcoin-htlc-pilot.md#historical-reserve-verification)
on each relayer before preflighting older multisig inputs. The verifier
checks active blocks and pending spends independently of wallet accounting.

The [pilot withdrawal client](runbooks/gridcoin-htlc-pilot.md#withdrawal-client-preflight)
prepares a private recovery file, simulates a Devnet lock and checks explicit
Testnet reserve inputs. Only `lock`, `refund` and `claim` submit transactions.
Keep the recovery file on the claimant host. Validators need the public swap
address, never the file.

- [x] Verify funded withdrawal recovery on offline Surfpool. At `48bed99`,
  the owner recovered the escrow with quorum evidence of either a reserve
  refund or a conflicting spend. Both cases used simulated Gridcoin evidence.
  The [full regression suite](VALIDATION.md#74--withdrawals) passed.
- [x] [Withdrawal 003](runbooks/gridcoin-htlc-pilot.md#withdrawal-003-unfunded-refund) returned
  0.1 wGRC to the owner after T1 on 31 December 2026. The vault closed,
  mint supply stayed constant and the reserve output remained unspent.
- [x] [Withdrawal 004](runbooks/gridcoin-htlc-pilot.md#withdrawal-004-funded-refund) passed on 1 January 2027.
  The unclaimed HTLC returned 0.099 GRC to the reserve. Two validators
  approved recovery of all 0.1 wGRC without a burn. All three nodes
  verified 0.896 GRC across the change and refund outputs.

- [x] Verify permissionless settlement and a single burn after T1 on
  [offline Surfpool](VALIDATION.md#74--withdrawals).

- [x] Bind one quorum-approved funding digest per withdrawal on Solana.
  The [Surfpool race test](VALIDATION.md#74--withdrawals) passed at
  `0ced1ce`, including rejection of an unfunded refund after authorization.

The Solana escrow and unfunded refund passed on offline Surfpool at
`a9ab2a9`. The suite verified token locking, rejection of early refunds,
refund after T1, vault closure, and hash reuse protection. See the
[withdrawal validation results](VALIDATION.md#74--withdrawals).
Run the local integration suite with `WGRC_SURFPOOL_TIME_TRAVEL=1` on a
fresh offline Surfpool ledger.
After T1 the owner can recover a bound withdrawal with two matching
[recovery approvals](docs/swap-approvals.md#withdrawal-recovery-authorization).
The pilot returns the full vault without burning tokens or charging an
expiry fee. Missing broadcast evidence alone leaves the funds locked.
Once authorized, a pending withdrawal accepts a matching 32-byte preimage
even after T1. The program burns the vault balance, returns vault rent to
the original owner and permanently records settlement. The Devnet relay
`node scripts/withdrawal-settle.cjs SWAP` reads the published Gridcoin
claim preimage as 64 hex characters on stdin. The relay checks the hash.
The operator must verify the Gridcoin claim separately.

- [x] The user escrows wGRC on Solana under a fresh hash, naming their Gridcoin
  claim public key and Solana refund deadline `T1`. See the
  [read-only validator inspection](docs/swap-approvals.md#withdrawal-inspection).
  After Solana finality,
  each validator verifies the escrow and the proposed reserve transaction,
  including inputs, amount, fees, reserve change, and HTLC output. The HTLC
  pays the user's claim key or refunds to the bridge refund key after `T2`.
- [x] Bind the proposal before collecting reserve signatures and persist
  the completed transaction before broadcast.
- [ ] Test competing coordinators with independent databases, failover,
  recovery by txid and rebroadcast of the same saved bytes.
- [x] Submit the matching 32-byte preimage to `settle_htlc_withdrawal`
  after the confirmed Gridcoin claim and verify the burn.
- [ ] Repeat live with an unrelated relay extracting the published preimage.
- [ ] At or after `T1`, refund wGRC less a small published expiry fee when
  no funding proposal was authorized, or quorum confirms that the authorized
  Gridcoin funding was refunded to the reserve or can no longer confirm.
  Specify fee accounting and test the refund-wins outcome with a competing
  claim. See the [withdrawal expiry rules](docs/swap-timing.md#withdrawal-expiry).
- [x] In the post-T2 claim-wins run, the Gridcoin claim paid 0.099 GRC, the
  refund was rejected and Solana burned 0.1 wGRC. See the
  [Withdrawal 005 record](runbooks/gridcoin-htlc-pilot.md#withdrawal-005-late-claim).

#### 7.5 — Decentralized validator coordination

**In progress.** Replace the pilot's manual JSON transfers with public Solana
accounts and native Gridcoin transactions. Each operator uses its own
database, keys, Gridcoin node and Solana RPC. Validators must be able to
complete swaps without knowing one another's IP addresses or sharing a
server, filesystem, database or wallet RPC. Local files may still support
auditing and recovery.

- [x] **7.5.1** Define the [coordination protocol and account layouts](docs/coordination.md).
  Specify identities, size limits, rent, expiry, cleanup and replay protection.
- [x] **7.5.2** Implement [public withdrawal funding proposals](docs/coordination.md#public-withdrawal-proposals).
  Validators can retrieve sealed bytes by swap and inspect them independently.
  [Offline Surfpool validation passed](VALIDATION.md#75--decentralized-validator-coordination)
  at `461ff4c`. The live Devnet rehearsal is pending.
- [x] **7.5.3** Implement [asynchronous withdrawal approvals](docs/coordination.md#asynchronous-withdrawal-approvals).
  Two current votes from distinct configured validators authorize one sealed
  proposal per swap. Binding reserves every input atomically. Offline Surfpool
  validation passed at `f2c21c8`. Devnet validation is pending.
- [x] **7.5.4** Publish and verify [Gridcoin multisig contributions](docs/coordination.md#public-reserve-contributions)
  after finalized funding authorization. Surfpool and live validation are pending.
- [ ] **7.5.5** Let any validator assemble, verify, broadcast and track funding.
  Recover from an interrupted broadcast without creating a second payment.
- [ ] **7.5.6** Publish withdrawal recovery evidence and collect separate
  quorum approvals for a confirmed refund or conflicting reserve spend.
- [ ] **7.5.7** Publish deposit proposals and collect approvals for escrow
  minting. Keep the user's preimage private until intentional release.
- [ ] **7.5.8** Run autonomous validator workers that observe both chains,
  resume pending work and reconcile local state after restarts.
- [ ] **7.5.9** Test one validator offline, coordinator failure, stale chain
  views, competing proposals and recovery from an empty local database.
- [ ] **7.5.10** Repeat live deposits and withdrawals on Testnet and Devnet
  with direct operator communication blocked, first with three validators
  and then with each possible pair. Record the [acceptance results](VALIDATION.md#75--decentralized-validator-coordination).

#### 7.6 — Collect and distribute operator fees

The initial operator fee is **0.5% (50 basis points) per completed swap**
in either direction.

- [ ] Let each registered validator sign a Solana update to its own Gridcoin
  payout destination. Verify control of the destination and validate its
  network and script type before activation. Require the current quorum to
  set the percentage fee in basis points, subject to a program cap.
  Snapshot the fee rate and validator-set version when the swap terms are
  fixed. At the start of each fee period, record the eligible validators and
  their payout destinations. Use the snapshot for the period in which the fee
  is earned.
- [ ] Quote the gross amount, bridge fee, and net amount before the user
  funds either leg. On a deposit, escrow the net wGRC and collect the gross
  GRC into the reserve. Recognize the difference as an operator fee only
  after wGRC release and confirmation of the reserve claim. On a withdrawal,
  escrow and burn the gross wGRC and fund the HTLC with the net GRC. Recognize
  the retained GRC as a fee only after the Gridcoin claim is confirmed and
  the Solana burn is finalized. Account for network transaction costs
  separately. Successful-swap fees and withdrawal expiry fees follow their
  own rules.
- [ ] Split each earned fee equally among all validators eligible for that
  fee period. When all three validators are eligible, each earns one third of
  the fee. Eligibility pays for operator coverage regardless of which validators
  sign an individual swap.
- [ ] Define a grace period and evidence of sustained downtime. A brief
  outage or missed signature has no effect on eligibility. After the grace
  period, the current quorum can suspend eligibility starting with the next
  fee period. Restore eligibility by quorum after the operator demonstrates
  it can observe both chains and respond to signing requests. Honor accrued
  fees under the recorded period snapshot. Fee eligibility affects payouts
  only. Quorum actions continue to require two of the three configured keys.
- [ ] Test a full split with all operators eligible, continued payment to an
  eligible standby operator, and suspension and reinstatement across fee
  period boundaries. Verify previously accrued shares survive each change.
- [ ] Accrue fees in integer base units with a deterministic rounding rule.
  Batch small balances into quorum-signed Gridcoin payouts using only
  realized fee surplus. Reconcile outstanding fee liabilities separately
  from wGRC backing. Verify payout destinations and amounts using the
  recorded fee-period snapshot and make retry and recovery idempotent.

#### 7.7 — Bound exposure and verify pilot readiness

- [ ] Let one validator pause new exposure and require quorum to resume.
  Keep time-critical claims, burns, and refunds available. Test deposit size,
  mint-per-period, and total supply limits. Measure the maximum value exposed
  to a shared working key and test whether its holder can redirect a claim or
  refund. Set an aggregate in-flight limit based on that result.
- [ ] Publish a reconciliation command runnable from public chain data. At
  named chain tips, report mint supply, reserve UTXOs, and each in-flight
  contract by outpoint, direction, and escrow state. Show pending claims,
  burns, refunds, and fees separately so a transfer between a contract and
  the reserve is counted once. Flag unexplained shortfalls and overdue spends.
- [ ] Repeat the [recovery and concurrency cases](VALIDATION.md) with
  independent validators. Add conflicting chain views, a Gridcoin reorg,
  quorum loss, late reveals, and crashes after signing or broadcasting but
  before recording success. Record txids, Solana signatures, terminal escrow
  states, supply, and reserve totals for successful and expired swaps.
- [ ] Rehearse cutover on test networks. Inventory outstanding single-operator
  obligations, drain or explicitly migrate them, and reconcile the opening
  reserve and supply. Verify that legacy direct minting, operator settlement,
  admin replacement, and program upgrades cannot bypass quorum. Exercise
  delayed multisig upgrade control and verify the mint has no freeze authority
  unless a reason is documented.

Phase 7 is complete when an independent observer can reproduce the pilot
balances and the recorded tests demonstrate one mint per deposit, one funding
transaction per withdrawal, and recovery on both chains after interruption.

### Phase 8 — Production Readiness

- [ ] Review custody and key management.
- [ ] Define operator governance.
- [ ] Establish monitoring and recovery procedures.
- [ ] Deploy to production after readiness approval.

### Phase 9 — Ecosystem Integration

- [x] Publish token metadata on Solana Devnet.
- [ ] Publish production token metadata after the mainnet mint is deployed.
- [ ] Improve wallet recognition.
- [ ] Explore Raydium liquidity integration.
- [ ] Expand community participation.
- [ ] Investigate multioperator architecture.

## Contributing

Contributions, code reviews, testing, documentation improvements, and security feedback are welcome.

The project aims to remain transparent, reproducible, and accessible to the Gridcoin and Solana developer communities.

Please open an issue before proposing substantial architectural changes.

Security-sensitive vulnerabilities should be reported privately rather than disclosed through public issues. A dedicated security reporting policy will be added.

## License

**Apache License 2.0 (proposed).**

See `LICENSE` once the license file has been added to the repository.

## Disclaimer

wGRC Bridge is experimental software.

It is provided for research, development, and educational purposes.

The project does not guarantee asset redemption, reserve solvency, smart contract security, or the availability of decentralized exchange liquidity.

**Do not use real funds until the bridge has undergone comprehensive testing, security review, and operational validation.**

---

*Connecting scientific computing and decentralized finance, one blockchain at a time.*
