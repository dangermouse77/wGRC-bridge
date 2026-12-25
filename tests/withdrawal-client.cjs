const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { prepare, validate, firstLeg, verifyClaim } = require("../scripts/htlc-withdrawal.cjs");
const { reserve, withdrawalPayload } = require("../scripts/withdrawal-inspect.cjs");
const address = "mp3G12BUEWR7tHuoGncg1Aj5AVk1hScCDD";
const key = "03b0ba8b1c204d24cc6a363c7724bf0b1ea723868b56e1d85cfec15e6f3474caba";
const wallet = async (method, addr) => {
  assert.equal(method, "validateaddress");
  return addr === reserve ? { addresses: ["a","b","c"] } :
    { address, isvalid: true, ismine: true, iscompressed: true, pubkey: key };
};

test("prepare generates distinct private recovery secrets without sending a transaction", async () => {
  const make = () => prepare(wallet, "owner", "0.10000000", address);
  const a = await make();
  const b = await make();
  assert.equal(a.amountBaseUnits, "10000000");
  assert.notEqual(a.secretHash, b.secretHash);
  assert.throws(() => validate(a, "other"), /owner/);
  assert.throws(() => validate({ ...a, secret: b.secret }, "owner"), /secret/);
  await assert.rejects(prepare(wallet, "owner", "0.000000001", address));
  await assert.rejects(prepare(async () => ({ ismine: false }), "owner", "1", address), /wallet-owned/);
  await assert.rejects(prepare(async (m, x) => x === reserve ? { addresses: ["a","b",address] } : wallet(m,x),
    "owner", "1", address), /membership/);
});

test("first leg checks both tips and the eight-hour boundary", () => {
  const time = 1700000000;
  const r = { t2: time + 28800, t1: time + 50400 };
  firstLeg(r, time, time, time);
  assert.throws(() => firstLeg(r, time + 1, time, time), /eight/);
  assert.throws(() => firstLeg(r, time - 1801, time, time), /Stale Gridcoin/);
  assert.throws(() => firstLeg(r, time, time - 121, time), /Stale Solana/);
});

test("claim requires matching bound bytes, six confirmations, an unspent HTLC and stable views", async () => {
  const now = Math.floor(Date.now()/1000);
  const r = await prepare(wallet, "owner", "0.1", address, now);
  const txid = "aa".repeat(32), tip = "bb".repeat(32);
  const raw = "020000000100000001" + "12".repeat(32) + "0100000000ffffffff01010000000000000001510000000000";
  const sha = b => createHash("sha256").update(b).digest();
  const key32 = Buffer.alloc(32, 1);
  const a = { swap: { toBuffer: () => key32 } };
  const state = { ...r, owner: key32, slot: 1, binding: { vout: 0 },
    deployment: { program: key32, bridge: key32, mint: key32, genesis: key32, version: 1n } };
  const contract = { outputScript: "htlc", scriptHash: "cd".repeat(32) };
  state.boundDigest = sha(withdrawalPayload(state, key32, contract.scriptHash,
    { index: 0, commitment: sha(Buffer.from(raw, "hex")) })).toString("hex");
  const tx = { txid, confirmations: 6, blockhash: tip, vin: [{ txid: "12".repeat(32), vout: 1 }],
    vout: [{ n: 0, value: "0.1", scriptPubKey: { hex: "htlc" } }] };
  let height = 1;
  const rpc = async (method, arg, verbose) => {
    switch (method) {
      case "getrawtransaction": height = 1; return verbose ? tx : raw;
      case "getblock": return { hash: tip, height, tx: [tx] };
      case "getblockhash": height = arg; return tip;
      case "getblockcount": return 6;
      case "getbestblockhash": return tip;
      case "getrawmempool": return [];
      default: assert.fail(method);
    }
  };
  const verify = () => verifyClaim({ getBlockTime: async () => now }, rpc, a, r, txid,
    async () => state, async () => ({ contract, tip, time: now }));
  assert.equal((await verify()).confirmations, 6);
  tx.confirmations = 5;
  await assert.rejects(verify(), /six active/);
  tx.confirmations = 6;
  tx.vin[0] = { txid, vout: 0 };
  await assert.rejects(verify(), /spent/);
  state.boundDigest = "00".repeat(32);
  await assert.rejects(verify(), /Different funding/);
});

test("client derives owner ATA and escrow, simulates without submission and rejects reused swaps", async () => {
  const { client, simulateLock } = require("../scripts/htlc-withdrawal.cjs");
  const { PublicKey, Keypair } = require("@solana/web3.js");
  const { TOKEN_PROGRAM_ID, AccountLayout, MintLayout } = require("@solana/spl-token");
  const owner = Keypair.generate().publicKey;
  const record = await prepare(wallet, String(owner), "0.1", address);
  const programId = new PublicKey(record.program);
  const validators = [1,2,3].map(() => Keypair.generate().publicKey);
  let snapshot, simulations = 0;
  const connection = {
    getMultipleAccountsInfoAndContext: async () => ({ context: { slot: 1 }, value: snapshot }),
    getBlockTime: async () => 1700000000, getMinimumBalanceForRentExemption: async () => 5000,
  };
  const program = { programId, provider: { wallet: { publicKey: owner }, connection },
    account: { withdrawalEscrow: { size: 130 } },
    coder: { accounts: { decode: (_, data) => data } },
    methods: { lockHtlcWithdrawal: terms => ({ accountsStrict: accounts => ({
      simulate: async () => {
        assert.equal(terms.amount.toString(), record.amountBaseUnits);
        assert.equal(Buffer.from(terms.secretHash).toString("hex"), record.secretHash);
        assert.ok(accounts.owner.equals(owner));
        simulations++;
      }
    }) }) } };
  const a = client(program, record);
  assert.equal(String(a.mint), "4cwiLPuXXsYqsWJCWi31HYSJVWpGMj7YySxAj3HTgF8S");
  const mint = Buffer.alloc(MintLayout.span);
  MintLayout.encode({ mintAuthorityOption: 1, mintAuthority: a.mint, supply: 10000000n,
    decimals: 8, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, mint);
  const token = Buffer.alloc(AccountLayout.span);
  AccountLayout.encode({ mint: a.mint, owner, amount: 10000000n, delegateOption: 0,
    delegate: PublicKey.default, state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n,
    closeAuthorityOption: 0, closeAuthority: PublicKey.default }, token);
  snapshot = [{ owner: programId, data: { paused: false } },
    { owner: programId, data: { bridge: a.bridge, threshold: 2, version: 1, validators } },
    { owner: TOKEN_PROGRAM_ID, data: mint }, { owner: TOKEN_PROGRAM_ID, data: token },
    null, null, null, { lamports: 100000 }];
  const run = () => simulateLock(program, a, record, validators);
  assert.equal((await run()).simulation, "passed");
  snapshot[4] = {};
  await assert.rejects(run(), /already used/);
  snapshot[4] = null;
  snapshot[7].lamports = 0;
  await assert.rejects(run(), /Insufficient SOL/);
  assert.equal(simulations, 1);
});
