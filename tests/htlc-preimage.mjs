import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createHtlcSecret, hashHtlcPreimage } from "../clients/htlc-preimage.mjs";

test("generate a fresh 32-byte preimage and hash its raw bytes", async () => {
  const first = await createHtlcSecret();
  const second = await createHtlcSecret();
  assert.equal(first.preimage.length, 32);
  assert.equal(second.preimage.length, 32);
  assert.notDeepEqual(first.preimage, second.preimage);
  assert.deepEqual(Buffer.from(first.hash), createHash("sha256").update(first.preimage).digest());
});

test("hash a 32-byte preimage with leading zeroes", async () => {
  const hash = await hashHtlcPreimage(new Uint8Array(32));
  assert.equal(Buffer.from(hash).toString("hex"),
    "66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925");
});

test("reject short, long and hex-text preimages", async () => {
  for (const input of [new Uint8Array(0), new Uint8Array(31), new Uint8Array(33),
    new Uint8Array(520), "00".repeat(32)]) {
    await assert.rejects(hashHtlcPreimage(input), /exactly 32 bytes/);
  }
});
