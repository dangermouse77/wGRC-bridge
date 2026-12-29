const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { inspectReserve } = require("../scripts/withdrawal-inspect.cjs");
const { inspectFunding } = require("../scripts/deposit-approval.cjs");
const txid = "579ddc20687a02fac116484fd904a171e4f9577fcea30a14a1ce3e0eadea225e";
const script = "a9149e464a783b57588b0c1d2d987e4200ea9b2d782c87";
const input = { txid, vout: 0 };
const hash = i => i.toString(16).padStart(64, "0");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wgrc-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const chain = { end: 6900, fork: Infinity, pool: [], fail: -1, spend: -1 };
  const id = n => hash(n + (n >= chain.fork ? 100000 : 0));
  const origin = { txid, confirmations: 6801, blockhash: id(100), vin: [{ coinbase: "00" }],
    vout: [{ n: 0, value: "0.99900000", scriptPubKey: { hex: script } }] };
  const rpc = async (method, arg) => {
    switch (method) {
      case "getblockcount": return chain.end;
      case "getbestblockhash": return id(chain.end);
      case "getblockhash": return id(arg);
      case "getrawtransaction": return arg === txid ? origin : { txid: arg, vin: [input] };
      case "getrawmempool": return chain.pool.slice();
      case "getblock": {
        const n = parseInt(arg, 16) % 100000;
        if (n === chain.fail) throw new Error("interrupted");
        return { hash: arg, height: n, previousblockhash: n === chain.bad ? hash(0) : id(n - 1),
          tx: [n === 100 ? origin : { txid: hash(n + 200000),
            vin: n === chain.spend ? [input] : [{ coinbase: "00" }] }] };
      }
      default: assert.fail(method);
    }
  };
  return { chain, rpc, origin, check: options => inspectReserve(rpc, input, script, { dir, ...options }) };
}

test("6801 confirmations: cold scan, warm check, fresh mempool, new spend", async t => {
  const { chain, check } = fixture(t);
  const first = await check();
  assert.equal(first.amountBaseUnits, "99900000");
  assert.equal(first.scannedBlocks, 6801);
  assert.equal((await check()).scannedBlocks, 0);
  chain.pool = [hash(99000)];
  await assert.rejects(check(), /pending spend/);
  chain.pool = [];
  chain.end++;
  assert.equal((await check()).scannedBlocks, 1);
  chain.spend = ++chain.end;
  await assert.rejects(check(), /already spent/);
});

test("interruption resumes at verified checkpoint; reorg invalidates it", async t => {
  const { chain, check } = fixture(t);
  chain.fail = 250;
  await assert.rejects(check(), /interrupted/);
  chain.fail = -1;
  assert.equal((await check()).reusedBlocks, 128);
  chain.fork = 150;
  chain.spend = 155;
  await assert.rejects(check(), /already spent/);
});

test("reject disconnected history, wrong script, orphaned funding and tip movement", async t => {
  const { origin, chain, check } = fixture(t);
  chain.bad = 140;
  await assert.rejects(check(), /disconnected/);
  chain.bad = -1;
  origin.vout[0].scriptPubKey.hex = "foreign";
  await assert.rejects(check(), /output mismatch/);
  origin.vout[0].scriptPubKey.hex = script;
  chain.fork = 99;
  await assert.rejects(check(), /outside the active/);
  chain.fork = Infinity;
  await assert.rejects(check({ progress: n => { if (n === chain.end) chain.end++; } }), /tip changed/);
  assert.equal((await check({ rebuild: true })).scannedBlocks, 6802);
});

test("old HTLC deposits remain subject to the existing scan limit", async t => {
  const { rpc } = fixture(t);
  await assert.rejects(inspectFunding(rpc, { ...input, amountBaseUnits: "99900000" }, script), /inspection range/);
});
