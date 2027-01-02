const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { Ed25519Program, SYSVAR_INSTRUCTIONS_PUBKEY } = require("@solana/web3.js");
const { test } = require("node:test");
const { AnchorProvider, BN, Program } = require("@anchor-lang/core");
const {
  createAssociatedTokenAccountInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
  getMint,
  TOKEN_PROGRAM_ID,
} = require("@solana/spl-token");
const { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } = require("@solana/web3.js");
const idl = require("../target/idl/wgrc_bridge.json");

const UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
// A Base58Check fixture. Gridcoin network validation happens outside the program.
const WITHDRAWAL_ADDRESS = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";

test("mints wGRC once per deposit ID, locks and settles withdrawals, and refunds through cancel_withdrawal", async () => {
  const { hostname } = new URL(process.env.ANCHOR_PROVIDER_URL ?? "http://invalid");
  assert.ok(
    ["127.0.0.1", "localhost", "[::1]"].includes(hostname),
    "Run this test with anchor test --provider.cluster localnet --validator legacy.",
  );
  const environment = AnchorProvider.env();
  const provider = new AnchorProvider(environment.connection, environment.wallet, {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
  const program = new Program(idl, provider);
  const { connection } = provider;
  const admin = provider.wallet.publicKey;
  if (await connection.getBalance(admin, "confirmed") < LAMPORTS_PER_SOL) {
    const signature = await connection.requestAirdrop(admin, LAMPORTS_PER_SOL);
    const confirmation = await connection.confirmTransaction(signature, "confirmed");
    assert.equal(confirmation.value.err, null, "Localnet admin airdrop failed");
  }
  const operator = Keypair.generate();
  const holder = Keypair.generate();

  const pda = (seed, ...seeds) =>
    PublicKey.findProgramAddressSync([Buffer.from(seed), ...seeds], program.programId)[0];
  const bridge = pda("bridge");
  const mint = pda("mint");
  const [existingBridge, existingMint] = await connection.getMultipleAccountsInfo(
    [bridge, mint], "confirmed",
  );
  assert.ok(existingBridge === null && existingMint === null,
    "Local test ledger already has bridge or mint state. Start a fresh offline validator, deploy the program, then rerun the suite.");
  const [programData] = PublicKey.findProgramAddressSync(
    [program.programId.toBuffer()],
    UPGRADEABLE_LOADER,
  );
  const tokenAccount = getAssociatedTokenAddressSync(mint, holder.publicKey);
  const commonAccounts = {
    bridge,
    mint,
    tokenProgram: TOKEN_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  };

  await program.methods.initialize(operator.publicKey).accountsStrict({
    ...commonAccounts,
    upgradeAuthority: admin,
    program: program.programId,
    programData,
  }).rpc();

  const settings = await program.account.bridge.fetch(bridge, "confirmed");
  assert.ok(settings.admin.equals(admin));
  assert.ok(settings.mintOperator.equals(operator.publicKey));
  assert.equal(settings.paused, false);
  const setup = new Transaction();
  for (const signer of [operator, holder]) {
    setup.add(SystemProgram.transfer({
      fromPubkey: admin,
      toPubkey: signer.publicKey,
      lamports: signer === holder ? 30_000_000 : 10_000_000,
    }));
  }
  setup.add(createAssociatedTokenAccountInstruction(admin, tokenAccount, holder.publicKey, mint));
  await provider.sendAndConfirm(setup);

  const validatorSet = pda("validator_set", bridge.toBuffer());
  const attesters = Array.from({ length: 3 }, () => Keypair.generate());
  const validators = attesters.map(signer => signer.publicKey);
  function initializeValidatorSet(keys, signer) {
    const call = program.methods.initializeValidatorSet(keys).accountsStrict({
      admin: signer?.publicKey ?? admin,
      bridge,
      validatorSet,
      systemProgram: SystemProgram.programId,
    });
    return signer ? call.signers([signer]).rpc() : call.rpc();
  }
  await assert.rejects(initializeValidatorSet(validators, operator), /Unauthorized/);
  for (const invalid of [validators[0], PublicKey.default, validatorSet]) {
    await assert.rejects(
      initializeValidatorSet([validators[0], validators[1], invalid]),
      /InvalidValidatorSet/,
    );
  }
  assert.equal(await connection.getAccountInfo(validatorSet, "confirmed"), null);
  await initializeValidatorSet(validators);
  const configured = await program.account.validatorSet.fetch(validatorSet, "confirmed");
  assert.ok(configured.bridge.equals(bridge));
  assert.equal(configured.version.toString(), "1");
  assert.equal(configured.threshold, 2);
  assert.deepEqual(configured.validators.map(key => key.toBase58()), validators.map(key => key.toBase58()));
  await assert.rejects(initializeValidatorSet(validators));

  function proposal(action) {
    const payload = Buffer.alloc(action === 1 ? 412 : 444);
    payload.write("wGRC-swap");
    payload.writeUInt16LE(1, 9);
    payload[11] = action;
    Buffer.from("00006e037d7b84104208ecf2a8638d23149d712ea810da604ee2f2cb39bae713", "hex").copy(payload, 12);
    new PublicKey("EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG").toBuffer().copy(payload, 44);
    program.programId.toBuffer().copy(payload, 76);
    bridge.toBuffer().copy(payload, 108);
    mint.toBuffer().copy(payload, 140);
    payload.writeBigUInt64LE(1n, 172);
    return payload;
  }
  function approve(signer, payload) {
    return Ed25519Program.createInstructionWithPrivateKey({
      privateKey: signer.secretKey,
      message: createHash("sha256").update(payload).digest(),
    });
  }
  function verify(payload, approvals) {
    return program.methods.verifySwapApprovals(payload).accountsStrict({
      bridge, mint, validatorSet, instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
    }).preInstructions(approvals).rpc();
  }
  const deposit = proposal(1);
  const first = approve(attesters[0], deposit);
  const altered = Buffer.from(deposit);
  altered[246] ^= 1;
  // The precompile can verify a message from instruction 0. Require
  // self-contained approvals even when the referenced digest is identical.
  const externalMessage = approve(attesters[1], deposit);
  externalMessage.data.writeUInt16LE(0, 14);
  for (const approvals of [
    [], [first], [first, first], [first, approve(holder, deposit)], [first, externalMessage],
    [first, approve(attesters[1], altered)],
  ]) {
    await assert.rejects(verify(deposit, approvals), /InvalidQuorum/);
  }
  for (const offset of [0, 9, 11, 12, 44, 76, 108, 140, 172]) {
    const foreign = Buffer.from(deposit);
    foreign[offset] ^= 1;
    await assert.rejects(verify(foreign, attesters.slice(0, 2).map(key => approve(key, foreign))),
      /InvalidApprovalContext/);
  }
  for (const payload of [deposit, proposal(2)]) {
    for (const pair of [[0, 1], [2, 0], [1, 2]]) {
      await verify(payload, pair.map(index => approve(attesters[index], payload)));
    }
  }

  const supplyLimit = pda("supply_limit");
  await program.methods.initializeSupplyLimit().accountsStrict({
    admin, bridge, mint, supplyLimit, systemProgram: SystemProgram.programId,
  }).rpc();
  assert.equal((await program.account.supplyLimit.fetch(supplyLimit)).maxSupply.toString(), "200000000000000");

  async function assertSupplyAndBalance(expected, balance = expected) {
    const mintState = await getMint(connection, mint, "confirmed");
    assert.equal(mintState.decimals, 8);
    assert.ok(mintState.mintAuthority?.equals(mint));
    assert.equal(mintState.supply, expected);
    assert.equal((await getAccount(connection, tokenAccount, "confirmed")).amount, balance);
  }

  const depositId = Buffer.alloc(32, 1);
  const receiptAddress = pda("deposit", depositId);
  const mintAmount = 300_000_000;

  function mintDeposit(signer, amount, id = depositId) {
    return program.methods.mintDeposit([...id], new BN(amount)).accountsStrict({
      ...commonAccounts,
      supplyLimit,
      mintOperator: signer.publicKey,
      recipient: holder.publicKey,
      recipientTokens: tokenAccount,
      depositReceipt: pda("deposit", id),
    }).signers([signer]).rpc();
  }

  await assert.rejects(mintDeposit(holder, mintAmount), /Error Code: Unauthorized\b/);
  assert.equal(await connection.getAccountInfo(receiptAddress, "confirmed"), null);
  await assertSupplyAndBalance(0n);

  await assert.rejects(program.methods.setMaxSupply(new BN(mintAmount)).accountsStrict({
    admin: operator.publicKey, bridge, mint, supplyLimit,
  }).signers([operator]).rpc(), /Error Code: Unauthorized\b/);
  const setCap = (amount) => program.methods.setMaxSupply(new BN(amount))
    .accountsStrict({ admin, bridge, mint, supplyLimit }).rpc();
  await setCap(mintAmount - 1);
  await assert.rejects(mintDeposit(operator, mintAmount), /Error Code: SupplyCapExceeded\b/);
  assert.equal(await connection.getAccountInfo(receiptAddress, "confirmed"), null);
  await assertSupplyAndBalance(0n);
  await setCap(mintAmount);

  await mintDeposit(operator, mintAmount);
  const receipt = await program.account.depositReceipt.fetch(receiptAddress, "confirmed");
  assert.deepEqual(Buffer.from(receipt.depositId), depositId);
  assert.ok(receipt.recipient.equals(holder.publicKey));
  assert.equal(receipt.amount.toNumber(), mintAmount);
  await assertSupplyAndBalance(BigInt(mintAmount));
  await assert.rejects(setCap(mintAmount - 1), /Error Code: CapBelowSupply\b/);
  const excessId = Buffer.alloc(32, 2);
  await assert.rejects(mintDeposit(operator, 1, excessId), /Error Code: SupplyCapExceeded\b/);
  assert.equal(await connection.getAccountInfo(pda("deposit", excessId), "confirmed"), null);

  // Change the amount so the replay is a distinct Solana transaction.
  await assert.rejects(mintDeposit(operator, mintAmount + 1), /already in use/i);
  await assertSupplyAndBalance(BigInt(mintAmount));

  const nonce = new BN(42);
  const withdrawalAddress = pda(
    "withdrawal",
    holder.publicKey.toBuffer(),
    nonce.toArrayLike(Buffer, "le", 8),
  );
  const burnAmount = 100_000_000;

  function requestWithdrawal(amount, address, requestNonce = nonce, withdrawal = withdrawalAddress) {
    return program.methods.requestWithdrawal(requestNonce, new BN(amount), address).accountsStrict({
      ...commonAccounts,
      owner: holder.publicKey,
      ownerTokens: tokenAccount,
      withdrawal,
      vault: pda("vault", withdrawal.toBuffer()),
    }).signers([holder]).rpc();
  }

  await assert.rejects(
    requestWithdrawal(burnAmount, "invalid"),
    /Error Code: InvalidGridcoinAddress\b/,
  );
  assert.equal(await connection.getAccountInfo(withdrawalAddress, "confirmed"), null);
  await assertSupplyAndBalance(BigInt(mintAmount));

  await requestWithdrawal(burnAmount, WITHDRAWAL_ADDRESS);
  const withdrawal = await program.account.escrowWithdrawal.fetch(withdrawalAddress, "confirmed");
  assert.ok(withdrawal.owner.equals(holder.publicKey));
  assert.equal(withdrawal.nonce.toNumber(), nonce.toNumber());
  assert.equal(withdrawal.amount.toNumber(), burnAmount);
  assert.equal(withdrawal.gridcoinAddress, WITHDRAWAL_ADDRESS);
  assert.deepEqual(withdrawal.status, { pending: {} });
  await assertSupplyAndBalance(BigInt(mintAmount), BigInt(mintAmount - burnAmount));
  await assert.rejects(mintDeposit(operator, 1, Buffer.alloc(32, 3)), /Error Code: SupplyCapExceeded\b/);

  await assert.rejects(requestWithdrawal(burnAmount + 1, WITHDRAWAL_ADDRESS), /already in use/i);
  function resolution(withdrawal, signer = operator) {
    return {
      bridge, mint, withdrawal,
      vault: pda("vault", withdrawal.toBuffer()),
      mintOperator: signer.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
    };
  }

  const payoutTxid = Array(32).fill(7);
  const settle = (address, signer = operator) => program.methods.settleWithdrawal(payoutTxid)
    .accountsStrict(resolution(address, signer)).signers([signer]).rpc();
  const cancel = (address) => program.methods.cancelWithdrawal().accountsStrict({
    resolution: resolution(address),
    refundTokens: tokenAccount,
  }).signers([operator]).rpc();

  await assert.rejects(settle(withdrawalAddress, holder), /Error Code: Unauthorized\b/);
  await settle(withdrawalAddress);
  const settled = await program.account.escrowWithdrawal.fetch(withdrawalAddress, "confirmed");
  assert.deepEqual(settled.status.settled.gridcoinTxid, payoutTxid);
  await assert.rejects(cancel(withdrawalAddress), /Error Code: WithdrawalResolved\b/);
  await assertSupplyAndBalance(BigInt(mintAmount - burnAmount));

  const cancelNonce = nonce.addn(1);
  const cancelAddress = pda("withdrawal", holder.publicKey.toBuffer(), cancelNonce.toArrayLike(Buffer, "le", 8));
  await requestWithdrawal(burnAmount, WITHDRAWAL_ADDRESS, cancelNonce, cancelAddress);
  await cancel(cancelAddress);
  const cancelled = await program.account.escrowWithdrawal.fetch(cancelAddress, "confirmed");
  assert.deepEqual(cancelled.status, { cancelled: {} });
  await assert.rejects(settle(cancelAddress), /Error Code: WithdrawalResolved\b/);
  await assertSupplyAndBalance(BigInt(mintAmount - burnAmount));
  // The burn freed capacity. Two competing mints cannot both use its last unit.
  await setCap(mintAmount - burnAmount + 1);
  const results = await Promise.allSettled([
    mintDeposit(operator, 1, Buffer.alloc(32, 4)),
    mintDeposit(operator, 1, Buffer.alloc(32, 5)),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const rejected = results.find((result) => result.status === "rejected");
  assert.match(String(rejected.reason), /SupplyCapExceeded/);
  await assertSupplyAndBalance(BigInt(mintAmount - burnAmount + 1));

  const initialSupply = BigInt(mintAmount - burnAmount + 1);
  const deadline = Math.floor(Date.now() / 1000) + 8 * 3600;
  const hashSecret = bytes => [...createHash("sha256").update(bytes).digest()];
  const secret = Buffer.alloc(32, 11);
  const terms = {
    secretHash: hashSecret(secret),
    gross: new BN(100), net: new BN(100), feeBps: 0,
    t1: new BN(deadline + 21600), t2: new BN(deadline),
    recipient: holder.publicKey,
    claimKey: [...Buffer.from("03a1708f41794bd6efb9d860c3343e42a86571613781985c894b413dff681fe054", "hex")],
    refundKey: [...Buffer.from("0274b1b7f67f5305a110e5d8409b43b0bd67e72a21f2deb54e347f77103ba3d25d", "hex")],
    txid: [...Buffer.alloc(32, 12)], vout: 7, scriptHash: [...Buffer.alloc(32, 13)],
  };
  function depositFixture(input) {
    const payload = proposal(1);
    Buffer.from(input.secretHash).copy(payload, 180);
    payload.writeBigUInt64LE(BigInt(input.gross.toString()), 212);
    payload.writeBigUInt64LE(BigInt(input.net.toString()), 220);
    payload.writeUInt16LE(input.feeBps, 228);
    payload.writeBigInt64LE(BigInt(input.t1.toString()), 230);
    payload.writeBigInt64LE(BigInt(input.t2.toString()), 238);
    input.recipient.toBuffer().copy(payload, 246);
    Buffer.from(input.claimKey).copy(payload, 278);
    Buffer.from(input.refundKey).copy(payload, 311);
    Buffer.from(input.txid).copy(payload, 344);
    payload.writeUInt32LE(input.vout, 376);
    Buffer.from(input.scriptHash).copy(payload, 380);
    const id = createHash("sha256").update("WGRC-DEPOSIT-V1\0")
      .update(payload.subarray(12, 44)).update(payload.subarray(344, 380)).digest();
    const swap = pda("swap", Buffer.from(input.secretHash));
    const accounts = {
      ...commonAccounts, payer: admin, validatorSet, supplyLimit, swap,
      instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
      vault: pda("swap_vault", swap.toBuffer()),
      outpoint: pda("swap_deposit_outpoint", payload.subarray(344, 376), payload.subarray(376, 380)),
      depositReceipt: pda("deposit", id),
    };
    const approvals = attesters.slice(0, 2).map(key => approve(key, payload));
    const send = (instructions = approvals) => program.methods.mintHtlcDeposit(input)
      .accountsStrict(accounts).preInstructions(instructions).rpc();
    return { accounts, approvals, send, id, payload };
  }
  const htlc = depositFixture(terms);
  const { swap, vault, outpoint, depositReceipt } = htlc.accounts;
  await assert.rejects(htlc.send(), /SupplyCapExceeded/);
  await setCap(Number(initialSupply) + 500);
  const [approval] = htlc.approvals;
  for (const insufficient of [[], [approval], [approval, approval]]) {
    await assert.rejects(htlc.send(insufficient), /InvalidQuorum/);
  }
  for (const mutation of [
    { recipient: operator.publicKey }, { gross: new BN(101), net: new BN(101) },
    { vout: 8 }, { scriptHash: [...Buffer.alloc(32, 14)] },
  ]) {
    await assert.rejects(depositFixture({ ...terms, ...mutation }).send(htlc.approvals), /InvalidQuorum/);
  }
  await assert.rejects(depositFixture({ ...terms, t2: new BN(1) }).send(), /InvalidDepositTerms/);
  assert.deepEqual(await connection.getMultipleAccountsInfo([swap, vault, outpoint, depositReceipt], "confirmed"),
    [null, null, null, null]);
  await assertSupplyAndBalance(initialSupply);
  const { submitMint } = require("../scripts/deposit-approval.cjs");
  const { ed25519 } = require("@noble/curves/ed25519");
  const digest = createHash("sha256").update(htlc.payload).digest();
  const files = attesters.slice(1).map(key => ({
    validator: String(key.publicKey), digest: digest.toString("hex"),
    signature: Buffer.from(ed25519.sign(digest, key.secretKey.subarray(0, 32))).toString("base64"),
  }));
  const coordinate = approvals => submitMint(program, htlc.payload, configured.validators.map(String), approvals);
  await assert.rejects(coordinate([files[0], files[0]]), /Duplicate validator/);
  await assert.rejects(coordinate([files[0], { ...files[1], signature: files[0].signature }]), /Invalid approval signature/);
  const minted = await coordinate(files);
  assert.equal(minted.swap, String(swap));
  assert.equal(minted.vault, String(vault));
  const escrow = await program.account.depositEscrow.fetch(swap, "confirmed");
  assert.ok(escrow.terms.recipient.equals(holder.publicKey));
  assert.ok(escrow.outcome.pending);
  assert.ok((await program.account.depositOutpoint.fetch(outpoint, "confirmed")).swap.equals(swap));
  const locked = await getAccount(connection, vault, "confirmed");
  assert.ok(locked.owner.equals(swap));
  assert.equal(locked.amount, 100n);
  console.log("Coordinator quorum mint verified in pending escrow", minted.signature);
  await assert.rejects(depositFixture({ ...terms, vout: 8 }).send(), /already in use/i);
  const otherHash = [...Buffer.alloc(32, 15)];
  await assert.rejects(depositFixture({ ...terms, secretHash: otherHash }).send(), /already in use/i);
  await assert.rejects(mintDeposit(operator, 100, htlc.id), /already in use/i);
  await assertSupplyAndBalance(initialSupply + 100n, initialSupply);
  const legacy = depositFixture({ ...terms, secretHash: otherHash, vout: 9 });
  await mintDeposit(operator, 100, legacy.id);
  await assert.rejects(legacy.send(), /already in use/i);
  await assertSupplyAndBalance(initialSupply + 200n, initialSupply + 100n);

  function depositResolution(fixture, caller = admin, recipientTokens = null) {
    return {
      caller, bridge, validatorSet, mint, swap: fixture.accounts.swap,
      vault: fixture.accounts.vault, tokenProgram: TOKEN_PROGRAM_ID, recipientTokens,
    };
  }
  const release = (fixture, bytes, destination = tokenAccount) =>
    program.methods.releaseHtlcDeposit(bytes).accountsStrict(depositResolution(fixture, admin, destination)).rpc();
  const expire = fixture => program.methods.expireHtlcDeposit().accountsStrict(depositResolution(fixture)).rpc();
  const dispute = (fixture, signer) => program.methods.cancelHtlcDeposit()
    .accountsStrict(depositResolution(fixture, signer.publicKey)).signers([signer]).rpc();
  async function checkOutcome(fixture, outcome) {
    const accounts = fixture.accounts;
    const record = await program.account.depositEscrow.fetch(accounts.swap, "confirmed");
    assert.deepEqual(Object.keys(record.outcome), [outcome]);
    assert.equal(await connection.getAccountInfo(accounts.vault, "confirmed"), null);
    assert.ok((await program.account.depositOutpoint.fetch(accounts.outpoint, "confirmed")).swap.equals(accounts.swap));
  }
  await assert.rejects(release(htlc, secret), /DepositWindow/);
  await assert.rejects(expire(htlc), /DepositWindow/);
  await assert.rejects(dispute(htlc, operator), /Unauthorized/);
  const disputed = depositFixture({ ...terms, secretHash: otherHash, vout: 10 });
  await disputed.send();
  await dispute(disputed, attesters[2]);
  await checkOutcome(disputed, "canceled");
  await assertSupplyAndBalance(initialSupply + 200n, initialSupply + 100n);

  // Clock changes affect the entire local validator. Opt in on an isolated Surfpool ledger.
  if (process.env.WGRC_SURFPOOL_TIME_TRAVEL !== "1") return;
  async function advanceClock(seconds) {
    const response = await fetch(connection.rpcEndpoint, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "surfnet_timeTravel",
        params: [{ absoluteTimestamp: seconds * 1000 }] }),
    });
    const reply = await response.json();
    assert.ok(response.ok && !reply.error, JSON.stringify(reply.error));
  }
  const invalidSecrets = [];
  for (const length of [31, 33]) {
    const bytes = Buffer.alloc(length, 7);
    const fixture = depositFixture({ ...terms, secretHash: hashSecret(bytes), vout: length });
    await fixture.send();
    invalidSecrets.push({ fixture, bytes });
  }
  await advanceClock(escrow.createdAt.toNumber() + 7200);
  await assert.rejects(dispute(htlc, attesters[0]), /DepositWindow/);
  for (const { fixture, bytes } of invalidSecrets) {
    await assert.rejects(release(fixture, bytes), /InvalidPreimage/);
  }
  await assert.rejects(release(htlc, Buffer.alloc(32)), /InvalidPreimage/);
  await assert.rejects(release(htlc, secret, invalidSecrets[0].fixture.accounts.vault), /InvalidDepositRecipient/);
  await assertSupplyAndBalance(initialSupply + 400n, initialSupply + 100n);
  await release(htlc, secret);
  await checkOutcome(htlc, "released");
  await assertSupplyAndBalance(initialSupply + 400n, initialSupply + 200n);
  await advanceClock(deadline + 60);
  for (const { fixture, bytes } of invalidSecrets) {
    await assert.rejects(release(fixture, bytes), /DepositWindow/);
    await expire(fixture);
    await checkOutcome(fixture, "expired");
  }
  await assertSupplyAndBalance(initialSupply + 200n);
  console.log("HTLC deposit release, cancellation and expiry passed");

  const { createHtlcSecret } = await import("../clients/htlc-preimage.mjs");
  const { hash, preimage } = await createHtlcSecret();
  const withdrawalTerms = {
    secretHash: [...hash], amount: new BN(100), claimKey: terms.refundKey,
    t2: new BN(deadline + 12 * 3600), t1: new BN(deadline + 18 * 3600),
  };
  function withdrawalAccounts(input) {
    const record = pda("swap", Buffer.from(input.secretHash));
    return {
      owner: holder.publicKey, ownerTokens: tokenAccount, mint, swap: record,
      vault: pda("swap_vault", record.toBuffer()), tokenProgram: TOKEN_PROGRAM_ID,
    };
  }
  const lock = (input) => program.methods.lockHtlcWithdrawal(input).accountsStrict({
    ...withdrawalAccounts(input), bridge, validatorSet, systemProgram: SystemProgram.programId,
  }).signers([holder]).rpc();
  const lockedAccounts = withdrawalAccounts(withdrawalTerms);
  const fundingPda = record => pda("withdrawal_funding", record.toBuffer());
  const refund = (accounts = lockedAccounts) => program.methods.refundHtlcWithdrawal()
    .accountsStrict({ ...accounts, funding: fundingPda(accounts.swap) }).signers([holder]).rpc();
  const readWithdrawal = () => program.account.withdrawalEscrow.fetch(lockedAccounts.swap, "confirmed");
  const supply = initialSupply + 200n;
  for (const mutation of [
    { amount: new BN(0) }, { claimKey: Array(33).fill(0) },
    { t2: new BN(deadline) }, { t1: withdrawalTerms.t2 },
  ]) {
    await assert.rejects(lock({ ...withdrawalTerms, ...mutation }), /InvalidWithdrawalTerms/);
  }
  await assert.rejects(lock({ ...withdrawalTerms, secretHash: terms.secretHash }), /already in use/i);
  const { client, simulateLock } = require("../scripts/htlc-withdrawal.cjs");
  const { Wallet } = require("@anchor-lang/core");
  const ownerProgram = new Program(idl, new AnchorProvider(connection, new Wallet(holder), provider.opts));
  const localRecord = {
    owner: String(holder.publicKey), program: String(program.programId), amountBaseUnits: "100",
    secret: Buffer.from(preimage).toString("hex"), secretHash: Buffer.from(hash).toString("hex"),
    claimKey: Buffer.from(withdrawalTerms.claimKey).toString("hex"),
    claimAddress: "msAW5g5joj5tKCfN5HooBtjGqewWjNAijZ",
    t1: withdrawalTerms.t1.toNumber(), t2: withdrawalTerms.t2.toNumber(),
  };
  const user = client(ownerProgram, localRecord);
  assert.ok(user.swap.equals(lockedAccounts.swap) && user.ownerTokens.equals(tokenAccount));
  await simulateLock(ownerProgram, user, localRecord, configured.validators);
  assert.equal(await connection.getAccountInfo(user.swap, "confirmed"), null);
  const lockSignature = await user.lock().rpc();
  assert.equal((await connection.confirmTransaction(lockSignature, "finalized")).value.err, null);
  const pending = await readWithdrawal();
  assert.ok(pending.outcome.pending && pending.owner.equals(holder.publicKey));
  assert.equal(pending.validatorVersion.toString(), configured.version.toString());
  assert.deepEqual(pending.terms.claimKey, withdrawalTerms.claimKey);
  const { readEscrow } = require("../scripts/withdrawal-inspect.cjs");
  const inspected = await readEscrow(connection, lockedAccounts.swap);
  assert.equal(inspected.amountBaseUnits, "100");
  assert.equal(inspected.secretHash, Buffer.from(hash).toString("hex"));
  assert.equal((await getAccount(connection, lockedAccounts.vault, "confirmed")).amount, 100n);
  await assert.rejects(refund(), /WithdrawalWindow/);
  await assertSupplyAndBalance(supply, supply - 100n);
  await advanceClock(withdrawalTerms.t1.toNumber() + 60);
  const refundSignature = await user.refund().rpc();
  assert.equal((await connection.confirmTransaction(refundSignature, "finalized")).value.err, null);
  assert.ok((await readWithdrawal()).outcome.refunded);
  await assert.rejects(readEscrow(connection, lockedAccounts.swap), /pending withdrawal/);
  assert.equal(await connection.getAccountInfo(lockedAccounts.vault, "confirmed"), null);
  await assertSupplyAndBalance(supply);
  await assert.rejects(lock({ ...withdrawalTerms, t2: withdrawalTerms.t2.addn(86400),
    t1: withdrawalTerms.t1.addn(86400) }), /already in use/i);
  console.log("HTLC withdrawal lock and unfunded refund passed");
  console.log("Withdrawal client simulation, lock and refund passed");

  const withdrawalSecret = await createHtlcSecret();
  const fresh = { ...withdrawalTerms, secretHash: [...withdrawalSecret.hash],
    t2: withdrawalTerms.t2.addn(86400), t1: withdrawalTerms.t1.addn(86400) };
  const second = withdrawalAccounts(fresh);
  const relay = Keypair.generate();
  const { submitSettlement } = require("../scripts/withdrawal-settle.cjs");
  const settleSwap = (accounts, bytes, signer = relay) =>
    submitSettlement(program, accounts.swap, holder.publicKey, Buffer.from(bytes), signer);
  const signature = await lock(fresh);
  assert.equal((await connection.confirmTransaction(signature, "finalized")).value.err, null);
  const state = await readEscrow(connection, second.swap);
  // The program uses the pilot's Devnet domain even on isolated Surfpool.
  state.deployment.genesis = proposal(2).subarray(44, 76);
  const { withdrawalPayload } = require("../scripts/withdrawal-inspect.cjs");
  const { bindFunding, castVote, currentVotes } = require("../scripts/withdrawal-bind.cjs");
  const messageFor = byte => withdrawalPayload(state, second.swap.toBuffer(), "ab".repeat(32),
    { index: 1, commitment: Buffer.alloc(32, byte) });
  const publication = require("../scripts/withdrawal-public.cjs");
  const { chunkAddress, proposalIdentity } = require("../scripts/coordination.cjs");
  // Synthetic wire bytes exercise the Solana transport across a chunk boundary.
  const { reserveInput } = require("../scripts/coordination.cjs");
  const inputsFor = tags => tags.map(tag => ({ txid: Buffer.alloc(32, tag).toString("hex"), vout: 0 }));
  function wireFor(tags) {
    const bytes = Buffer.alloc(514);
    bytes.writeUInt32LE(2);
    bytes[8] = tags.length;
    tags.forEach((tag, i) => bytes.fill(tag, 9 + i * 41, 41 + i * 41));
    return bytes;
  }
  const wire = wireFor([1]);
  const candidate = withdrawalPayload(state, second.swap.toBuffer(), "ab".repeat(32),
    { index: 1, commitment: Buffer.from(hashSecret(wire)) });
  await assert.rejects(publication.publish(program, relay, candidate, wire, "confirmed"), /Unauthorized/);
  const bad = messageFor(3);
  const draft = proposalIdentity(bad, 2, 1n, second.swap);
  const upload = publication.addresses(program, second.swap, validators[1]);
  const draftAccounts = { payer: admin, proposal: draft.proposal, systemProgram: SystemProgram.programId };
  await program.methods.beginWithdrawalProposal([...draft.digest], [...bad.subarray(376, 408)],
    1, [...bad.subarray(412)], 1).accountsStrict({ ...draftAccounts, ...upload })
    .signers([attesters[1]]).rpc();
  const badChunk = chunkAddress(draft.proposal, 0);
  const sealDraft = () => program.methods.sealWithdrawalProposal().accountsStrict({
    bridge, validatorSet: upload.validatorSet, funding: upload.funding, swap: second.swap,
    proposer: validators[1], proposal: draft.proposal,
  }).remainingAccounts([{ pubkey: badChunk, isWritable: false, isSigner: false }])
    .signers([attesters[1]]).rpc();
  await assert.rejects(sealDraft(), /InvalidUpload/);
  await program.methods.writeWithdrawalChunk(0, Buffer.from([9])).accountsStrict({
    ...draftAccounts, chunk: badChunk, proposer: validators[1],
  }).signers([attesters[1]]).rpc();
  await assert.rejects(sealDraft(), /InvalidUpload/);
  await assert.rejects(publication.download(program, second.swap, draft.proposal, "confirmed"), /sealed/);
  await assert.rejects(castVote(program, attesters[0], bad, "confirmed"), /InvalidUpload/);
  await publication.discard(program, attesters[1], draft.proposal, "confirmed");
  assert.deepEqual(await connection.getMultipleAccountsInfo([draft.proposal, upload.slot, badChunk],
    "confirmed"), [null, null, null]);
  const published = await publication.publish(program, attesters[0], candidate, wire);
  const reader = new Program(idl, { connection });
  const remote = await publication.download(reader, second.swap, published);
  assert.deepEqual(remote.proposal, { swap: String(second.swap), unsignedHex: wire.toString("hex") });
  assert.deepEqual(remote.message, candidate);
  assert.ok((await publication.publish(program, attesters[0], candidate, wire, "confirmed")).equals(published));
  await assert.rejects(program.methods.discardWithdrawalChunk().accountsStrict({
    caller: attesters[0].publicKey, payer: admin, proposal: published, chunk: chunkAddress(published, 0),
  }).signers([attesters[0]]).rpc(), /InvalidUpload/);
  assert.equal(await connection.getAccountInfo(fundingPda(second.swap), "confirmed"), null);
  console.log("Public withdrawal proposal sealed, retrieved and verified before binding");
  const votes = message => attesters.slice(0, 2).map(key => approve(key, message));
  const voteFor = (key, message) => castVote(program, key, message, "confirmed");
  const bind = (message, tags, pair = validators.slice(0, 2)) =>
    bindFunding(program, message, wireFor(tags).length, inputsFor(tags), pair, "confirmed");
  const offer = async (snapshot, accounts, tags, signer) => {
    const raw = wireFor(tags);
    const message = withdrawalPayload(snapshot, accounts.swap.toBuffer(), "ab".repeat(32),
      { index: 1, commitment: Buffer.from(hashSecret(raw)) });
    await publication.publish(program, signer, message, raw, "confirmed");
    return message;
  };
  const competing = await offer(state, second, [2], attesters[1]);
  await assert.rejects(settleSwap(second, withdrawalSecret.preimage), /AccountNotInitialized/);
  await assert.rejects(voteFor(relay, candidate), /Unauthorized/);
  // The transaction signer alone cannot authorize another digest.
  const candidateId = proposalIdentity(candidate, 2, 1n, second.swap);
  await assert.rejects(program.methods.approveWithdrawalFunding().accountsStrict({
    payer: admin, bridge, validatorSet, swap: second.swap, proposal: published,
    validator: validators[0], funding: fundingPda(second.swap), vote: candidateId.vote(validators[0]),
    instructions: SYSVAR_INSTRUCTIONS_PUBKEY, systemProgram: SystemProgram.programId,
  }).preInstructions([approve(attesters[0], competing)]).signers([attesters[0]]).rpc(), /InvalidQuorum/);
  await castVote(program, attesters[0], candidate, "finalized");
  await voteFor(attesters[0], candidate);
  assert.deepEqual((await currentVotes(reader, candidate, validators, "confirmed")).matching,
    [String(validators[0])]);
  await assert.rejects(bind(candidate, [1], [validators[0], validators[0]]), /InvalidQuorum/);
  await voteFor(attesters[1], competing);
  await assert.rejects(bind(candidate, [1]), /InvalidQuorum/);
  assert.equal(await connection.getAccountInfo(fundingPda(second.swap), "confirmed"), null);
  await voteFor(attesters[1], candidate);
  const tally = await currentVotes(reader, candidate, validators, "confirmed");
  assert.deepEqual(tally.matching, validators.slice(0, 2).map(String));
  assert.deepEqual(tally.other, []);
  await assert.rejects(bind(candidate, [2]), /InvalidUpload/);
  const { upload: contribute, collect } = require("../scripts/withdrawal-contribute.cjs");
  const fixture = require("./reserve-fixture.cjs").reserveFixture(wire);
  const publishPartial = (key, bytes, target = published) =>
    contribute(program, key, second.swap, target, bytes, "confirmed");
  const partialA = fixture.partial(0);
  await assert.rejects(publishPartial(attesters[0], partialA), /AccountNotInitialized/);
  const race = await Promise.allSettled([bind(candidate, [1]), bind(competing, [2])]);
  if (race[0].status === "rejected") throw race[0].reason;
  assert.equal(race[1].status, "rejected");
  await connection.confirmTransaction(race[0].value, "finalized");
  await assert.rejects(publishPartial(relay, partialA), /Unauthorized/);
  await assert.rejects(publishPartial(attesters[0], partialA,
    proposalIdentity(competing, 2, 1n, second.swap).proposal), /InvalidUpload/);
  // Simulate interruption after the first chunk. Resume from the public bitmap.
  const { reserveSignature } = require("../scripts/coordination.cjs");
  const parent = reserveSignature(published, validators[0]);
  const paid = { payer: admin, bridge, swap: second.swap, proposal: published,
    validator: validators[0], contribution: parent, systemProgram: SystemProgram.programId };
  await program.methods.beginReserveSignature(hashSecret(partialA), partialA.length)
    .accountsStrict({ ...paid, validatorSet, funding: fundingPda(second.swap) })
    .signers([attesters[0]]).rpc();
  await program.methods.writeReserveChunk(0, partialA.subarray(0, 512))
    .accountsStrict({ ...paid, chunk: chunkAddress(parent, 0) }).signers([attesters[0]]).rpc();
  const contribution = await publishPartial(attesters[0], partialA);
  assert.ok((await publishPartial(attesters[0], partialA)).equals(contribution));
  await assert.rejects(publishPartial(attesters[0], fixture.partial(1)), /Conflicting sealed/);
  // A dishonest operator republishes the first signature in its own slot.
  await publishPartial(attesters[1], partialA);
  const contributions = () => collect(reader, published, validators, wire, fixture.redeem, "confirmed");
  assert.deepEqual(await contributions(), { valid: [String(validators[0])], rejected: [String(validators[1])] });
  await publishPartial(attesters[2], fixture.partial(2));
  assert.deepEqual(await contributions(), {
    valid: [String(validators[0]), String(validators[2])], rejected: [String(validators[1])],
  });
  console.log("Public Gridcoin reserve contributions verified for two distinct signers");
  const winner = candidate;
  const recorded = await program.account.withdrawalFunding.fetch(fundingPda(second.swap), "confirmed");
  assert.ok(recorded.swap.equals(second.swap));
  assert.deepEqual(recorded.digest, hashSecret(winner));
  assert.deepEqual(recorded.commitment, [...winner.subarray(412)]);
  const lockAddress = tag => reserveInput(inputsFor([tag])[0].txid, 0);
  // Remaining accounts need not appear as typed accounts in the Anchor IDL.
  const reserved = await connection.getAccountInfo(lockAddress(1), "confirmed");
  assert.ok(reserved.owner.equals(program.programId));
  assert.equal(reserved.data.length, 109);
  assert.equal(reserved.data[8], 1);
  assert.deepEqual(reserved.data.subarray(77), fundingPda(second.swap).toBuffer());
  assert.equal(await connection.getAccountInfo(lockAddress(2), "confirmed"), null);
  await assert.rejects(voteFor(attesters[2], competing), /FundingAuthorized/);
  await assert.rejects(bind(competing, [2]), /already in use/i);
  await assert.rejects(settleSwap(second, Buffer.alloc(32)), /InvalidPreimage/);
  const { recoveryPayload, submitRecovery } = require("../scripts/withdrawal-recover.cjs");
  const recoveries = [];
  const recover = (payload, approvals = votes(payload)) =>
    submitRecovery(program, payload, tokenAccount, approvals, holder);
  // A valid preimage must no longer settle a recovered withdrawal.
  for (const length of [31, 33, 32]) {
    const bytes = Buffer.alloc(length, 9);
    const recoveryTerms = { ...fresh, secretHash: hashSecret(bytes) };
    const accounts = withdrawalAccounts(recoveryTerms);
    const lockedSignature = await lock(recoveryTerms);
    await connection.confirmTransaction(lockedSignature, "finalized");
    const termsState = await readEscrow(connection, accounts.swap);
    termsState.deployment.genesis = state.deployment.genesis;
    const tags = length === 32 ? [length] : [length, 42];
    const message = await offer(termsState, accounts, tags, attesters[0]);
    for (const key of attesters.slice(0, 2)) await voteFor(key, message);
    recoveries.push({ accounts, bytes, termsState, message, tags });
  }
  // Two fully approved swaps race for the same second input. The losing
  // transaction must leave even its first (uncontested) input available.
  const attempts = await Promise.allSettled(recoveries.slice(0, 2).map(r => bind(r.message, r.tags)));
  assert.equal(attempts.filter(r => r.status === "fulfilled").length, 1);
  const failed = recoveries[attempts.findIndex(r => r.status === "rejected")];
  await assert.rejects(bind(failed.message, failed.tags), /ReserveInputLocked/);
  assert.deepEqual(await connection.getMultipleAccountsInfo(
    [fundingPda(failed.accounts.swap), lockAddress(failed.tags[0])], "confirmed"), [null, null]);
  failed.tags = [failed.tags[0]];
  failed.message = await offer(failed.termsState, failed.accounts, failed.tags, attesters[1]);
  for (const key of attesters.slice(0, 2)) await voteFor(key, failed.message);
  await bind(failed.message, failed.tags);
  await bind(recoveries[2].message, recoveries[2].tags);
  for (const record of recoveries) {
    const { accounts, bytes, message } = record;
    if (bytes.length !== 32) await assert.rejects(settleSwap(accounts, bytes), /InvalidPreimage/);
    record.payload = recoveryPayload(message, bytes.length === 31 ? "11".repeat(32) : null, "22".repeat(32));
    assert.equal((await getAccount(connection, accounts.vault, "confirmed")).amount, 100n);
  }
  console.log("Asynchronous withdrawal votes and atomic reserve input locks passed");
  await assert.rejects(recover(recoveries[0].payload), /WithdrawalWindow/);
  await advanceClock(fresh.t1.toNumber() + 60);
  await assert.rejects(refund(second), /FundingAuthorized/);
  assert.equal((await getAccount(connection, second.vault, "confirmed")).amount, 100n);
  console.log("Withdrawal funding binding and conflicting proposal rejection passed");
  await assertSupplyAndBalance(supply, supply - 400n);
  const settlement = await settleSwap(second, withdrawalSecret.preimage);
  await connection.confirmTransaction(settlement, "finalized");
  const settledSwap = await program.account.withdrawalEscrow.fetch(second.swap, "finalized");
  assert.ok(settledSwap.outcome.settled);
  assert.equal(await connection.getAccountInfo(second.vault, "finalized"), null);
  await assertSupplyAndBalance(supply - 100n, supply - 400n);
  await assert.rejects(settleSwap(second, withdrawalSecret.preimage, Keypair.generate()));
  await assert.rejects(refund(second));
  await assertSupplyAndBalance(supply - 100n, supply - 400n);
  console.log("Permissionless HTLC withdrawal settlement and single burn passed");
  await assert.rejects(recover(recoveryPayload(winner, null, "33".repeat(32))));
  for (const { accounts, payload, bytes } of recoveries) {
    const [one, two] = votes(payload);
    const altered = Buffer.from(payload);
    altered[212] ^= 1;
    await assert.rejects(recover(payload, [one]), /InvalidQuorum/);
    await assert.rejects(recover(payload, [one, one]), /InvalidQuorum/);
    await assert.rejects(recover(payload, [votes(altered)[0], two]), /InvalidQuorum/);
    await assert.rejects(recover(altered), /InvalidQuorum/);
    const result = await recover(payload);
    assert.equal((await connection.confirmTransaction(result, "finalized")).value.err, null);
    assert.ok((await program.account.withdrawalEscrow.fetch(accounts.swap, "finalized")).outcome.refunded);
    assert.equal(await connection.getAccountInfo(accounts.vault, "finalized"), null);
    assert.ok(await connection.getAccountInfo(fundingPda(accounts.swap), "finalized"));
    await assert.rejects(recover(payload));
    if (bytes.length === 32) await assert.rejects(settleSwap(accounts, bytes));
  }
  await assertSupplyAndBalance(supply - 100n);
  console.log("Funded withdrawal recovery by refund and conflicting spend passed");
});
