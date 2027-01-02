const { secp256k1 } = require("@noble/curves/secp256k1");
const { createHash } = require("node:crypto");

// Independent test serializer for an unsigned v2 transaction with empty scripts.
function reserveFixture(raw) {
  const keys = [1, 2, 3].map(n => Buffer.alloc(32, n));
  const redeem = "52" + keys.map(key => "21" + Buffer.from(secp256k1.getPublicKey(key)).toString("hex")).join("") + "53ae";
  const script = Buffer.from(redeem, "hex");
  const sha = data => createHash("sha256").update(data).digest();
  function serialize(scripts) {
    const parts = [raw.subarray(0, 9)];
    for (let i = 0; i < raw[8]; i++) {
      const start = 9 + i * 41;
      const data = scripts[i] ?? Buffer.alloc(0);
      parts.push(raw.subarray(start, start + 36), Buffer.from([data.length]), data,
        raw.subarray(start + 37, start + 41));
    }
    return Buffer.concat([...parts, raw.subarray(9 + 41 * raw[8])]);
  }
  function partial(operator) {
    return serialize(Array.from({ length: raw[8] }, (_, i) => {
      const bytes = Buffer.concat([serialize({ [i]: script }), Buffer.from("01000000", "hex")]);
      const der = secp256k1.sign(sha(sha(bytes)), keys[operator]).toDERRawBytes();
      return Buffer.concat([Buffer.from([0, der.length + 1]), der, Buffer.from([1, 0, 76, 105]), script]);
    }));
  }
  return { redeem, partial };
}
module.exports = { reserveFixture };
