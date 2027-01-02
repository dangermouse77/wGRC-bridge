const test = require("node:test");
const assert = require("node:assert/strict");
const { verifyPartial } = require("../scripts/withdrawal-contribute.cjs");
const { reserveFixture } = require("./reserve-fixture.cjs");
const { sign } = require("../scripts/withdrawal-fund.cjs");

test("each partial authenticates every input and the exact Gridcoin transaction", () => {
  const raw = Buffer.from("02000000c9c8346b02" + "11".repeat(32) + "0000000000ffffffff" +
    "22".repeat(32) + "0100000000ffffffff01010000000000000001510000000000", "hex");
  const { redeem, partial } = reserveFixture(raw);
  const signed = partial(0);
  verifyPartial(raw, signed, redeem, 0);
  assert.throws(() => verifyPartial(raw, signed, redeem, 1));
  const altered = Buffer.from(signed);
  altered[altered.length - 12] ^= 1;
  assert.throws(() => verifyPartial(raw, altered, redeem, 0), /Changed/);
  const second = 46 + signed[45] + 4;
  const mixed = Buffer.concat([signed.subarray(0, second), partial(1).subarray(46 + partial(1)[45] + 4)]);
  assert.throws(() => verifyPartial(raw, mixed, redeem, 0), /Invalid reserve/);
  const missing = Buffer.concat([signed.subarray(0, second), raw.subarray(50)]);
  assert.throws(() => verifyPartial(raw, missing, redeem, 0), /Missing/);
  const wrongType = Buffer.from(signed);
  wrongType[47 + signed[47]] = 2;
  assert.throws(() => verifyPartial(raw, wrongType, redeem, 0), /SIGHASH_ALL/);
  assert.throws(() => verifyPartial(raw, Buffer.alloc(4097), redeem, 0));
});

test("unbound funding never reaches the signing wallet", async () => {
  await assert.rejects(sign({ bound: false, rpc: () => assert.fail() }), /Finalized funding/);
});
