// Run from the repo root in the relayer's environment. No wallet unlock required.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { hostname } = require("node:os");
const { lookup } = require("node:dns/promises");
const { isIP } = require("node:net");
const { bridgeRpc } = require("./bridge-rpc-config.cjs");
const { connectTestnet } = require("./gridcoin-deposit.cjs");

class PilotError extends Error {}

// Only print local diagnostics. RPC error text can contain arbitrary server data.
function gridcoinFailure(error) {
  const message = String(error?.message ?? "");
  const method = /^(getblockhash|getblockcount|validateaddress|createrawtransaction|decoderawtransaction):/.exec(message)?.[1];
  if (method) {
    const transport = /cannot reach Gridcoin RPC .* \(([A-Z_]{2,40}|TimeoutError|AbortError|TypeError)\)$/.exec(message);
    if (transport) return method + " connection failed (" + transport[1] + ")";
    const status = /HTTP (\d{3})(?: without a JSON response\.)?$/.exec(message)?.[1];
    if (status === "401") return method + " HTTP 401, check RPC username and password";
    if (status === "403") return method + " HTTP 403, check RPC access for this relayer's source IP";
    if (status) return method + " HTTP " + status + ", check RPC port and response format";
    return method + " RPC rejected" + (Number.isInteger(error.rpcCode) ? " (code " + error.rpcCode + ")" : "");
  }
  if (message === "Gridcoin Testnet required.") return "getblockhash(0) returned the wrong Testnet genesis";
  if (message.startsWith("Expected a valid Testnet")) return "validateaddress rejected the pilot reserve";
  if (message.startsWith("Expected a Testnet")) return "decoderawtransaction returned an unexpected reserve script";
  return "unexpected RPC response or configuration error";
}

async function check(label, probe) {
  try {
    console.log(label, "PASS", await probe());
  } catch (error) {
    // Driver errors may contain credentials.
    console.error(label, "FAIL", error instanceof PilotError ? error.message : "");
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
    let cfg, endpoint;
    try { cfg = bridgeRpc(); }
    catch { throw new PilotError("Check relayer/bridge.dev.json and RPC environment settings"); }
    try { endpoint = new URL(cfg.GRC_RPC_URL); }
    catch { throw new PilotError("Missing or invalid GRC_BRIDGE_RPC_URL"); }
    if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password)
      throw new PilotError("Use an HTTP(S) RPC URL with credentials supplied separately");
    const expected = "gridtestbridge" + id;
    const node = endpoint.hostname.replace(/^\[|\]$/g, "");
    console.log("Gridcoin RPC", endpoint.host, "expected", expected,
      process.env.GRC_BRIDGE_RPC_URL ? "(GRC_BRIDGE_RPC_URL override)" : "");
    if (isIP(node)) {
      const assigned = process.env.PILOT_EXPECTED_GRIDCOIN_IP;
      if (assigned) {
        if (assigned !== node) throw new PilotError("RPC IP differs from PILOT_EXPECTED_GRIDCOIN_IP");
      } else {
        const addresses = await lookup(expected, { all: true }).catch(() => []);
        if (!addresses.some(entry => entry.address === node))
          throw new PilotError("Cannot match RPC IP to " + expected +
            ". Check DNS or set PILOT_EXPECTED_GRIDCOIN_IP to the independently verified node IP");
      }
    } else if (node.split(".")[0] !== expected) {
      throw new PilotError("Wrong Gridcoin hostname for " + host + ", expected " + expected);
    }
    if (!cfg.GRC_RPC_USER || !cfg.GRC_RPC_PASSWORD)
      throw new PilotError("Missing Gridcoin RPC username or password");
    Object.assign(process.env, cfg);
    try {
      const { rpc } = await connectTestnet("2N7g6xVPeq9u9vSVotRyDmC4qgk4msq2Exm");
      const height = await rpc("getblockcount");
      if (!Number.isSafeInteger(height) || height <= 0) throw new PilotError("getblockcount returned an invalid height");
      const tip = await rpc("getblockhash", height);
      if (!/^[a-f0-9]{64}$/.test(tip)) throw new PilotError("getblockhash returned an invalid tip");
      return { node, height, tip };
    } catch (error) {
      if (error instanceof PilotError) throw error;
      throw new PilotError(gridcoinFailure(error));
    }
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
