//! Phase 7.5.1 wire layouts. See docs/coordination.md for seed order and lifecycle.
use anchor_lang::prelude::*;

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

#[cfg(test)]
mod tests {
    use super::*;
    use anchor_lang::Discriminator;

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
