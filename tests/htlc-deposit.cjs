const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { prepare, funding, checkTime, contract } = require("../scripts/htlc-deposit.cjs");

test("prepare records the signed output without broadcasting and checks refund data", async () => {
  const refund = "0296dc1ee7cf9aeeb7b27625b6e2cb3c7a52a96d87e0cfc72e60bc91c34adde682";
  const address = "2Mux4etCQyk2X6BUXRVkDRHg6yeBzijmxFP";
  let output;
  async function rpc(method, ...args) {
    switch (method) {
      case "getnewaddress": return "user";
      case "validateaddress": return { isvalid: true, ismine: true, iscompressed: true, pubkey: refund };
      case "createhtlc": {
        const [claim, key, hash, timeout] = args;
        const le = Buffer.alloc(4);
        le.writeUInt32LE(timeout);
        return { address, script: `6382012088a820${hash}8821${claim}ac6704${le.toString("hex")}b17521${key}ac68` };
      }
      case "decodescript": {
        const digest = createHash("sha256").update(args[0], "hex").digest();
        output = "a914" + createHash("ripemd160").update(digest).digest("hex") + "87";
        return { htlc: { preimage_size: 32 }, p2sh: address };
      }
      case "createrawtransaction": return "raw";
      case "fundrawtransaction": return { hex: "funded" };
      case "signrawtransaction": return { complete: true, hex: "abcd" };
      case "decoderawtransaction": return { txid: "ab".repeat(32), vout: [
        { n: 0, scriptPubKey: { addresses: ["change"] } },
        { n: 1, value: "1.00000001", scriptPubKey: { hex: output } },
      ] };
      default: throw new Error(method);
    }
  }
  const record = await prepare(rpc, "1.00000001", "recipient");
  assert.equal(record.vout, 1);
  assert.equal(record.amountBaseUnits, "100000001");
  assert.equal(record.secret.length, 64);
  checkTime(record);
  assert.throws(() => checkTime({ ...record, t2: 1 }));
  await assert.rejects(contract(rpc, { ...record, secret: "00" }), /preimage/);
  await assert.rejects(funding(rpc, { ...record, amountBaseUnits: "1" }), /output/);
});
