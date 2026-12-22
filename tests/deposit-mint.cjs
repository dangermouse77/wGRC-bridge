const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const test = require("node:test");
const { ed25519 } = require("@noble/curves/ed25519");
const { Keypair, Ed25519Program } = require("@solana/web3.js");
const { approvalInstructions, submitMint, payload } = require("../scripts/deposit-approval.cjs");

const keys = Array.from({ length: 4 }, () => Keypair.generate());
const validators = keys.slice(0, 3).map(key => String(key.publicKey));
const bytes = payload({
  txid: "ab".repeat(32), vout: 7, secretHash: "cd".repeat(32), scriptHash: "ef".repeat(32),
  amountBaseUnits: "100000001", t1: 37000, t2: 15400,
  claimKey: "03" + "11".repeat(32), refundKey: "02" + "22".repeat(32),
}, { genesis: Buffer.alloc(32), program: Buffer.alloc(32), bridge: Buffer.alloc(32),
  mint: Buffer.alloc(32), recipient: keys[3].publicKey.toBuffer(), version: 1n });
const digest = createHash("sha256").update(bytes).digest();
const [a, b, , outsider] = keys.map(key => ({
  validator: String(key.publicKey), digest: digest.toString("hex"),
  signature: Buffer.from(ed25519.sign(digest, key.secretKey.subarray(0, 32))).toString("base64"),
}));

test("coordinator rejects insufficient, duplicate, foreign, corrupt and stale approvals", () => {
  const verify = approvals => approvalInstructions(bytes, validators, approvals);
  assert.throws(() => verify([a]), /exactly two/);
  assert.throws(() => verify([a, a]), /Duplicate/);
  assert.throws(() => verify([a, outsider]), /Unknown/);
  assert.throws(() => verify([a, { ...b, signature: a.signature }]), /Invalid approval signature/);
  assert.throws(() => verify([a, { ...b, signature: "!" }]), /encoding/);
  for (const offset of [44, 76, 172, 212, 246, 376]) {
    const changed = Buffer.from(bytes);
    changed[offset] ^= 1;
    assert.throws(() => approvalInstructions(changed, validators, [a, b]), /digest mismatch/);
  }
});

test("coordinator submits signed terms with two native verification instructions", async () => {
  const program = {
    programId: keys[2].publicKey, provider: { wallet: keys[3] },
    methods: { mintHtlcDeposit(terms) {
      assert.equal(terms.net.toString(), "100000001");
      assert.equal(terms.vout, 7);
      assert.ok(terms.recipient.equals(keys[3].publicKey));
      return this;
    }, accountsStrict(accounts) {
      assert.ok(accounts.payer.equals(keys[3].publicKey));
      return this;
    }, preInstructions(ixs) {
      assert.deepEqual(ixs, keys.slice(0, 2).map(key =>
        Ed25519Program.createInstructionWithPrivateKey({ privateKey: key.secretKey, message: digest })));
      return this;
    }, rpc() { return "confirmed"; } },
  };
  assert.equal((await submitMint(program, bytes, validators, [a, b])).signature, "confirmed");
});
