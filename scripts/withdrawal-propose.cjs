const assert = require("node:assert/strict");
const fs = require("node:fs");
const { baseUnits } = require("./gridcoin-deposit.cjs");
const { save } = require("./htlc-deposit.cjs");
const { inspectProposal, reserve } = require("./withdrawal-inspect.cjs");

function formatGrc(units) {
  return (units / 100000000n) + "." + String(units % 100000000n).padStart(8, "0");
}

function parseInputs(outpoints) {
  assert.ok(outpoints.length, "Specify at least one reserve outpoint");
  assert.equal(new Set(outpoints).size, outpoints.length, "Duplicate reserve input");
  return outpoints.map(outpoint => {
    assert.match(outpoint, /^[a-f0-9]{64}:(0|[1-9]\d{0,9})$/, "Expected txid:vout");
    const [txid, index] = outpoint.split(":");
    const vout = Number(index);
    assert.ok(vout < 0xffffffff, "Invalid output index");
    return { txid, vout };
  });
}

async function buildUnsigned({ rpc, amount, contract, reserveScript, maxFee }, inputs, fee) {
  assert.ok(fee > 0n && fee <= maxFee, "Funding fee outside local limit");
  assert.ok(amount > 0n && contract.address !== reserve && contract.outputScript !== reserveScript);
  let total = 0n;
  for (const { txid, vout } of inputs) {
    const previous = await rpc("getrawtransaction", txid, true);
    const output = previous.vout[vout];
    assert.ok(previous.txid === txid && output?.n === vout &&
      output.scriptPubKey.hex === reserveScript, "Expected a multisig reserve output");
    total += baseUnits(output.value);
  }
  const change = total - amount - fee;
  assert.ok(change >= 0n, "Reserve inputs must cover the full HTLC amount plus fee");
  const outputs = { [contract.address]: formatGrc(amount) };
  if (change > 0n) outputs[reserve] = formatGrc(change);
  const hex = await rpc("createrawtransaction", inputs, outputs);
  return { hex, change };
}

async function main() {
  const [swap, file, feeText, ...outpoints] = process.argv.slice(2);
  assert.ok(swap && file && feeText && outpoints.length,
    "Usage: node scripts/withdrawal-propose.cjs SWAP PROPOSAL.json FEE_BASE_UNITS TXID:VOUT [...]");
  assert.ok(!fs.existsSync(file), "Proposal already exists. Inspect and reuse the saved file.");
  assert.match(feeText, /^[1-9]\d{0,19}$/, "Specify a positive fee in base units");
  const inputs = parseInputs(outpoints);
  let change;
  const result = await inspectProposal(swap, async context => {
    const transaction = await buildUnsigned(context, inputs, BigInt(feeText));
    change = transaction.change;
    return transaction.hex;
  });
  assert.deepEqual(result.inputs, inputs, "Gridcoin changed the selected inputs");
  assert.equal(result.report.feeBaseUnits, feeText, "Gridcoin changed the requested fee");
  save(file, result.proposal);
  console.log(JSON.stringify({ ...result.report, inputs, changeBaseUnits: String(change), file }));
}

module.exports = { buildUnsigned, parseInputs };
if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
