//! Phase 7.5.1 wire layouts. See docs/coordination.md for seed order and lifecycle.
use anchor_lang::prelude::*;
use anchor_lang::system_program;
use crate::{BridgeError, quorum};

pub const VERSION: u8 = 1;
pub const CHUNK_BYTES: usize = 512;
pub const MAX_CHUNKS: usize = 8;
pub const DEPOSIT: &[u8] = b"deposit_v1";
pub const WITHDRAWAL: &[u8] = b"withdrawal_v1";
pub const RECOVERY: &[u8] = b"recovery_v1";
pub const VOTE: &[u8] = b"vote_v1";
pub const RECOVER_VOTE: &[u8] = b"recover_vote_v1";
pub const INPUT: &[u8] = b"input_v1";
pub const SIGNATURE: &[u8] = b"signature_v1";
pub const CHUNK: &[u8] = b"chunk_v1";

#[account]
#[derive(InitSpace)]
pub struct DepositProposal {
    pub version: u8,
    pub payer: Pubkey,
    pub payload: [u8; 412],
    pub proof: [u8; 64],
}

#[account]
#[derive(InitSpace)]
pub struct WithdrawalProposal {
    pub version: u8,
    pub payer: Pubkey,
    pub proposer: Pubkey,
    pub payload: [u8; 444],
    pub created_at: i64,
    pub length: u16,
    pub received: u8,
    pub sealed: bool,
}

impl WithdrawalProposal {
    pub fn vote_context(&self) -> [u8; 32] {
        solana_sha256_hasher::hash(&self.payload[..180]).to_bytes()
    }

    pub fn check_vote_target(&self, swap: Pubkey, validator_version: u64) -> Result<()> {
        require!(self.version == VERSION && self.sealed && self.payload[246..278] == swap.to_bytes()
            && self.payload[172..180] == validator_version.to_le_bytes(), BridgeError::InvalidUpload);
        self.check_window()
    }

    fn expired(&self) -> Result<bool> {
        let now = Clock::get()?.unix_timestamp;
        // Only the program constructs the fixed action-2 payload.
        let t1 = i64::from_le_bytes(self.payload[230..238].try_into().unwrap());
        let t2 = i64::from_le_bytes(self.payload[238..246].try_into().unwrap());
        Ok(t1.saturating_sub(now) < 36_000 || t2.saturating_sub(now) < 14_400)
    }

    pub fn check_window(&self) -> Result<()> {
        require!(!self.expired()?, crate::BridgeError::WithdrawalWindow);
        Ok(())
    }

    pub fn check_discard(&self, caller: Pubkey) -> Result<()> {
        require!(!self.sealed && (caller == self.proposer || self.expired()?),
            crate::BridgeError::InvalidUpload);
        Ok(())
    }
}

#[account]
#[derive(InitSpace)]
pub struct RecoveryProposal {
    pub version: u8,
    pub payer: Pubkey,
    pub payload: [u8; 309],
}

#[account]
#[derive(InitSpace)]
pub struct ProposalApproval {
    pub version: u8,
    pub payer: Pubkey,
    pub proposal: Pubkey,
    pub validator: Pubkey,
    pub signature: [u8; 64],
}

#[account]
#[derive(InitSpace)]
pub struct RecoveryApproval {
    pub version: u8,
    pub payer: Pubkey,
    pub proposal: Pubkey,
    pub validator: Pubkey,
    pub signature: [u8; 64],
}

#[account]
#[derive(InitSpace)]
pub struct ReserveInput {
    pub version: u8,
    pub payer: Pubkey,
    pub txid: [u8; 32],
    pub vout: u32,
    pub funding: Pubkey,
}

#[account]
#[derive(InitSpace)]
pub struct ReserveSignature {
    pub version: u8,
    pub payer: Pubkey,
    pub proposal: Pubkey,
    pub validator: Pubkey,
    pub commitment: [u8; 32],
    pub length: u16,
    pub received: u8,
    pub sealed: bool,
}

#[account]
#[derive(InitSpace)]
pub struct CoordinationChunk {
    pub version: u8,
    pub payer: Pubkey,
    pub parent: Pubkey,
    pub index: u8,
    pub data: [u8; 512],
}

