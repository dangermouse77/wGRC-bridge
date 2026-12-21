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
    if (method === "getProgramAccounts") assert.deepEqual(params[1], {
      commitment: "finalized", minContextSlot: 17, withContext: true, encoding: "base64",
    });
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

test("Alchemy errors distinguish plan and parameter failures without revealing keys", async t => {
  const errors = [
    Response.json({ error: { code: -32602, message: "Invalid params: withContext " + alchemy } }, { status: 400 }),
    new Response("Please upgrade your free tier " + alchemy, { status: 400 }),
    Response.json({ error: { code: -32601, message: alchemy } }),
  ];
  t.mock.method(global, "fetch", async () => errors.shift());
  for (const suffix of ["HTTP 400 (RPC -32602) — invalid parameters [withContext]",
    "HTTP 400 — provider reported a plan restriction", "HTTP 200 (RPC -32601) — method unavailable"]) {
    await assert.rejects(checkedDevnet(alchemy), error =>
      error.message === "solana-devnet.g.alchemy.com getGenesisHash " + suffix);
  }
});
