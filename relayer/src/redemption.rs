use crate::{node, Result};
use postgres::Client;
use serde::{Deserialize, Serialize};
use std::{env, thread, time::Duration};

const POLL_INTERVAL: Duration = Duration::from_secs(15);
const MAX_RETRY_INTERVAL: Duration = Duration::from_secs(120);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Payout {
    txid: String,
    signed_hex: String,
}

#[derive(Deserialize)]
struct PreparedPayout {
    #[serde(flatten)]
    payout: Payout,
    outpoints: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Request<'a> {
    address: &'a str,
    owner: String,
    nonce: String,
    amount_base_units: String,
    gridcoin_address: String,
    mint: &'a str,
    fee_base_units: Option<String>,
    payout: Option<Payout>,
    payout_block_hash: Option<String>,
    minted_outpoints: Vec<String>,
    reserved_outpoints: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    txid: String,
    confirmations: i64,
    block_hash: Option<String>,
    signature: Option<String>,
}

pub fn process(
    db: &mut Client,
    reserve: &str,
    minimum: &str,
    mint: &str,
    address: &str,
) -> Result<()> {
    process_payout(db, reserve, minimum, mint, address, true)
}

pub fn process_queue(db: &mut Client, reserve: &str, minimum: &str, mint: &str) -> Result<()> {
    let rows = db.query(
        "SELECT w.withdrawal_address FROM wgrc.solana_withdrawals w
         WHERE w.status = 'pending'
           AND NOT EXISTS (SELECT 1 FROM wgrc.redemption_payouts p WHERE p.withdrawal_address = w.withdrawal_address)
           AND NOT EXISTS (SELECT 1 FROM wgrc.redemption_cancellations c WHERE c.withdrawal_address = w.withdrawal_address)
         ORDER BY w.first_observed_slot, w.withdrawal_address LIMIT 20", &[],
    )?;
    for row in rows {
        process(db, reserve, minimum, mint, row.get(0))?;
    }
    Ok(())
}

pub fn recover_cancellations(db: &mut Client, reserve: &str, minimum: &str, mint: &str) -> Result<()> {
    let rows = db.query(
        "SELECT withdrawal_address FROM wgrc.redemption_cancellations
         WHERE finalized_at IS NULL ORDER BY requested_at, withdrawal_address LIMIT 20", &[],
    )?;
    let mut failed = false;
    for row in rows {
        let address: &str = row.get(0);
        if let Err(error) = cancel(db, reserve, minimum, mint, address) {
            eprintln!("Cancellation recovery for {address}: {error}");
            failed = true;
        }
    }
    if failed { return Err("Some cancellations require retry or review.".into()); }
    Ok(())
}

pub fn cancel(db: &mut Client, reserve: &str, minimum: &str, mint: &str, address: &str) -> Result<()> {
    let mut transaction = db.transaction()?;
    transaction.query_one("SELECT pg_advisory_xact_lock(714033, 1)", &[])?;
    if transaction.query_opt(
        "SELECT 1 FROM wgrc.redemption_payouts WHERE withdrawal_address = $1", &[&address],
    )?.is_some() {
        return Err("Cannot cancel a withdrawal with a saved payout, even if broadcast is unconfirmed. Resume payout recovery.".into());
    }
    let row = transaction.query_opt(
        "SELECT owner_address, nonce::text, amount_base_units::text, gridcoin_address, status
         FROM wgrc.solana_withdrawals WHERE withdrawal_address = $1", &[&address],
    )?.ok_or("Withdrawal has not been discovered. Run watch-solana --once first.")?;
    if !matches!(row.get::<_, &str>(4), "pending" | "cancelled") {
        return Err("Only pending or already cancelled withdrawals can be cancelled.".into());
    }
    let request = Request {
        address, owner: row.get(0), nonce: row.get(1), amount_base_units: row.get(2),
        gridcoin_address: row.get(3), mint, fee_base_units: None, payout: None,
        payout_block_hash: None, minted_outpoints: Vec::new(), reserved_outpoints: Vec::new(),
    };
    transaction.execute(
        "INSERT INTO wgrc.redemption_cancellations (withdrawal_address) VALUES ($1)
         ON CONFLICT (withdrawal_address) DO NOTHING", &[&address],
    )?;
    transaction.commit()?;
    // Commit intent before a potentially ambiguous Solana submission. Never
    // remove it on failure: an in-flight cancellation may still finalize.
    let mut transaction = db.transaction()?;
    transaction.query_one("SELECT pg_advisory_xact_lock(714033, 1)", &[])?;
    let result: serde_json::Value = node("relayer/redeem-devnet.cjs",
        &["cancel", reserve, minimum, &serde_json::to_string(&request)?])?;
    let signature = result["signature"].as_str();
    transaction.execute(
        "UPDATE wgrc.redemption_cancellations SET finalized_at = COALESCE(finalized_at, now()),
         signature = COALESCE(signature, $2) WHERE withdrawal_address = $1",
        &[&address, &signature],
    )?;
    transaction.commit()?;
    println!("{result}");
    Ok(())
}

