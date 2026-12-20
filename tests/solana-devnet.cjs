const test = require("node:test");
const assert = require("node:assert/strict");
const { checkedDevnet, probeDevnet } = require("../scripts/solana-devnet.cjs");
const genesis = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const helius = "https://devnet.helius-rpc.com/?api-key=private-key";
const alchemy = "https://solana-devnet.g.alchemy.com/v2/private-key";

test("each Devnet provider serves the full probe without exposing credentials", async t => {
  const original = process.env.ANCHOR_PROVIDER_URL;
  t.after(() => {
    if (original === undefined) delete process.env.ANCHOR_PROVIDER_URL;
    else process.env.ANCHOR_PROVIDER_URL = original;
  });
  t.mock.method(global, "fetch", async (url, options) => {
    assert.equal(url, process.env.ANCHOR_PROVIDER_URL);
    assert.equal(options.redirect, "error");
    const { method, params } = JSON.parse(options.body);
    if (method === "getProgramAccounts") assert.equal(params[1].minContextSlot, 17);
    const result = { getGenesisHash: genesis, getSlot: 17,
      getProgramAccounts: { context: { slot: 18 }, value: [] } }[method];
    return Response.json({ result });
  });
  for (const endpoint of ["https://api.devnet.solana.com", helius, alchemy]) {
    process.env.ANCHOR_PROVIDER_URL = endpoint;
    assert.deepEqual(await probeDevnet(), { host: new URL(endpoint).hostname, genesis, slot: 17, programAccounts: 0 });
  }
});

test("reject unapproved URLs before fetching and reject unexpected genesis", async t => {
  const fetch = t.mock.method(global, "fetch", async () => Response.json({ result: "other" }));
  for (const url of ["https://api.mainnet-beta.solana.com", helius.replace("https:", "http:"), alchemy + "/extra"])
    await assert.rejects(checkedDevnet(url), /ANCHOR_PROVIDER_URL/);
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(checkedDevnet(helius), /wrong Devnet genesis/);
});

test("provider errors redact request URL and response body", async t => {
  t.mock.method(global, "fetch", async () => new Response(helius, { status: 401 }));
  await assert.rejects(checkedDevnet(helius), error =>
    error.message === "devnet.helius-rpc.com getGenesisHash HTTP 401");
});
