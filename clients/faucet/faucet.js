"use strict";
const el = (id) => document.getElementById(id);
async function start() {
  const { PublicKey, Connection, Transaction, TransactionInstruction, SystemProgram,
    SYSVAR_CLOCK_PUBKEY, SYSVAR_SLOT_HASHES_PUBKEY } = window.solanaWeb3;
  const rpc = new Connection("https://api.devnet.solana.com", "confirmed");
  const program = new PublicKey("3pFGVpHnoktMm9Fjqb1Dofg7iV5SFnn6VZVZYbZftYFa");
  const mint = new PublicKey("4cwiLPuXXsYqsWJCWi31HYSJVWpGMj7YySxAj3HTgF8S");
  const token = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  const associated = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
  const seed = (s) => new TextEncoder().encode(s);
  const derive = (seeds, owner) => PublicKey.findProgramAddressSync(seeds, owner)[0];
  const ata = (owner) => derive([owner.toBytes(), token.toBytes(), mint.toBytes()], associated);
  const faucet = derive([seed("faucet")], program);
  const vault = ata(faucet);
  const record = (owner) => derive([seed("claim"), owner.toBytes()], program);
  const provider = window.phantom?.solana;
  let owner = null;
  let busy = false;
  let version = 0;
  let eligible = false;
  function render() {
    el("claim").disabled = busy || !eligible || !owner;
    el("connect").hidden = Boolean(owner);
    el("connect").disabled = busy;
    el("wallet").textContent = owner ? owner.toBase58().slice(0, 6) + "…" + owner.toBase58().slice(-6) : "Disconnected";
  }
  async function refresh() {
    const generation = ++version;
    try {
      const accounts = [faucet, vault, SYSVAR_CLOCK_PUBKEY];
      if (owner) accounts.push(record(owner));
      const [config, balance, clock, last] = await rpc.getMultipleAccountsInfo(accounts);
      if (generation !== version) return;
      if (!config?.owner.equals(program) || !balance?.owner.equals(token) || !clock)
        throw new Error("The Devnet faucet or vault is unavailable.");
      const view = (a) => new DataView(a.data.buffer, a.data.byteOffset, a.data.byteLength);
      const maximum = view(config).getBigUint64(40, true);
      if (!maximum || maximum % 100000000n) throw new Error("Invalid faucet reward setting.");
      const vaultAmount = view(balance).getBigUint64(64, true);
      const funded = vaultAmount >= maximum;
      const whole = (vaultAmount / 100000000n).toLocaleString();
      const fraction = (vaultAmount % 100000000n).toString().padStart(8, "0").replace(/0+$/, "");
      el("vault-balance").textContent = `${whole}${fraction ? `.${fraction}` : ""} wGRC`;
      const now = Number(view(clock).getBigInt64(32, true));
      if (last && (!last.owner.equals(program) || ![0, 1].includes(last.data[8])))
        throw new Error("Unable to read the claim record.");
      const next = last?.data[8] === 1 ? Number(view(last).getBigInt64(9, true)) + 86400 : 0;
      eligible = funded && now >= next;
      el("range").textContent = `1–${maximum / 100000000n} wGRC`;
      el("eligible").textContent = !owner ? "Connect your wallet" : now >= next ? "Available now" : new Date(next * 1000).toLocaleString();
      el("availability").textContent = funded ? "" : "The vault needs enough wGRC to cover the maximum reward before claims can resume.";
    } catch (error) {
      if (generation !== version) return;
      eligible = false;
      el("vault-balance").textContent = "Unavailable";
      el("availability").textContent = error.message;
    }
    render();
  }
  function changeWallet(key) {
    owner = key;
    eligible = false;
    render();
    void refresh();
  }
  provider?.on("accountChanged", changeWallet);
  provider?.on("disconnect", () => changeWallet(null));
  el("connect").onclick = async () => {
    try {
      if (!provider?.isPhantom) throw new Error("Open this page in Phantom or install the Phantom browser extension.");
      changeWallet((await provider.connect()).publicKey);
      el("status").textContent = "";
    } catch (error) { el("status").textContent = error.message; }
  };
  el("claim").onclick = async () => {
    if (busy || !eligible || !owner) return;
    const signer = owner;
    const recipient = ata(signer);
    busy = true;
    render();
    try {
      const keys = [signer, faucet, mint, vault, recipient, record(signer), token, associated,
        SystemProgram.programId, SYSVAR_SLOT_HASHES_PUBKEY].map((pubkey, index) =>
        ({ pubkey, isSigner: index === 0, isWritable: [0, 3, 4, 5].includes(index) }));
      const block = await rpc.getLatestBlockhash();
      const tx = new Transaction({ feePayer: signer, ...block }).add(new TransactionInstruction({
        programId: program, keys, data: Uint8Array.of(62, 198, 214, 193, 213, 159, 108, 210),
      }));
      if (!provider.publicKey?.equals(signer)) throw new Error("Wallet changed. Review your claim again.");
      el("status").textContent = "Approve the Devnet claim in Phantom.";
      const signed = await provider.signTransaction(tx);
      const signature = await rpc.sendRawTransaction(signed.serialize());
      el("signature").href = "https://explorer.solana.com/tx/" + encodeURIComponent(signature) + "?cluster=devnet";
      el("signature").textContent = signature;
      el("receipt").hidden = false;
      el("status").textContent = "Submitted. Waiting for confirmation…";
      const result = await rpc.confirmTransaction({ ...block, signature }, "confirmed");
      if (result.value.err) throw new Error("Claim failed. See the transaction for details.");
      el("status").textContent = "Claim confirmed. Looking up the reward amount…";
      try {
        let confirmed;
        for (let attempt = 0; attempt < 5; attempt++) {
          confirmed = await rpc.getTransaction(signature, { commitment: "confirmed" });
          if (confirmed) break;
          if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        const meta = confirmed?.meta;
        const index = confirmed?.transaction.message.accountKeys.findIndex((key) => key.equals(recipient));
        const matches = (entry) => entry.accountIndex === index && entry.mint === mint.toBase58();
        const before = meta?.preTokenBalances?.find(matches);
        const after = meta?.postTokenBalances?.find(matches);
        if (!meta || meta.err || !meta.preTokenBalances || !after) throw new Error("Reward unavailable.");
        const reward = BigInt(after.uiTokenAmount.amount) - BigInt(before?.uiTokenAmount.amount ?? "0");
        if (reward <= 0n || reward % 100000000n) throw new Error("Unexpected reward amount.");
        el("status").textContent = `Claim confirmed. Your wallet received ${reward / 100000000n} wGRC.`;
      } catch {
        el("status").textContent = "Claim confirmed. Open the transaction to check the reward amount.";
      }
    } catch (error) { el("status").textContent = error.message; }
    finally { await refresh(); busy = false; render(); }
  };
  await refresh();
  setInterval(refresh, 15000);
}
start().catch(() => { el("status").textContent = "Could not load the faucet. Reload the page to retry."; });
