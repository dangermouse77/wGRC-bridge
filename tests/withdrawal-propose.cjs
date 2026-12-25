const assert = require("node:assert/strict");
const test = require("node:test");
const { createHash } = require("node:crypto");
const { buildUnsigned, parseInputs } = require("../scripts/withdrawal-propose.cjs");
const { reserve, validateProposal } = require("../scripts/withdrawal-inspect.cjs");

const txid = "ab".repeat(32);
const inputs = parseInputs([txid + ":0", txid + ":1"]);
const reserveScript = "a914" + "cd".repeat(20) + "87";
const address = "2Mux4etCQyk2X6BUXRVkDRHg6yeBzijmxFP";
const output = (n, value, hex) => ({ n, value, scriptPubKey: { hex } });

test("explicit reserve inputs and exact change, including zero change", async () => {
  assert.throws(() => parseInputs([]), /at least one/);
  assert.throws(() => parseInputs([txid + ":0", txid + ":0"]), /Duplicate/);
  assert.throws(() => parseInputs([txid + ":01"]), /txid:vout/);
  const previous = { txid, vout: [output(0, "1.00100001", reserveScript)] };
  const context = { amount: 100000001n, contract: { address }, reserveScript, maxFee: 100000n,
    rpc: async (method, arg, outputs) => {
      if (method === "getrawtransaction") return previous;
      assert.equal(method, "createrawtransaction");
      assert.deepEqual(outputs, { [address]: "1.00000001" });
      return "abcd";
    } };
  const build = fee => buildUnsigned(context, inputs.slice(0, 1), fee);
  assert.equal((await build(100000n)).change, 0n);
  await assert.rejects(build(100001n), /limit/);
  await assert.rejects(build(0n), /limit/);
  previous.vout[0].value = "1";
  await assert.rejects(build(100000n), /cover/);
  previous.vout[0].scriptPubKey.hex = "foreign";
  await assert.rejects(build(100000n), /multisig reserve/);
});

test("two-input proposal round trips through validator inspection without wallet signing", async () => {
  const now = Math.floor(Date.now() / 1000);
  const state = { slot: 1, amountBaseUnits: "100000001", secretHash: "de".repeat(32),
    claimKey: "0296dc1ee7cf9aeeb7b27625b6e2cb3c7a52a96d87e0cfc72e60bc91c34adde682",
    t1: now + 64800, t2: now + 43200, owner: Buffer.alloc(32, 1),
    deployment: { genesis: Buffer.alloc(32, 2), program: Buffer.alloc(32, 3),
      bridge: Buffer.alloc(32, 4), mint: Buffer.alloc(32, 5), version: 1n } };
  const blockhash = "ef".repeat(32);
  const previous = { txid, blockhash, confirmations: 6,
    vout: [output(0, "0.6", reserveScript), output(1, "0.5", reserveScript)] };
  let htlcScript;
  let height = 5;
  const rpc = async (method, ...args) => {
    switch (method) {
      case "getbestblockhash": return blockhash;
      case "getblockhash": height = args[0]; return blockhash;
      case "getblockcount": return 10;
      case "getblock": return { hash: blockhash, height, time: now, tx: [{ txid, vin: [{ coinbase: "00" }] }] };
      case "getrawmempool": return [];
      case "getrawtransaction": height = 5; return previous;
      case "validateaddress": return { isvalid: true, address: reserve };
      case "createhtlc": {
        const [claim, refund, hash, timeout] = args;
        assert.equal(timeout, state.t2);
        assert.equal(claim, state.claimKey);
        const le = Buffer.alloc(4);
        le.writeUInt32LE(timeout);
        return { address, script: "6382012088a820" + hash + "8821" + claim + "ac6704" +
          le.toString("hex") + "b17521" + refund + "ac68" };
      }
      case "decodescript": {
        const digest = createHash("sha256").update(args[0], "hex").digest();
        htlcScript = "a914" + createHash("ripemd160").update(digest).digest("hex") + "87";
        return { htlc: { preimage_size: 32 }, p2sh: address };
      }
      case "createrawtransaction":
        if (!args[0].length) return "template";
        assert.deepEqual(args[0], inputs);
        assert.deepEqual(args[1], { [address]: "1.00000001", [reserve]: "0.09899999" });
        return "0200000001000000aa";
      case "decoderawtransaction":
        if (args[0] === "template") return { vout: [output(0, "1", reserveScript)] };
        return { vin: inputs, locktime: 0, time: 1,
          vout: [output(0, "1.00000001", htlcScript), output(1, "0.09899999", reserveScript)] };
      default: assert.fail("Unexpected RPC " + method);
    }
  };
  const context = { rpc, swap: { toBuffer: () => Buffer.alloc(32), toString: () => "swap" },
    maxFee: 100000n, read: async () => state, blockTime: async () => now };
  const build = () => validateProposal(context, async options =>
    (await buildUnsigned(options, inputs, 100000n)).hex);
  const result = await build();
  const { dryFunding } = require("../scripts/htlc-withdrawal.cjs");
  const view = { tip: blockhash, contract: { address, outputScript: htlcScript }, script: reserveScript };
  const preflight = () => dryFunding(rpc, state, view, 100000n, inputs, 100000n);
  assert.equal((await preflight()).changeBaseUnits, "9899999");
  assert.equal(result.report.feeBaseUnits, "100000");
  assert.deepEqual(result.proposal, { swap: "swap", unsignedHex: "0200000001000000aa" });
  const checked = await validateProposal(context, () => result.proposal.unsignedHex);
  assert.equal(result.report.digest, checked.report.digest);
  state.boundDigest = result.report.digest;
  assert.equal((await validateProposal(context, () => result.proposal.unsignedHex)).bound, true);
  state.boundDigest = "00".repeat(32);
  await assert.rejects(build(), /Conflicting funding authorization/);
  delete state.boundDigest;
  previous.confirmations = 5;
  await assert.rejects(preflight(), /six active-chain/);
  await assert.rejects(build(), /six active-chain/);
});
