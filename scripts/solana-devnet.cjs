const PUBLIC = "https://api.devnet.solana.com";
const GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

class DevnetError extends Error {}

// Gateways may return JSON-RPC errors with HTTP 400 or HTTP 200. Never
// print their raw messages, which can echo a credential-bearing URL.
function rpcFailure(status, label, error) {
  const code = error?.code;
  const message = String(error?.message ?? (typeof error === "string" ? error : ""));
  let reason = "";
  if (/free tier|free plan|paid plan|upgrade|pay.as.you.go|subscription/i.test(message))
    reason = "provider reported a plan restriction";
  else if (code === -32601 || /method (not found|not supported|unavailable|disabled)/i.test(message))
    reason = "method unavailable";
  else if (code === -32016 || /minimum context slot/i.test(message))
    reason = "minimum context slot not reached";
  else if (code === -32602 || /invalid param|invalid argument/i.test(message))
    reason = "invalid parameters";
  else if (/rate limit|too many requests|throughput/i.test(message))
    reason = "provider rate limit";
  const field = ["dataSlice", "minContextSlot", "withContext", "encoding"].find(key => message.includes(key));
  return new DevnetError(label + " HTTP " + status +
    (Number.isInteger(code) ? " (RPC " + code + ")" : "") +
    (reason ? " — " + reason : "") + (field ? " [" + field + "]" : ""));
}

async function httpFailure(response, label) {
  const body = await response.text().catch(() => "");
  let reply;
  try { reply = JSON.parse(body); } catch { /* Plain-text gateway response. */ }
  return rpcFailure(response.status, label, reply?.error ?? reply ?? body);
}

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
      if (!response.ok) throw await httpFailure(response, host + " " + method);
      const reply = await response.json();
      if (reply.error || reply.result == null) {
        throw rpcFailure(response.status, host + " " + method, reply.error);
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
      encoding: "base64" },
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
        throw await httpFailure(response, endpoint.host + " RPC");
      return response;
    },
  });
}

module.exports = { devnetConnection, checkedDevnet, probeDevnet, DevnetError };
