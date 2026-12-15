# Gridcoin HTLC pilot build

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
passed at this revision. Pilot binary builds and live Testnet relay verification
are pending.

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
3. Fund a small Testnet HTLC and wait for six confirmations. Run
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