pub fn recover(
    connect: impl Fn() -> Result<Client>,
    reserve: &str,
    minimum: &str,
    mint: &str,
    once: bool,
) -> Result<()> {
    let mut retry_delay = POLL_INTERVAL;
    loop {
        let result = connect().and_then(|mut db| recover_open_payouts(&mut db, reserve, minimum, mint));
        if once {
            if !result? {
                eprintln!("No unfinished payout for the configured reserve.");
            }
            return Ok(());
        }
        match result {
            Ok(_) => {
                retry_delay = POLL_INTERVAL;
                thread::sleep(POLL_INTERVAL);
            }
            Err(error) => {
                eprintln!("Redemption recovery failed: {error}. Retrying in {} seconds.", retry_delay.as_secs());
                thread::sleep(retry_delay);
                retry_delay = (retry_delay * 2).min(MAX_RETRY_INTERVAL);
            }
        }
    }
}

fn recover_open_payouts(db: &mut Client, reserve: &str, minimum: &str, mint: &str) -> Result<bool> {
    let rows = db.query(
        "SELECT withdrawal_address FROM wgrc.redemption_payouts
         WHERE reserve_address = $1 AND settled_at IS NULL ORDER BY prepared_at, withdrawal_address",
        &[&reserve],
    )?;
    let mut failed = false;
    for row in &rows {
        let address: &str = row.get(0);
        if let Err(error) = process_payout(db, reserve, minimum, mint, address, false) {
            eprintln!("Withdrawal {address}: {error}");
            failed = true;
        }
    }
    if failed { return Err("Some payouts require retry or review.".into()); }
    Ok(!rows.is_empty())
}

