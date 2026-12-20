// Run from the repo root in the relayer's environment. No wallet unlock required.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { hostname } = require("node:os");
const { bridgeRpc } = require("./bridge-rpc-config.cjs");
const { connectTestnet } = require("./gridcoin-deposit.cjs");

async function check(label, probe) {
  try {
    console.log(label, "PASS", await probe());
  } catch {
    // Driver errors may contain credentials.
    console.error(label, "FAIL");
    process.exitCode = 1;
  }
}

async function main() {
  const host = hostname().split(".")[0].toLowerCase();
  const id = /^solchaintest([123])$/.exec(host)?.[1];
  assert.ok(id, "Run on solchaintest1, solchaintest2 or solchaintest3");
  console.log(new Date().toISOString(), host);
  await check("PostgreSQL", () => {
    assert.equal(process.env.DATABASE_URL, undefined);
    const c = require("../relayer/bridge.dev.json");
    assert.equal(c.database, "d_wgrcbridge_dev" + id);
    const query = "SELECT current_database(), current_user, inet_server_addr(), inet_server_port()";
    const result = spawnSync("psql", ["-XwAt", "-h", c.host, "-p", String(c.port ?? 5432),
      "-U", c.username, "-d", c.database, "-c", query], {
      env: { ...process.env, PGPASSWORD: c.password }, encoding: "utf8", timeout: 15000,
    });
    assert.equal(result.status, 0);
    const row = result.stdout.trim();
    assert.equal(row.split("|")[0], c.database);
    assert.equal(row.split("|")[1], c.username);
    return row;
  });
  await check("Gridcoin Testnet", async () => {
    const cfg = bridgeRpc();
    const node = new URL(cfg.GRC_RPC_URL).hostname;
    assert.equal(node.split(".")[0], "gridtestbridge" + id);
    Object.assign(process.env, cfg);
    const { rpc } = await connectTestnet("2N7g6xVPeq9u9vSVotRyDmC4qgk4msq2Exm");
    const height = await rpc("getblockcount");
    assert.ok(Number.isSafeInteger(height) && height > 0);
    return { node, height, tip: await rpc("getblockhash", height) };
  });
  await check("Solana Devnet", async () => {
    const url = "https://api.devnet.solana.com";
    assert.equal(process.env.ANCHOR_PROVIDER_URL ?? url, url);
    async function rpc(method, params) {
      const response = await fetch(url, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.ok(response.ok);
      return (await response.json()).result;
    }
    const genesis = await rpc("getGenesisHash", []);
    assert.equal(genesis, "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG");
    const slot = await rpc("getSlot", [{ commitment: "finalized" }]);
    assert.ok(Number.isSafeInteger(slot) && slot > 0);
    return { url, genesis, slot };
  });
}
main();
