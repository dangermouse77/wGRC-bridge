const PUBLIC = "https://api.devnet.solana.com";
const GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

class DevnetError extends Error {}

async function checkedDevnet(url = process.env.ANCHOR_PROVIDER_URL ?? PUBLIC) {
  // Keep the pilot restricted to known Devnet endpoints. Paths and queries
  // can contain API keys, so never include them in diagnostics.
  if (url !== PUBLIC && url !== PUBLIC + "/" &&
      !/^https:\/\/devnet\.helius-rpc\.com\/\?api-key=[\w-]+$/.test(url) &&
      !/^https:\/\/solana-devnet\.g\.alchemy\.com\/v2\/[\w-]+$/.test(url)) {
    throw new DevnetError("Expected a Solana public, Helius or Alchemy Devnet URL in ANCHOR_PROVIDER_URL");
  }
  const host = new URL(url).hostname;
  async function rpc(method, params) {
    try {
      const response = await fetch(url, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      if (!response.ok) throw new DevnetError(`${host} ${method} HTTP ${response.status}`);
      const reply = await response.json();
      if (reply.error || reply.result == null) {
        const code = reply.error?.code;
        throw new DevnetError(`${host} ${method} failed` + (Number.isInteger(code) ? ` (RPC ${code})` : ""));
      }
      return reply.result;
    } catch (error) {
      if (error instanceof DevnetError) throw error;
      throw new DevnetError(`${host} ${method} connection or JSON response failed`);
    }
  }
  const genesis = await rpc("getGenesisHash", []);
  if (genesis !== GENESIS) throw new DevnetError(`${host} returned the wrong Devnet genesis`);
  return { url, host, genesis, rpc };
}

async function probeDevnet() {
  const { host, genesis, rpc } = await checkedDevnet();
  const slot = await rpc("getSlot", [{ commitment: "finalized" }]);
  if (!Number.isSafeInteger(slot) || slot <= 0) throw new DevnetError("Invalid finalized slot");
  const snapshot = await rpc("getProgramAccounts", [
    "AvqkRykFXfx31fDYnJq7kPkNpgiMA6LbknavHMvjz3Zy",
    { commitment: "finalized", minContextSlot: slot, withContext: true,
      encoding: "base64", dataSlice: { offset: 0, length: 0 } },
  ]);
  if (!Array.isArray(snapshot.value) || !Number.isSafeInteger(snapshot.context?.slot) ||
      snapshot.context.slot < slot) throw new DevnetError("Invalid getProgramAccounts snapshot");
  return { host, genesis, slot, programAccounts: snapshot.value.length };
}

async function devnetConnection(url) {
  const { Connection } = require("@solana/web3.js");
  const endpoint = await checkedDevnet(url);
  return new Connection(endpoint.url, {
    commitment: "finalized",
    fetch: async (input, init) => {
      const response = await fetch(input, { ...init, redirect: "error", signal: AbortSignal.timeout(30000) })
        .catch(() => { throw new DevnetError(endpoint.host + " RPC connection failed"); });
      if (!response.ok && response.status !== 429)
        throw new DevnetError(endpoint.host + " RPC HTTP " + response.status);
      return response;
    },
  });
}

module.exports = { devnetConnection, checkedDevnet, probeDevnet, DevnetError };