// Gridcoin v2 starts with version and timestamp, then CompactSize vin count.
// The 4096-byte signed limit implies at most 13 inputs, so count is one byte.
pub fn reserve_outpoints(raw: &[u8]) -> Result<Vec<([u8; 32], u32)>> {
    require!(raw.len() >= 9 && raw[..4] == 2u32.to_le_bytes(), BridgeError::InvalidUpload);
    let count = usize::from(raw[8]);
    require!(count > 0 && raw.len() >= 9 + 41 * count + 1
        && raw.len() + 260 * count <= CHUNK_BYTES * MAX_CHUNKS, BridgeError::InvalidUpload);
    let mut inputs = Vec::with_capacity(count);
    for entry in raw[9..].chunks_exact(41).take(count) {
        let mut txid: [u8; 32] = entry[..32].try_into().unwrap();
        txid.reverse();
        let vout = u32::from_le_bytes(entry[32..36].try_into().unwrap());
        require!(entry[36] == 0 && vout != u32::MAX && !inputs.contains(&(txid, vout)),
            BridgeError::InvalidUpload);
        inputs.push((txid, vout));
    }
    Ok(inputs)
}

pub fn lock_input<'info>(
    payer: &AccountInfo<'info>, target: &AccountInfo<'info>, funding: Pubkey,
    txid: [u8; 32], vout: u32, rent: u64,
) -> Result<()> {
    let index = vout.to_le_bytes();
    let (address, bump) = Pubkey::find_program_address(
        &[INPUT, &quorum::GRIDCOIN, &txid, &index], &crate::ID);
    require_keys_eq!(target.key(), address, BridgeError::InvalidUpload);
    require!(target.is_writable && target.data_is_empty() && *target.owner == system_program::ID,
        BridgeError::ReserveInputLocked);
    // Accept pre-funded PDAs. A lamport transfer must not block a reservation.
    let seeds: &[&[u8]] = &[INPUT, &quorum::GRIDCOIN, &txid, &index, &[bump]];
    let top_up = rent.saturating_sub(target.lamports());
    if top_up > 0 {
        system_program::transfer(CpiContext::new(system_program::ID,
            system_program::Transfer { from: payer.clone(), to: target.clone() }), top_up)?;
    }
    system_program::allocate(CpiContext::new(system_program::ID,
        system_program::Allocate { account_to_allocate: target.clone() }).with_signer(&[seeds]),
        (8 + ReserveInput::INIT_SPACE) as u64)?;
    system_program::assign(CpiContext::new(system_program::ID,
        system_program::Assign { account_to_assign: target.clone() }).with_signer(&[seeds]), &crate::ID)?;
    let lock = ReserveInput { version: VERSION, payer: payer.key(), txid, vout, funding };
    lock.try_serialize(&mut &mut target.try_borrow_mut_data()?[..])
}

#[cfg(test)]
mod tests {
    use super::*;
    use anchor_lang::Discriminator;

    #[test]
    fn wire_inputs_require_unique_unsigned_outpoints() {
        let mut raw = [0u8; 92];
        raw[0] = 2;
        raw[8] = 2;
        raw[9] = 5;
        raw[41] = 1;
        raw[50] = 5;
        raw[82] = 2;
        let mut txid = [0; 32];
        txid[31] = 5;
        assert_eq!(reserve_outpoints(&raw).unwrap(), vec![(txid, 1), (txid, 2)]);
        assert!(reserve_outpoints(&raw[..90]).is_err());
        raw[82] = 1;
        assert!(reserve_outpoints(&raw).is_err());
        raw[82] = 2;
        raw[45] = 1;
        assert!(reserve_outpoints(&raw).is_err());
        raw[45] = 0;
        raw[8] = 0;
        assert!(reserve_outpoints(&raw).is_err());
    }

    #[test]
    fn reserve_input_matches_client() {
        let (address, _) = Pubkey::find_program_address(
            &[INPUT, &crate::quorum::GRIDCOIN, &[4; 32], &1u32.to_le_bytes()],
            &crate::ID,
        );
        assert_eq!(address.to_string(), "3q3xD5eSfXjRJ8LzLaUhxKiP6QXphDti4xz7zvHVLwjz");
    }

    #[test]
    fn allocation_includes_discriminator() {
        macro_rules! check {
            ($account:ty, $size:literal) => {
                assert_eq!(<$account>::DISCRIMINATOR.len() + <$account>::INIT_SPACE, $size);
            };
        }
        check!(DepositProposal, 517);
        check!(WithdrawalProposal, 529);
        check!(RecoveryProposal, 350);
        check!(ProposalApproval, 169);
        check!(RecoveryApproval, 169);
        check!(ReserveInput, 109);
        check!(ReserveSignature, 141);
        check!(CoordinationChunk, 586);
    }
}
