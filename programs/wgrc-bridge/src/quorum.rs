use super::*;
use hex_literal::hex;
use solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};

pub(super) const GRIDCOIN: [u8; 32] = hex!("00006e037d7b84104208ecf2a8638d23149d712ea810da604ee2f2cb39bae713");
pub(super) const DEVNET: [u8; 32] = hex!("ce59db5080fc2c6d3bcf7ca90712d3c2e5e6c28f27f0dfbb9953bdb0894c03ab");
const ED25519: Pubkey = Pubkey::from_str_const("Ed25519SigVerify111111111111111111111111111");

// One inline web3.js signature. Offsets for signature, key, message are
// 48, 16, 112. All three instruction indices must point to self (0xffff).
const HEADER: [u8; 16] = hex!("01003000ffff1000ffff70002000ffff");

// The transaction also requires the validator as a signer, so a previously
// published detached signature cannot be replayed to replace its current vote.
pub(super) fn vote_signature(
    instructions: &AccountInfo<'_>, validator: Pubkey, digest: [u8; 32],
) -> Result<[u8; 64]> {
    let current = usize::from(load_current_index_checked(instructions)?);
    require!(current > 0, BridgeError::InvalidQuorum);
    let ix = load_instruction_at_checked(current - 1, instructions)?;
    let data = ix.data;
    require!(ix.program_id == ED25519 && ix.accounts.is_empty() && data.len() == 144
        && data[..16] == HEADER && data[16..48] == validator.to_bytes()
        && data[112..] == digest, BridgeError::InvalidQuorum);
    Ok(data[48..112].try_into().unwrap())
}

pub(super) fn verify(
    set: &ValidatorSet,
    mint: Pubkey,
    instructions: &AccountInfo<'_>,
    payload: &[u8],
) -> Result<()> {
    // Exact v1 layouts in docs/swap-approvals.md. Check length before slicing.
    require!(
        matches!((payload.get(11).copied(), payload.len()), (Some(1), 412) | (Some(2), 444) | (Some(3), 309))
            && &payload[..11] == b"wGRC-swap\x01\x00"
            && payload[12..44] == GRIDCOIN
            && payload[44..76] == DEVNET
            && payload[76..108] == crate::ID.to_bytes()
            && payload[108..140] == set.bridge.to_bytes()
            && payload[140..172] == mint.to_bytes()
            && payload[172..180] == set.version.to_le_bytes(),
        BridgeError::InvalidApprovalContext
    );
    let digest = solana_sha256_hasher::hash(payload).to_bytes();
    let current = usize::from(load_current_index_checked(instructions)?);
    require!(current >= 2 && set.threshold == 2, BridgeError::InvalidQuorum);
    let mut previous = None;
    for index in current - 2..current {
        // The runtime has already verified each preceding precompile.
        let ix = load_instruction_at_checked(index, instructions)?;
        let data = ix.data;
        require!(
            ix.program_id == ED25519 && ix.accounts.is_empty()
                && data.len() == 144 && data[..16] == HEADER && data[112..] == digest,
            BridgeError::InvalidQuorum
        );
        let mut key = [0u8; 32];
        key.copy_from_slice(&data[16..48]);
        let signer = Pubkey::new_from_array(key);
        require!(
            set.validators.contains(&signer) && previous != Some(signer),
            BridgeError::InvalidQuorum
        );
        previous = Some(signer);
    }
    Ok(())
}