fn process_payout(
    db: &mut Client,
    reserve: &str,
    minimum: &str,
    mint: &str,
    address: &str,
    prepare: bool,
) -> Result<()> {
    let mut transaction = db.transaction()?;
    transaction.query_one("SELECT pg_advisory_xact_lock(714033, 1)", &[])?;
    if transaction.query_opt(
        "SELECT 1 FROM wgrc.redemption_cancellations WHERE withdrawal_address = $1",
        &[&address],
    )?.is_some() {
        return Err("Cancellation requested. Resume cancel-redemption; payout is blocked.".into());
    }
    let row = transaction.query_opt(
        "SELECT w.owner_address, w.nonce::text, w.amount_base_units::text, w.gridcoin_address,
                w.status, p.reserve_address, p.txid, p.signed_hex
         FROM wgrc.solana_withdrawals AS w
         LEFT JOIN wgrc.redemption_payouts AS p USING (withdrawal_address)
         WHERE w.withdrawal_address = $1",
        &[&address],
    )?.ok_or("Withdrawal has not been discovered. Run watch-solana --once first.")?;
    let mut request = Request {
        address,
        owner: row.get(0),
        nonce: row.get(1),
        amount_base_units: row.get(2),
        gridcoin_address: row.get(3),
        mint,
        fee_base_units: None,
        payout: None,
        payout_block_hash: None,
        minted_outpoints: Vec::new(),
        reserved_outpoints: Vec::new(),
    };

    match row.get::<_, Option<String>>(5) {
        Some(saved_reserve) => {
            if saved_reserve != reserve {
                return Err("This payout was prepared with a different reserve address.".into());
            }
            request.payout = Some(Payout { txid: row.get(6), signed_hex: row.get(7) });
        }
        None => {
            if !prepare {
                return Err("Saved payout is missing. Reconcile before retrying.".into());
            }
            if row.get::<_, &str>(4) != "pending" {
                return Err("Only pending escrow withdrawals can start a payout.".into());
            }
            if let Some(open) = transaction.query_opt(
                "SELECT p.withdrawal_address FROM wgrc.redemption_payouts p
                 WHERE reserve_address = $1 AND settled_at IS NULL AND NOT EXISTS
                 (SELECT 1 FROM wgrc.redemption_inputs i WHERE i.withdrawal_address = p.withdrawal_address)
                 LIMIT 1",
                &[&reserve],
            )? {
                return Err(format!("Resume unfinished payout for {} first.", open.get::<_, &str>(0)).into());
            }
            let fee: u64 = env::var("WGRC_PAYOUT_FEE_BASE_UNITS")
                .unwrap_or_else(|_| "100000".into())
                .parse()
                .map_err(|_| "Expected WGRC_PAYOUT_FEE_BASE_UNITS to be a positive integer.")?;
            if fee == 0 {
                return Err("Payout fee must be positive.".into());
            }
            let fee = fee.to_string();
            request.fee_base_units = Some(fee.clone());
            // Only committed finalized mints may release deposit outputs for
            // spending. The Node helper also checks transactions not yet seen
            // by the watcher, so discovery lag cannot expose fresh deposits.
            request.minted_outpoints = transaction.query(
                "SELECT txid || ':' || vout::text FROM wgrc.deposits
                 WHERE reserve_address = $1 AND finalized_at IS NOT NULL",
                &[&reserve],
            )?.iter().map(|row| row.get::<_, String>(0)).collect();
            request.reserved_outpoints = transaction.query(
                "SELECT i.outpoint FROM wgrc.redemption_inputs i JOIN wgrc.redemption_payouts p
                 USING (withdrawal_address) WHERE p.reserve_address = $1 AND p.settled_at IS NULL",
                &[&reserve],
            )?.iter().map(|row| row.get(0)).collect();
            let PreparedPayout { payout, outpoints } = node(
                "relayer/redeem-devnet.cjs",
                &["prepare", reserve, minimum, &serde_json::to_string(&request)?],
            )?;
            if outpoints.is_empty() { return Err("Prepared payout has no inputs.".into()); }
            transaction.execute(
                "INSERT INTO wgrc.redemption_payouts
                    (withdrawal_address, reserve_address, txid, signed_hex, fee_base_units)
                 VALUES ($1, $2, $3, $4, $5::text::numeric)",
                &[&address, &reserve, &payout.txid, &payout.signed_hex, &fee],
            )?;
            for outpoint in outpoints {
                transaction.execute(
                    "INSERT INTO wgrc.redemption_inputs (outpoint, withdrawal_address) VALUES ($1, $2)",
                    &[&outpoint, &address],
                )?;
            }
            request.payout = Some(payout);
        }
    }
    // The signed payout must survive an interrupted broadcast or Solana submission.
    transaction.commit()?;

    let mut transaction = db.transaction()?;
    let row = transaction.query_one(
        "SELECT payout_block_hash, settlement_signature
         FROM wgrc.redemption_payouts WHERE withdrawal_address = $1 FOR UPDATE",
        &[&address],
    )?;
    request.payout_block_hash = row.get(0);
    let mut signature: Option<String> = row.get(1);
    let progress: Progress = node(
        "relayer/redeem-devnet.cjs",
        &["advance", reserve, minimum, &serde_json::to_string(&request)?],
    )?;
    let status = if let Some(block_hash) = &progress.block_hash {
        signature = signature.or(progress.signature);
        transaction.execute(
            "UPDATE wgrc.redemption_payouts
             SET payout_block_hash = $2, settlement_signature = $3,
                 settled_at = COALESCE(settled_at, now())
             WHERE withdrawal_address = $1",
            &[&address, &block_hash, &signature],
        )?;
        "settled"
    } else {
        "awaiting_confirmations"
    };
    transaction.commit()?;
    println!("{}", serde_json::json!({
        "withdrawalAddress": address,
        "txid": progress.txid,
        "confirmations": progress.confirmations,
        "status": status,
        "settlementSignature": signature
    }));
    Ok(())
}
