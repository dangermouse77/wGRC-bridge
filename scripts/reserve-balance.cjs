const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");

function matchesReserveScript(script, reserveScript) {
  if (typeof script !== "string") return false;
  if (script === reserveScript) return true;

  const keyHash = /^76a914([a-f0-9]{40})88ac$/.exec(reserveScript)?.[1];
  if (!keyHash) return false;
  // Gridcoin can return bare public-key outputs under the key's P2PKH address.
  const publicKey = /^(?:21(0[23][a-f0-9]{64})|41(04[a-f0-9]{128}))ac$/.exec(script);
  if (!publicKey) return false;
  const sha256 = createHash("sha256").update(Buffer.from(publicKey[1] ?? publicKey[2], "hex")).digest();
  return createHash("ripemd160").update(sha256).digest("hex") === keyHash;
}

async function reserveBalance(rpc, reserve, baseUnits) {
  assert.equal(reserve.address.ismine, true, "Reserve balance requires the reserve wallet RPC.");
  const tip = await rpc("getbestblockhash");
  const outputs = await rpc("listunspent", 1, 9999999, [reserve.address.address]);
  assert.ok(Array.isArray(outputs), "Expected reserve unspent outputs.");
  let total = 0n;
  const seen = new Set();
  for (const output of outputs) {
    if (!matchesReserveScript(output.scriptPubKey, reserve.script)) continue;
    assert.ok(Number.isSafeInteger(output.confirmations) && output.confirmations >= 1,
      "Expected confirmed reserve outputs.");
    const key = `${output.txid}:${output.vout}`;
    assert.ok(!seen.has(key), "Duplicate reserve output.");
    seen.add(key);
    total += baseUnits(output.amount);
  }
  assert.equal(await rpc("getbestblockhash"), tip, "Gridcoin tip changed during reserve balance inspection. Retry.");
  return total;
}

function coverageLabel(reserve, supply, decimals) {
  return reserve * 10n ** BigInt(decimals) >= supply * 100000000n ? "Covered" : "!! Uncovered !!";
}
module.exports = { reserveBalance, coverageLabel, matchesReserveScript };
