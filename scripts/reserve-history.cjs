const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { baseUnits, TESTNET_GENESIS } = require("./gridcoin-deposit.cjs");

const hash = /^[a-f0-9]{64}$/;
const directory = path.join(os.homedir(), ".local", "state", "wgrc", "reserve-testnet-v1");

// A checkpoint records a contiguous prefix checked for this exact outpoint.
// Only chain history is reusable. Mempool state is never cached.
async function scanHistory(rpc, p, script, origin, height, tip, checkInputs,
  { dir = directory, rebuild = false, progress } = {}) {
  assert.ok(Number.isSafeInteger(origin.height) && origin.height >= 0 && hash.test(origin.hash));
  assert.ok(hash.test(tip) && await rpc("getblockhash", height) === tip, "Gridcoin tip changed. Retry");
  const output = origin.tx?.find(t => t.txid === p.txid)?.vout?.[p.vout];
  assert.ok(output?.n === p.vout && output.scriptPubKey.hex === script &&
    baseUnits(output.value) === BigInt(p.amountBaseUnits), "Reserve output missing from funding block");
  const key = createHash("sha256").update(JSON.stringify([TESTNET_GENESIS, p.txid, p.vout,
    String(p.amountBaseUnits), script, origin.height, origin.hash])).digest("hex");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  assert.ok(stat.isDirectory() && (!process.getuid || (stat.uid === process.getuid() &&
    (stat.mode & 0o077) === 0)), "Use a private validator-owned reserve checkpoint directory");
  const file = path.join(dir, key + ".json");
  let cursor = origin.height - 1;
  let previous;
  if (!rebuild) {
    let saved;
    try { saved = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (error) { if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error; }
    if (saved?.key === key && Number.isSafeInteger(saved.height) && saved.height >= origin.height &&
        saved.height <= height && hash.test(saved.hash) && await rpc("getblockhash", saved.height) === saved.hash) {
      cursor = saved.height;
      previous = saved.hash;
    }
  }
  const resumedAt = cursor;
  for (let n = cursor + 1; n <= height; n++) {
    const id = await rpc("getblockhash", n);
    assert.match(id, hash);
    const block = n === origin.height ? origin : await rpc("getblock", id, true);
    assert.ok(block.hash === id && block.height === n && (!previous || block.previousblockhash === previous)
      && Array.isArray(block.tx) && block.tx.length, "Incomplete or disconnected Gridcoin block at " + n);
    for (const tx of block.tx) {
      assert.match(tx.txid, hash);
      checkInputs(tx);
    }
    previous = id;
    if ((n - resumedAt) % 128 === 0 || n === height) {
      assert.equal(await rpc("getblockhash", n), id, "Gridcoin reorg. Retry inspection");
      const tmp = file + "." + randomUUID();
      fs.writeFileSync(tmp, JSON.stringify({ key, height: n, hash: id }), { flag: "wx", mode: 0o600 });
      fs.renameSync(tmp, file);
      progress?.(n, height);
    }
  }
  assert.equal(previous, tip, "Gridcoin tip changed. Retry");
  return { checkedThrough: height, scannedBlocks: height - resumedAt, reusedBlocks: resumedAt - origin.height + 1 };
}

module.exports = { scanHistory };

async function main() {
  const [outpoint, option, extra] = process.argv.slice(2);
  assert.ok(outpoint && (!option || option === "--rebuild") && !extra,
    "Use node scripts/reserve-history.cjs TXID:VOUT [--rebuild]");
  const { parseInputs } = require("./withdrawal-propose.cjs");
  const { reserve, inspectReserve } = require("./withdrawal-inspect.cjs");
  const { connectTestnet } = require("./gridcoin-deposit.cjs");
  const [input] = parseInputs([outpoint]);
  Object.assign(process.env, require("./bridge-rpc-config.cjs").bridgeRpc());
  const { rpc, script, endpoint } = await connectTestnet(reserve);
  assert.equal(script, "a9149e464a783b57588b0c1d2d987e4200ea9b2d782c87", "Unexpected pilot reserve script");
  let result;
  for (let attempt = 0; ; attempt++) {
    try {
      result = await inspectReserve(rpc, input, script, {
        rebuild: attempt === 0 && option === "--rebuild",
        progress: (n, end) => console.error("Checked height " + n + " / " + end),
      });
      break;
    } catch (error) {
      if (attempt >= 2 || !/^Gridcoin (tip|mempool) changed/.test(error.message)) throw error;
      console.error("Refreshing Gridcoin snapshot");
    }
  }
  const block = await rpc("getblock", result.tip, true);
  const time = typeof block.time === "string" ? Date.parse(block.time) / 1000 : block.time;
  assert.ok(block.hash === result.tip && Number.isSafeInteger(time) &&
    Math.abs(Date.now() / 1000 - time) <= 1800, "Stale Gridcoin tip");
  assert.equal(await rpc("getbestblockhash"), result.tip, "Gridcoin tip changed. Retry inspection.");
  console.log(JSON.stringify({ node: endpoint.hostname, reserve, outpoint, ...result, status: "unspent" }));
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
