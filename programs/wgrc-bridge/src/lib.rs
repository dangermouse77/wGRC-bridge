use anchor_lang::prelude::*;
use anchor_spl::metadata::{
    self, mpl_token_metadata::types::DataV2, CreateMetadataAccountsV3, Metadata,
};
use anchor_spl::token::{self, Burn, Mint, MintTo, Token, TokenAccount, Transfer};

// Replace this development address with the deployment keypair's public key.
declare_id!("AvqkRykFXfx31fDYnJq7kPkNpgiMA6LbknavHMvjz3Zy");

const WGRC_DECIMALS: u8 = 8;
const INITIAL_MAX_SUPPLY: u64 = 2_000_000 * 100_000_000;
const MAX_GRIDCOIN_ADDRESS_LEN: usize = 35;
mod quorum;
pub mod coordination;
const WITHDRAWAL_REFUND_KEY: [u8; 33] = hex_literal::hex!("03affd5aa2208d830b72eb54f2bbbeeef7e87153ea05e035721f2722bb67bbac29");

use coordination::{CoordinationChunk, ProposalApproval, ReserveInput, ReserveSignature, WithdrawalProposal};

fn funding_payload(
    swap: &Account<WithdrawalEscrow>, bridge: Pubkey, mint: Pubkey,
    script_hash: [u8; 32], vout: u32, commitment: [u8; 32],
) -> Result<Vec<u8>> {
    let t = &swap.terms;
    let now = Clock::get()?.unix_timestamp;
    require!(t.t2.saturating_sub(now) >= 14_400 && t.t1.saturating_sub(now) >= 36_000,
        BridgeError::WithdrawalWindow);
    require!(script_hash != [0; 32] && commitment != [0; 32] && vout <= 1,
        BridgeError::InvalidWithdrawalTerms);
    // Action 2, zero pilot fee. Only the Gridcoin commitments and index
    // come from the coordinator. All other terms come from the locked swap.
    let mut bytes = Vec::with_capacity(444);
    bytes.extend_from_slice(b"wGRC-swap\x01\x00\x02");
    bytes.extend_from_slice(&quorum::GRIDCOIN);
    bytes.extend_from_slice(&quorum::DEVNET);
    bytes.extend_from_slice(crate::ID.as_ref());
    bytes.extend_from_slice(bridge.as_ref());
    bytes.extend_from_slice(mint.as_ref());
    bytes.extend_from_slice(&swap.validator_version.to_le_bytes());
    bytes.extend_from_slice(&t.secret_hash);
    bytes.extend_from_slice(&t.amount.to_le_bytes());
    bytes.extend_from_slice(&t.amount.to_le_bytes());
    bytes.extend_from_slice(&0u16.to_le_bytes());
    bytes.extend_from_slice(&t.t1.to_le_bytes());
    bytes.extend_from_slice(&t.t2.to_le_bytes());
    bytes.extend_from_slice(swap.key().as_ref());
    bytes.extend_from_slice(swap.owner.as_ref());
    bytes.extend_from_slice(&t.claim_key);
    bytes.extend_from_slice(&WITHDRAWAL_REFUND_KEY);
    bytes.extend_from_slice(&script_hash);
    bytes.extend_from_slice(&vout.to_le_bytes());
    bytes.extend_from_slice(&commitment);
    Ok(bytes)
}

fn proposal_bytes(p: &Account<WithdrawalProposal>, chunks: &[AccountInfo]) -> Result<Vec<u8>> {
    upload_bytes(p.key(), p.length, p.received, &p.payload[412..], chunks)
}

fn upload_bytes(parent: Pubkey, length: u16, received: u8, commitment: &[u8], chunks: &[AccountInfo]) -> Result<Vec<u8>> {
    let length = usize::from(length);
    let count = length.div_ceil(coordination::CHUNK_BYTES);
    require!(count == chunks.len()
        && u16::from(received) == (1u16 << count) - 1, BridgeError::InvalidUpload);
    let mut raw = Vec::with_capacity(length);
    for (i, info) in chunks.iter().enumerate() {
        let expected = Pubkey::find_program_address(
            &[coordination::CHUNK, parent.as_ref(), &[i as u8]], &crate::ID).0;
        require_keys_eq!(info.key(), expected, BridgeError::InvalidUpload);
        require_keys_eq!(*info.owner, crate::ID, BridgeError::InvalidUpload);
        let chunk = CoordinationChunk::try_deserialize(&mut &info.try_borrow_data()?[..])?;
        require!(chunk.parent == parent && chunk.index as usize == i
            && chunk.version == coordination::VERSION, BridgeError::InvalidUpload);
        let size = (length - raw.len()).min(coordination::CHUNK_BYTES);
        require!(chunk.data[size..].iter().all(|b| *b == 0), BridgeError::InvalidUpload);
        raw.extend_from_slice(&chunk.data[..size]);
    }
    require!(solana_sha256_hasher::hash(&raw).to_bytes()[..] == *commitment,
        BridgeError::InvalidUpload);
    Ok(raw)
}

#[program]
pub mod wgrc_bridge {
    use super::*;

    /// Read-only check. HTLC handlers must check their own canonical terms
    /// with the same verifier before changing escrow state.
    pub fn verify_swap_approvals(ctx: Context<VerifySwapApprovals>, payload: Vec<u8>) -> Result<()> {
        quorum::verify(
            &ctx.accounts.validator_set,
            ctx.accounts.mint.key(),
            &ctx.accounts.instructions.to_account_info(),
            &payload,
        )
    }

    pub fn initialize(ctx: Context<Initialize>, mint_operator: Pubkey) -> Result<()> {
        require!(mint_operator != Pubkey::default(), BridgeError::InvalidAuthority);
        ctx.accounts.bridge.set_inner(Bridge {
            admin: ctx.accounts.upgrade_authority.key(),
            mint_operator,
            paused: false,
        });
        Ok(())
    }

    pub fn lock_htlc_withdrawal(
        ctx: Context<LockHtlcWithdrawal>,
        terms: WithdrawalTerms,
    ) -> Result<()> {
        let a = ctx.accounts;
        let now = Clock::get()?.unix_timestamp;
        require!(
            terms.amount > 0 && terms.secret_hash != [0; 32]
                && matches!(terms.claim_key[0], 2 | 3)
                && terms.claim_key[1..] != [0; 32]
                && terms.claim_key != WITHDRAWAL_REFUND_KEY
                && terms.t2.saturating_sub(now) >= 28_800
                && terms.t1.saturating_sub(terms.t2) >= 21_600
                && terms.t1 <= i32::MAX as i64,
            BridgeError::InvalidWithdrawalTerms
        );
        token::transfer(CpiContext::new(a.token_program.key(), Transfer {
            from: a.owner_tokens.to_account_info(),
            to: a.vault.to_account_info(),
            authority: a.owner.to_account_info(),
        }), terms.amount)?;
        a.swap.set_inner(WithdrawalEscrow {
            terms,
            owner: a.owner.key(),
            validator_version: a.validator_set.version,
            created_at: now,
            outcome: WithdrawalOutcome::Pending,
        });
        Ok(())
    }

    pub fn begin_withdrawal_proposal(
        ctx: Context<BeginWithdrawalProposal>, digest: [u8; 32], script_hash: [u8; 32],
        vout: u32, commitment: [u8; 32], length: u16,
    ) -> Result<()> {
        let a = ctx.accounts;
        require!(length > 0 && usize::from(length) <= coordination::CHUNK_BYTES * coordination::MAX_CHUNKS,
            BridgeError::InvalidUpload);
        let bytes = funding_payload(&a.swap, a.bridge.key(), a.mint.key(), script_hash, vout, commitment)?;
        require!(solana_sha256_hasher::hash(&bytes).to_bytes() == digest, BridgeError::InvalidUpload);
        a.proposal.set_inner(WithdrawalProposal {
            version: coordination::VERSION, payer: a.payer.key(), proposer: a.proposer.key(),
            payload: bytes.try_into().map_err(|_| error!(BridgeError::InvalidUpload))?,
            created_at: Clock::get()?.unix_timestamp, length, received: 0, sealed: false,
        });
        a.slot.proposal = a.proposal.key();
        Ok(())
    }

    pub fn write_withdrawal_chunk(
        ctx: Context<WriteWithdrawalChunk>, index: u8, data: Vec<u8>,
    ) -> Result<()> {
        let a = ctx.accounts;
        let proposal = &mut a.proposal;
        let offset = usize::from(index) * coordination::CHUNK_BYTES;
        let size = usize::from(proposal.length).saturating_sub(offset).min(coordination::CHUNK_BYTES);
        require!(size > 0 && data.len() == size && !proposal.sealed, BridgeError::InvalidUpload);
        proposal.check_window()?;
        let mut padded = [0; coordination::CHUNK_BYTES];
        padded[..size].copy_from_slice(&data);
        a.chunk.set_inner(CoordinationChunk {
            version: coordination::VERSION, payer: a.payer.key(), parent: proposal.key(), index, data: padded,
        });
        proposal.received |= 1u8 << index;
        Ok(())
    }

    pub fn seal_withdrawal_proposal(ctx: Context<SealWithdrawalProposal>) -> Result<()> {
        let a = ctx.accounts;
        let p = &mut a.proposal;
        p.check_window()?;
        require!(!p.sealed, BridgeError::InvalidUpload);
        proposal_bytes(p, ctx.remaining_accounts)?;
        p.sealed = true;
        Ok(())
    }

    pub fn discard_withdrawal_chunk(ctx: Context<DiscardWithdrawalChunk>) -> Result<()> {
        let a = ctx.accounts;
        a.proposal.check_discard(a.caller.key())?;
        a.proposal.received &= !(1u8 << a.chunk.index);
        Ok(())
    }

    pub fn discard_withdrawal_draft(ctx: Context<DiscardWithdrawalDraft>) -> Result<()> {
        ctx.accounts.proposal.check_discard(ctx.accounts.caller.key())
    }

    pub fn approve_withdrawal_funding(ctx: Context<ApproveWithdrawalFunding>) -> Result<()> {
        let a = ctx.accounts;
        a.proposal.check_vote_target(a.swap.key(), a.validator_set.version)?;
        let digest = solana_sha256_hasher::hash(&a.proposal.payload).to_bytes();
        let signature = quorum::vote_signature(&a.instructions.to_account_info(), a.validator.key(), digest)?;
        let vote = &mut a.vote;
        if vote.version == 0 {
            vote.version = coordination::VERSION;
            vote.validator = a.validator.key();
            vote.payer = a.payer.key();
        }
        require!(vote.version == coordination::VERSION && vote.validator == a.validator.key(),
            BridgeError::InvalidQuorum);
        vote.proposal = a.proposal.key();
        vote.signature = signature;
        Ok(())
    }

    pub fn bind_withdrawal_funding<'info>(ctx: Context<'info, BindWithdrawalFunding<'info>>) -> Result<()> {
        let a = ctx.accounts;
        let proposal = &a.proposal;
        proposal.check_vote_target(a.swap.key(), a.validator_set.version)?;
        require!(a.validator_set.threshold == 2 && a.first.validator != a.second.validator,
            BridgeError::InvalidQuorum);
        for vote in [&a.first, &a.second] {
            let expected = Pubkey::find_program_address(&[coordination::VOTE, &proposal.vote_context(),
                a.swap.key().as_ref(), vote.validator.as_ref()], &crate::ID).0;
            require!(vote.key() == expected && vote.version == coordination::VERSION
                && vote.proposal == proposal.key() && a.validator_set.validators.contains(&vote.validator),
                BridgeError::InvalidQuorum);
        }
        let bytes = &proposal.payload;
        let script_hash = bytes[376..408].try_into().unwrap();
        let vout = u32::from_le_bytes(bytes[408..412].try_into().unwrap());
        let commitment = bytes[412..444].try_into().unwrap();
        let count = usize::from(proposal.length).div_ceil(coordination::CHUNK_BYTES);
        require!(ctx.remaining_accounts.len() > count, BridgeError::InvalidUpload);
        let (chunks, locks) = ctx.remaining_accounts.split_at(count);
        let raw = proposal_bytes(proposal, chunks)?;
        let inputs = coordination::reserve_outpoints(&raw)?;
        require!(inputs.len() == locks.len(), BridgeError::InvalidUpload);
        let rent = Rent::get()?.minimum_balance(8 + ReserveInput::INIT_SPACE);
        for (target, (txid, index)) in locks.iter().zip(inputs) {
            coordination::lock_input(&a.payer.to_account_info(), target, a.funding.key(), txid, index, rent)?;
        }
        a.funding.set_inner(WithdrawalFunding {
            swap: a.swap.key(),
            digest: solana_sha256_hasher::hash(bytes).to_bytes(),
            commitment,
            script_hash,
            vout,
        });
        Ok(())
    }

    pub fn begin_reserve_signature(
        ctx: Context<BeginReserveSignature>, commitment: [u8; 32], length: u16,
    ) -> Result<()> {
        let a = ctx.accounts;
        a.proposal.check_vote_target(a.swap.key(), a.validator_set.version)?;
        require!(a.funding.digest == solana_sha256_hasher::hash(&a.proposal.payload).to_bytes(),
            BridgeError::InvalidUpload);
        require!(length > a.proposal.length && usize::from(length) <= coordination::CHUNK_BYTES * coordination::MAX_CHUNKS,
            BridgeError::InvalidUpload);
        a.contribution.set_inner(ReserveSignature {
            version: coordination::VERSION, payer: a.payer.key(), validator: a.validator.key(),
            proposal: a.proposal.key(), commitment, length, received: 0, sealed: false,
        });
        Ok(())
    }

    pub fn write_reserve_chunk(ctx: Context<WriteReserveChunk>, index: u8, data: Vec<u8>) -> Result<()> {
        let a = ctx.accounts;
        a.proposal.check_vote_target(a.swap.key(), a.swap.validator_version)?;
        let record = &mut a.contribution;
        let offset = usize::from(index) * coordination::CHUNK_BYTES;
        let size = usize::from(record.length).saturating_sub(offset).min(coordination::CHUNK_BYTES);
        require!(!record.sealed && size > 0 && data.len() == size, BridgeError::InvalidUpload);
        let mut padded = [0; coordination::CHUNK_BYTES];
        padded[..size].copy_from_slice(&data);
        a.chunk.set_inner(CoordinationChunk {
            version: coordination::VERSION, payer: record.payer, parent: record.key(), index, data: padded,
        });
        record.received |= 1u8 << index;
        Ok(())
    }

    pub fn seal_reserve_signature(ctx: Context<SealReserveSignature>) -> Result<()> {
        let a = ctx.accounts;
        a.proposal.check_vote_target(a.swap.key(), a.swap.validator_version)?;
        let record = &mut a.contribution;
        require!(!record.sealed, BridgeError::InvalidUpload);
        upload_bytes(record.key(), record.length, record.received, &record.commitment, ctx.remaining_accounts)?;
        record.sealed = true;
        Ok(())
    }

    // A claim may confirm after T1. The pending record arbitrates resolution.
    pub fn settle_htlc_withdrawal(ctx: Context<SettleHtlcWithdrawal>, preimage: Vec<u8>) -> Result<()> {
        let a = ctx.accounts;
        let secret: [u8; 32] = preimage.try_into().map_err(|_| error!(BridgeError::InvalidPreimage))?;
        require!(solana_sha256_hasher::hash(&secret).to_bytes() == a.swap.terms.secret_hash,
            BridgeError::InvalidPreimage);
        require!(a.vault.amount >= a.swap.terms.amount, BridgeError::InvalidWithdrawalTerms);
        let seeds: &[&[u8]] = &[b"swap", &a.swap.terms.secret_hash, &[ctx.bumps.swap]];
        let signer = &[seeds];
        let vault = a.vault.to_account_info();
        let authority = a.swap.to_account_info();
        let program = a.token_program.key();
        // Include unsolicited token transfers so dust cannot prevent vault closure.
        token::burn(CpiContext::new(program, Burn {
            mint: a.mint.to_account_info(), from: vault.clone(), authority: authority.clone(),
        }).with_signer(signer), a.vault.amount)?;
        token::close_account(CpiContext::new(program, token::CloseAccount {
            account: vault, destination: a.owner.to_account_info(), authority,
        }).with_signer(signer))?;
        a.swap.outcome = WithdrawalOutcome::Settled;
        Ok(())
    }

    pub fn recover_htlc_withdrawal(
        ctx: Context<RecoverHtlcWithdrawal>,
        kind: u8,
        funding_txid: [u8; 32],
        spend_txid: [u8; 32],
    ) -> Result<()> {
        let a = ctx.accounts;
        require!(Clock::get()?.unix_timestamp >= a.swap.terms.t1, BridgeError::WithdrawalWindow);
        require!(spend_txid != [0; 32] && spend_txid != funding_txid
            && matches!((kind, funding_txid == [0; 32]), (1, false) | (2, true)),
            BridgeError::InvalidWithdrawalTerms);
        let mut bytes = Vec::with_capacity(309);
        bytes.extend_from_slice(b"wGRC-swap\x01\x00\x03");
        bytes.extend_from_slice(&quorum::GRIDCOIN);
        bytes.extend_from_slice(&quorum::DEVNET);
        bytes.extend_from_slice(crate::ID.as_ref());
        bytes.extend_from_slice(a.validator_set.bridge.as_ref());
        bytes.extend_from_slice(a.mint.key().as_ref());
        bytes.extend_from_slice(&a.swap.validator_version.to_le_bytes());
        bytes.extend_from_slice(a.swap.key().as_ref());
        bytes.extend_from_slice(&a.funding.digest);
        bytes.push(kind);
        bytes.extend_from_slice(&funding_txid);
        bytes.extend_from_slice(&spend_txid);
        quorum::verify(&a.validator_set, a.mint.key(), &a.instructions.to_account_info(), &bytes)?;
        return_withdrawal(&mut a.swap, &a.vault, &a.owner_tokens, a.owner.to_account_info(),
            a.token_program.key(), ctx.bumps.swap)
    }

    pub fn refund_htlc_withdrawal(ctx: Context<RefundHtlcWithdrawal>) -> Result<()> {
        let a = ctx.accounts;
        require!(Clock::get()?.unix_timestamp >= a.swap.terms.t1, BridgeError::WithdrawalWindow);
        return_withdrawal(&mut a.swap, &a.vault, &a.owner_tokens, a.owner.to_account_info(),
            a.token_program.key(), ctx.bumps.swap)
    }

    pub fn mint_htlc_deposit(ctx: Context<MintHtlcDeposit>, terms: DepositTerms) -> Result<()> {
        let a = ctx.accounts;
        let payload = terms.payload(&a.validator_set, a.mint.key())?;
        quorum::verify(&a.validator_set, a.mint.key(), &a.instructions.to_account_info(), &payload)?;
        let now = Clock::get()?.unix_timestamp;
        require!(
            terms.t2.saturating_sub(now) >= 14_400
                && terms.t1.saturating_sub(now) >= 36_000
                && terms.t1.saturating_sub(terms.t2) >= 21_600,
            BridgeError::InvalidDepositTerms
        );
        // Zero fees until the pilot has an on-chain fee policy.
        require!(
            terms.gross > 0 && terms.net == terms.gross && terms.fee_bps == 0
                && terms.recipient != Pubkey::default()
                && terms.secret_hash != [0; 32] && terms.txid != [0; 32]
                && terms.script_hash != [0; 32]
                && terms.claim_key == hex_literal::hex!("03a1708f41794bd6efb9d860c3343e42a86571613781985c894b413dff681fe054")
                && matches!(terms.refund_key[0], 2 | 3) && terms.refund_key != terms.claim_key,
            BridgeError::InvalidDepositTerms
        );
        let supply = a.mint.supply.checked_add(terms.net).ok_or(BridgeError::SupplyCapExceeded)?;
        require!(supply <= a.supply_limit.max_supply, BridgeError::SupplyCapExceeded);

        token::mint_to(
            CpiContext::new(a.token_program.key(), MintTo {
                mint: a.mint.to_account_info(),
                to: a.vault.to_account_info(),
                authority: a.mint.to_account_info(),
            }).with_signer(&[&[b"mint", &[ctx.bumps.mint]]]),
            terms.net,
        )?;
        a.outpoint.swap = a.swap.key();
        // Occupy the legacy receipt PDA too, preventing cross-path replay in either order.
        a.deposit_receipt.set_inner(DepositReceipt {
            deposit_id: terms.deposit_id(),
            recipient: terms.recipient,
            amount: terms.net,
        });
        a.swap.set_inner(DepositEscrow {
            terms,
            created_at: now,
            validator_version: a.validator_set.version,
            outcome: DepositOutcome::Pending,
        });
        Ok(())
    }

    pub fn release_htlc_deposit(ctx: Context<ResolveDeposit>, preimage: Vec<u8>) -> Result<()> {
        let a = ctx.accounts;
        let now = Clock::get()?.unix_timestamp;
        require!(now >= a.swap.challenge_end() && now < a.swap.terms.t2, BridgeError::DepositWindow);
        let secret: [u8; 32] = preimage.try_into().map_err(|_| error!(BridgeError::InvalidPreimage))?;
        require!(solana_sha256_hasher::hash(&secret).to_bytes() == a.swap.terms.secret_hash,
            BridgeError::InvalidPreimage);
        let destination = a.recipient_tokens.as_ref().ok_or(BridgeError::InvalidDepositRecipient)?;
        require!(destination.owner == a.swap.terms.recipient && destination.mint == a.mint.key()
            && destination.key() != a.vault.key(), BridgeError::InvalidDepositRecipient);
        a.finish(DepositOutcome::Released, ctx.bumps.swap)?;
        emit!(DepositReleased { swap: a.swap.key(), preimage: secret });
        Ok(())
    }

    pub fn cancel_htlc_deposit(ctx: Context<ResolveDeposit>) -> Result<()> {
        let a = ctx.accounts;
        require!(a.validator_set.validators.contains(&a.caller.key())
            && a.validator_set.version == a.swap.validator_version, BridgeError::Unauthorized);
        require!(Clock::get()?.unix_timestamp < a.swap.challenge_end(), BridgeError::DepositWindow);
        a.finish(DepositOutcome::Canceled, ctx.bumps.swap)
    }

    pub fn expire_htlc_deposit(ctx: Context<ResolveDeposit>) -> Result<()> {
        let a = ctx.accounts;
        require!(Clock::get()?.unix_timestamp >= a.swap.terms.t2, BridgeError::DepositWindow);
        a.finish(DepositOutcome::Expired, ctx.bumps.swap)
    }

    /// Amounts are in base units. The operator verifies the Gridcoin deposit off-chain.
    pub fn mint_deposit(
        ctx: Context<MintDeposit>,
        deposit_id: [u8; 32],
        amount: u64,
    ) -> Result<()> {
        require!(amount > 0, BridgeError::ZeroAmount);
        let next_supply = ctx.accounts.mint.supply.checked_add(amount)
            .ok_or(BridgeError::SupplyCapExceeded)?;
        require!(next_supply <= ctx.accounts.supply_limit.max_supply, BridgeError::SupplyCapExceeded);

        let mint_seeds: &[&[u8]] = &[b"mint", &[ctx.bumps.mint]];
        token::mint_to(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                MintTo {
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.recipient_tokens.to_account_info(),
                    authority: ctx.accounts.mint.to_account_info(),
                },
            )
            .with_signer(&[mint_seeds]),
            amount,
        )?;

        ctx.accounts.deposit_receipt.set_inner(DepositReceipt {
            deposit_id,
            recipient: ctx.accounts.recipient.key(),
            amount,
        });
        Ok(())
    }

    /// The client reuses the same nonce when retrying a withdrawal.
    pub fn request_withdrawal(
        ctx: Context<RequestWithdrawal>,
        nonce: u64,
        amount: u64,
        gridcoin_address: String,
    ) -> Result<()> {
        require!(amount > 0, BridgeError::ZeroAmount);
        require!(
            gridcoin_address.len() <= MAX_GRIDCOIN_ADDRESS_LEN,
            BridgeError::InvalidGridcoinAddress
        );
        // Validate the Base58Check encoding. The client and relayer check the network
        // and address type against Gridcoin Core.
        let mut address_payload = [0u8; 25];
        let payload_len = bs58::decode(&gridcoin_address)
            .with_check(None)
            .onto(&mut address_payload[..])
            .map_err(|_| error!(BridgeError::InvalidGridcoinAddress))?;
        require!(payload_len == 21, BridgeError::InvalidGridcoinAddress);

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.owner_tokens.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            amount,
        )?;

        ctx.accounts.withdrawal.set_inner(EscrowWithdrawal {
            owner: ctx.accounts.owner.key(),
            nonce,
            amount,
            gridcoin_address,
            status: WithdrawalStatus::Pending,
        });
        Ok(())
    }

    /// The operator attests that the Gridcoin payout has reached the required confirmations.
    pub fn settle_withdrawal(ctx: Context<ResolveWithdrawal>, gridcoin_txid: [u8; 32]) -> Result<()> {
        require!(gridcoin_txid != [0; 32], BridgeError::InvalidPayoutTxid);
        let withdrawal = &ctx.accounts.withdrawal;
        let nonce = withdrawal.nonce.to_le_bytes();
        let seeds: &[&[u8]] = &[
            b"withdrawal",
            withdrawal.owner.as_ref(),
            &nonce,
            &[ctx.bumps.withdrawal],
        ];
        token::burn(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Burn {
                    mint: ctx.accounts.mint.to_account_info(),
                    from: ctx.accounts.vault.to_account_info(),
                    authority: withdrawal.to_account_info(),
                },
            )
            .with_signer(&[seeds]),
            withdrawal.amount,
        )?;
        ctx.accounts.withdrawal.status = WithdrawalStatus::Settled { gridcoin_txid };
        Ok(())
    }

    /// The operator must establish that no payout has occurred or can still settle.
    pub fn cancel_withdrawal(ctx: Context<CancelWithdrawal>) -> Result<()> {
        let accounts = &ctx.accounts.resolution;
        let withdrawal = &accounts.withdrawal;
        let nonce = withdrawal.nonce.to_le_bytes();
        let seeds: &[&[u8]] = &[
            b"withdrawal",
            withdrawal.owner.as_ref(),
            &nonce,
            &[ctx.bumps.resolution.withdrawal],
        ];
        token::transfer(
            CpiContext::new(
                accounts.token_program.key(),
                Transfer {
                    from: accounts.vault.to_account_info(),
                    to: ctx.accounts.refund_tokens.to_account_info(),
                    authority: withdrawal.to_account_info(),
                },
            )
            .with_signer(&[seeds]),
            withdrawal.amount,
        )?;
        ctx.accounts.resolution.withdrawal.status = WithdrawalStatus::Cancelled;
        Ok(())
    }

    pub fn create_token_metadata(ctx: Context<CreateTokenMetadata>, uri: String) -> Result<()> {
        require!(
            uri.starts_with("https://") && uri.len() > 8 && uri.len() <= 200,
            BridgeError::InvalidMetadataUri
        );
        let accounts = &ctx.accounts;
        let mint_seeds: &[&[u8]] = &[b"mint", &[ctx.bumps.mint]];
        metadata::create_metadata_accounts_v3(
            CpiContext::new(
                accounts.metadata_program.key(),
                CreateMetadataAccountsV3 {
                    metadata: accounts.metadata.to_account_info(),
                    mint: accounts.mint.to_account_info(),
                    mint_authority: accounts.mint.to_account_info(),
                    payer: accounts.admin.to_account_info(),
                    update_authority: accounts.admin.to_account_info(),
                    system_program: accounts.system_program.to_account_info(),
                    rent: accounts.rent.to_account_info(),
                },
            )
            .with_signer(&[mint_seeds]),
            DataV2 {
                name: "Wrapped Gridcoin".into(),
                symbol: "wGRC".into(),
                uri,
                seller_fee_basis_points: 0,
                creators: None,
                collection: None,
                uses: None,
            },
            true,
            true,
            None,
        )
    }

    pub fn set_paused(ctx: Context<Administer>, paused: bool) -> Result<()> {
        ctx.accounts.bridge.paused = paused;
        Ok(())
    }

    /// Separate PDA preserves the layout of existing deployed Bridge accounts.
    pub fn initialize_validator_set(
        ctx: Context<InitializeValidatorSet>,
        validators: [Pubkey; 3],
    ) -> Result<()> {
        for (index, validator) in validators.iter().enumerate() {
            require!(
                *validator != Pubkey::default()
                    && validator.is_on_curve()
                    && !validators[..index].contains(validator),
                BridgeError::InvalidValidatorSet
            );
        }
        ctx.accounts.validator_set.set_inner(ValidatorSet {
            bridge: ctx.accounts.bridge.key(),
            version: 1,
            threshold: 2,
            validators,
        });
        Ok(())
    }

    /// Separate PDA preserves the layout of existing deployed Bridge accounts.
    /// Minting fails closed until the administrator initializes this account.
    pub fn initialize_supply_limit(ctx: Context<InitializeSupplyLimit>) -> Result<()> {
        require!(ctx.accounts.mint.supply <= INITIAL_MAX_SUPPLY, BridgeError::CapBelowSupply);
        ctx.accounts.supply_limit.max_supply = INITIAL_MAX_SUPPLY;
        Ok(())
    }

    pub fn set_max_supply(ctx: Context<SetMaxSupply>, max_supply: u64) -> Result<()> {
        require!(max_supply >= ctx.accounts.mint.supply, BridgeError::CapBelowSupply);
        ctx.accounts.supply_limit.max_supply = max_supply;
        Ok(())
    }

    pub fn set_mint_operator(ctx: Context<Administer>, mint_operator: Pubkey) -> Result<()> {
        require!(mint_operator != Pubkey::default(), BridgeError::InvalidAuthority);
        ctx.accounts.bridge.mint_operator = mint_operator;
        Ok(())
    }

    pub fn transfer_admin(ctx: Context<TransferAdmin>) -> Result<()> {
        ctx.accounts.bridge.admin = ctx.accounts.new_admin.key();
        Ok(())
    }
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub upgrade_authority: Signer<'info>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()))]
    pub program: Program<'info, crate::program::WgrcBridge>,
    #[account(
        constraint = program_data.upgrade_authority_address == Some(upgrade_authority.key())
            @ BridgeError::Unauthorized
    )]
    pub program_data: Account<'info, ProgramData>,
    #[account(
        init,
        payer = upgrade_authority,
        space = 8 + Bridge::INIT_SPACE,
        seeds = [b"bridge"],
        bump
    )]
    pub bridge: Account<'info, Bridge>,
    #[account(
        init,
        payer = upgrade_authority,
        seeds = [b"mint"],
        bump,
        mint::decimals = WGRC_DECIMALS,
        mint::authority = mint,
        mint::token_program = token_program
    )]
    pub mint: Account<'info, Mint>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub struct WithdrawalTerms {
    pub secret_hash: [u8; 32],
    pub amount: u64,
    pub claim_key: [u8; 33],
    pub t1: i64,
    pub t2: i64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace, PartialEq, Eq)]
pub enum WithdrawalOutcome {
    Pending,
    Refunded,
    Settled,
}

#[account]
#[derive(InitSpace)]
pub struct WithdrawalEscrow {
    pub terms: WithdrawalTerms,
    pub owner: Pubkey,
    pub validator_version: u64,
    pub created_at: i64,
    pub outcome: WithdrawalOutcome,
}

#[derive(Accounts)]
#[instruction(terms: WithdrawalTerms)]
pub struct LockHtlcWithdrawal<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [b"bridge"], bump, constraint = !bridge.paused @ BridgeError::Paused)]
    pub bridge: Account<'info, Bridge>,
    #[account(seeds = [b"validator_set", bridge.key().as_ref()], bump, has_one = bridge)]
    pub validator_set: Account<'info, ValidatorSet>,
    #[account(seeds = [b"mint"], bump)]
    pub mint: Account<'info, Mint>,
    #[account(mut, token::mint = mint, token::authority = owner)]
    pub owner_tokens: Account<'info, TokenAccount>,
    #[account(init, payer = owner, space = 8 + WithdrawalEscrow::INIT_SPACE,
        seeds = [b"swap", terms.secret_hash.as_ref()], bump)]
    pub swap: Box<Account<'info, WithdrawalEscrow>>,
    #[account(init, payer = owner, seeds = [b"swap_vault", swap.key().as_ref()], bump,
        token::mint = mint, token::authority = swap)]
    pub vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[account]
#[derive(InitSpace)]
pub struct WithdrawalFunding {
    pub swap: Pubkey,
    pub digest: [u8; 32],
    pub commitment: [u8; 32],
    pub script_hash: [u8; 32],
    pub vout: u32,
}

#[account]
#[derive(InitSpace)]
pub struct WithdrawalUpload {
    pub proposal: Pubkey,
}

#[derive(Accounts)]
#[instruction(digest: [u8; 32])]
pub struct BeginWithdrawalProposal<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub proposer: Signer<'info>,
    #[account(seeds = [b"bridge"], bump, constraint = !bridge.paused @ BridgeError::Paused)]
    pub bridge: Account<'info, Bridge>,
    #[account(seeds = [b"validator_set", bridge.key().as_ref()], bump, has_one = bridge,
        constraint = validator_set.validators.contains(&proposer.key()) @ BridgeError::Unauthorized)]
    pub validator_set: Account<'info, ValidatorSet>,
    #[account(seeds = [b"mint"], bump)]
    pub mint: Account<'info, Mint>,
    #[account(seeds = [b"swap", swap.terms.secret_hash.as_ref()], bump,
        constraint = swap.validator_version == validator_set.version @ BridgeError::InvalidValidatorSet,
        constraint = swap.outcome == WithdrawalOutcome::Pending @ BridgeError::WithdrawalResolved)]
    pub swap: Account<'info, WithdrawalEscrow>,
    /// CHECK: Only an empty canonical binding permits new proposals.
    #[account(seeds = [b"withdrawal_funding", swap.key().as_ref()], bump,
        constraint = funding.data_is_empty() @ BridgeError::FundingAuthorized)]
    pub funding: UncheckedAccount<'info>,
    #[account(init, payer = payer, space = 8 + WithdrawalProposal::INIT_SPACE,
        seeds = [b"withdrawal_v1", digest.as_ref()], bump)]
    pub proposal: Box<Account<'info, WithdrawalProposal>>,
    #[account(init, payer = payer, space = 8 + WithdrawalUpload::INIT_SPACE,
        seeds = [b"upload_v1", swap.key().as_ref(), proposer.key().as_ref()], bump)]
    pub slot: Account<'info, WithdrawalUpload>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(index: u8)]
pub struct WriteWithdrawalChunk<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub proposer: Signer<'info>,
    #[account(mut, has_one = proposer, has_one = payer)]
    pub proposal: Account<'info, WithdrawalProposal>,
    #[account(init, payer = payer, space = 8 + CoordinationChunk::INIT_SPACE,
        seeds = [b"chunk_v1", proposal.key().as_ref(), index.to_le_bytes().as_ref()], bump)]
    pub chunk: Box<Account<'info, CoordinationChunk>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SealWithdrawalProposal<'info> {
    pub proposer: Signer<'info>,
    #[account(seeds = [b"bridge"], bump, constraint = !bridge.paused @ BridgeError::Paused)]
    pub bridge: Account<'info, Bridge>,
    #[account(seeds = [b"validator_set", bridge.key().as_ref()], bump, has_one = bridge,
        constraint = validator_set.validators.contains(&proposer.key()) @ BridgeError::Unauthorized)]
    pub validator_set: Account<'info, ValidatorSet>,
    #[account(seeds = [b"swap", swap.terms.secret_hash.as_ref()], bump,
        constraint = swap.validator_version == validator_set.version @ BridgeError::InvalidValidatorSet,
        constraint = swap.outcome == WithdrawalOutcome::Pending @ BridgeError::WithdrawalResolved)]
    pub swap: Account<'info, WithdrawalEscrow>,
    /// CHECK: Reject authorization that finalized during upload.
    #[account(seeds = [b"withdrawal_funding", swap.key().as_ref()], bump,
        constraint = funding.data_is_empty() @ BridgeError::FundingAuthorized)]
    pub funding: UncheckedAccount<'info>,
    #[account(mut, has_one = proposer,
        constraint = proposal.payload[246..278] == swap.key().to_bytes() @ BridgeError::InvalidUpload)]
    pub proposal: Account<'info, WithdrawalProposal>,
}

#[derive(Accounts)]
pub struct DiscardWithdrawalChunk<'info> {
    pub caller: Signer<'info>,
    /// CHECK: Rent goes to the recorded payer.
    #[account(mut)]
    pub payer: UncheckedAccount<'info>,
    #[account(mut, has_one = payer)]
    pub proposal: Account<'info, WithdrawalProposal>,
    #[account(mut, close = payer, has_one = payer,
        constraint = chunk.parent == proposal.key() @ BridgeError::InvalidUpload)]
    pub chunk: Account<'info, CoordinationChunk>,
}

#[derive(Accounts)]
pub struct DiscardWithdrawalDraft<'info> {
    pub caller: Signer<'info>,
    /// CHECK: Rent goes to the recorded payer.
    #[account(mut)]
    pub payer: UncheckedAccount<'info>,
    #[account(mut, close = payer, has_one = payer,
        constraint = proposal.received == 0 @ BridgeError::InvalidUpload)]
    pub proposal: Account<'info, WithdrawalProposal>,
    #[account(mut, close = payer, has_one = proposal)]
    pub slot: Account<'info, WithdrawalUpload>,
}

#[derive(Accounts)]
pub struct BeginReserveSignature<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub validator: Signer<'info>,
    #[account(seeds = [b"bridge"], bump, constraint = !bridge.paused @ BridgeError::Paused)]
    pub bridge: Account<'info, Bridge>,
    #[account(seeds = [b"validator_set", bridge.key().as_ref()], bump, has_one = bridge,
        constraint = validator_set.validators.contains(&validator.key()) @ BridgeError::Unauthorized)]
    pub validator_set: Account<'info, ValidatorSet>,
    #[account(seeds = [b"swap", swap.terms.secret_hash.as_ref()], bump,
        constraint = swap.validator_version == validator_set.version @ BridgeError::InvalidValidatorSet,
        constraint = swap.outcome == WithdrawalOutcome::Pending @ BridgeError::WithdrawalResolved)]
    pub swap: Account<'info, WithdrawalEscrow>,
    #[account(seeds = [b"withdrawal_funding", swap.key().as_ref()], bump, has_one = swap)]
    pub funding: Account<'info, WithdrawalFunding>,
    pub proposal: Box<Account<'info, WithdrawalProposal>>,
    #[account(init, payer = payer, space = 8 + ReserveSignature::INIT_SPACE,
        seeds = [b"signature_v1", proposal.key().as_ref(), validator.key().as_ref()], bump)]
    pub contribution: Account<'info, ReserveSignature>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(index: u8)]
pub struct WriteReserveChunk<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub validator: Signer<'info>,
    #[account(seeds = [b"bridge"], bump, constraint = !bridge.paused @ BridgeError::Paused)]
    pub bridge: Account<'info, Bridge>,
    #[account(seeds = [b"swap", swap.terms.secret_hash.as_ref()], bump,
        constraint = swap.outcome == WithdrawalOutcome::Pending @ BridgeError::WithdrawalResolved)]
    pub swap: Account<'info, WithdrawalEscrow>,
    pub proposal: Box<Account<'info, WithdrawalProposal>>,
    #[account(mut, has_one = validator, has_one = payer, has_one = proposal)]
    pub contribution: Account<'info, ReserveSignature>,
    #[account(init, payer = payer, space = 8 + CoordinationChunk::INIT_SPACE,
        seeds = [b"chunk_v1", contribution.key().as_ref(), index.to_le_bytes().as_ref()], bump)]
    pub chunk: Box<Account<'info, CoordinationChunk>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SealReserveSignature<'info> {
    pub validator: Signer<'info>,
    #[account(seeds = [b"bridge"], bump, constraint = !bridge.paused @ BridgeError::Paused)]
    pub bridge: Account<'info, Bridge>,
    #[account(seeds = [b"swap", swap.terms.secret_hash.as_ref()], bump,
        constraint = swap.outcome == WithdrawalOutcome::Pending @ BridgeError::WithdrawalResolved)]
    pub swap: Account<'info, WithdrawalEscrow>,
    pub proposal: Box<Account<'info, WithdrawalProposal>>,
    #[account(mut, has_one = validator, has_one = proposal)]
    pub contribution: Account<'info, ReserveSignature>,
}

#[derive(Accounts)]
pub struct ApproveWithdrawalFunding<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [b"bridge"], bump, constraint = !bridge.paused @ BridgeError::Paused)]
    pub bridge: Account<'info, Bridge>,
    #[account(seeds = [b"validator_set", bridge.key().as_ref()], bump, has_one = bridge)]
    pub validator_set: Account<'info, ValidatorSet>,
    #[account(seeds = [b"swap", swap.terms.secret_hash.as_ref()], bump,
        constraint = swap.validator_version == validator_set.version @ BridgeError::InvalidValidatorSet,
        constraint = swap.outcome == WithdrawalOutcome::Pending @ BridgeError::WithdrawalResolved)]
    pub swap: Account<'info, WithdrawalEscrow>,
    pub proposal: Box<Account<'info, WithdrawalProposal>>,
    #[account(constraint = validator_set.validators.contains(&validator.key()) @ BridgeError::Unauthorized)]
    pub validator: Signer<'info>,
    /// CHECK: The canonical binding must still be empty to change a vote.
    #[account(seeds = [b"withdrawal_funding", swap.key().as_ref()], bump,
        constraint = funding.data_is_empty() @ BridgeError::FundingAuthorized)]
    pub funding: UncheckedAccount<'info>,
    #[account(init_if_needed, payer = payer, space = 8 + ProposalApproval::INIT_SPACE,
        seeds = [b"vote_v1", proposal.vote_context().as_ref(), swap.key().as_ref(), validator.key().as_ref()], bump)]
    pub vote: Account<'info, ProposalApproval>,
    /// CHECK: Native Ed25519 verification of the preceding instruction.
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct BindWithdrawalFunding<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [b"bridge"], bump, constraint = !bridge.paused @ BridgeError::Paused)]
    pub bridge: Account<'info, Bridge>,
    #[account(seeds = [b"validator_set", bridge.key().as_ref()], bump, has_one = bridge)]
    pub validator_set: Account<'info, ValidatorSet>,
    #[account(seeds = [b"swap", swap.terms.secret_hash.as_ref()], bump,
        constraint = swap.validator_version == validator_set.version @ BridgeError::InvalidValidatorSet,
        constraint = swap.outcome == WithdrawalOutcome::Pending @ BridgeError::WithdrawalResolved)]
    pub swap: Account<'info, WithdrawalEscrow>,
    pub proposal: Box<Account<'info, WithdrawalProposal>>,
    pub first: Account<'info, ProposalApproval>,
    pub second: Account<'info, ProposalApproval>,
    #[account(init, payer = payer, space = 8 + WithdrawalFunding::INIT_SPACE,
        seeds = [b"withdrawal_funding", swap.key().as_ref()], bump)]
    pub funding: Account<'info, WithdrawalFunding>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SettleHtlcWithdrawal<'info> {
    pub caller: Signer<'info>,
    /// CHECK: The swap's has_one constraint returns vault rent to the original owner.
    #[account(mut)]
    pub owner: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"mint"], bump)]
    pub mint: Account<'info, Mint>,
    #[account(mut, seeds = [b"swap", swap.terms.secret_hash.as_ref()], bump, has_one = owner,
        constraint = swap.outcome == WithdrawalOutcome::Pending @ BridgeError::WithdrawalResolved)]
    pub swap: Account<'info, WithdrawalEscrow>,
    #[account(seeds = [b"withdrawal_funding", swap.key().as_ref()], bump, has_one = swap)]
    pub funding: Account<'info, WithdrawalFunding>,
    #[account(mut, seeds = [b"swap_vault", swap.key().as_ref()], bump,
        token::mint = mint, token::authority = swap)]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

fn return_withdrawal<'info>(
    swap: &mut Account<'info, WithdrawalEscrow>,
    vault: &Account<'info, TokenAccount>,
    destination: &Account<'info, TokenAccount>,
    owner: AccountInfo<'info>,
    program: Pubkey,
    bump: u8,
) -> Result<()> {
    require!(vault.amount >= swap.terms.amount, BridgeError::InvalidWithdrawalTerms);
    let seeds: &[&[u8]] = &[b"swap", &swap.terms.secret_hash, &[bump]];
    let signer = &[seeds];
    token::transfer(CpiContext::new(program, Transfer {
        from: vault.to_account_info(), to: destination.to_account_info(), authority: swap.to_account_info(),
    }).with_signer(signer), vault.amount)?;
    token::close_account(CpiContext::new(program, token::CloseAccount {
        account: vault.to_account_info(), destination: owner, authority: swap.to_account_info(),
    }).with_signer(signer))?;
    swap.outcome = WithdrawalOutcome::Refunded;
    Ok(())
}

#[derive(Accounts)]
pub struct RecoverHtlcWithdrawal<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [b"mint"], bump)]
    pub mint: Account<'info, Mint>,
    #[account(mut, token::mint = mint, token::authority = owner)]
    pub owner_tokens: Account<'info, TokenAccount>,
    #[account(mut, seeds = [b"swap", swap.terms.secret_hash.as_ref()], bump, has_one = owner,
        constraint = swap.outcome == WithdrawalOutcome::Pending @ BridgeError::WithdrawalResolved)]
    pub swap: Account<'info, WithdrawalEscrow>,
    #[account(seeds = [b"withdrawal_funding", swap.key().as_ref()], bump, has_one = swap)]
    pub funding: Account<'info, WithdrawalFunding>,
    #[account(seeds = [b"bridge"], bump)]
    pub bridge: Account<'info, Bridge>,
    #[account(seeds = [b"validator_set", bridge.key().as_ref()], bump, has_one = bridge)]
    pub validator_set: Account<'info, ValidatorSet>,
    #[account(mut, seeds = [b"swap_vault", swap.key().as_ref()], bump,
        token::mint = mint, token::authority = swap)]
    pub vault: Account<'info, TokenAccount>,
    /// CHECK: Native instruction sysvar for validator signatures.
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct RefundHtlcWithdrawal<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [b"mint"], bump)]
    pub mint: Account<'info, Mint>,
    #[account(mut, token::mint = mint, token::authority = owner)]
    pub owner_tokens: Account<'info, TokenAccount>,
    #[account(mut, seeds = [b"swap", swap.terms.secret_hash.as_ref()], bump, has_one = owner,
        constraint = swap.outcome == WithdrawalOutcome::Pending @ BridgeError::WithdrawalResolved)]
    pub swap: Account<'info, WithdrawalEscrow>,
    /// CHECK: Only the canonical, empty funding PDA permits an unfunded refund.
    #[account(seeds = [b"withdrawal_funding", swap.key().as_ref()], bump,
        constraint = funding.data_is_empty() @ BridgeError::FundingAuthorized)]
    pub funding: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"swap_vault", swap.key().as_ref()], bump,
        token::mint = mint, token::authority = swap)]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

// Fixed-width Borsh fields in v1 approval wire order.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub struct DepositTerms {
    pub secret_hash: [u8; 32],
    pub gross: u64,
    pub net: u64,
    pub fee_bps: u16,
    pub t1: i64,
    pub t2: i64,
    pub recipient: Pubkey,
    pub claim_key: [u8; 33],
    pub refund_key: [u8; 33],
    pub txid: [u8; 32],
    pub vout: u32,
    pub script_hash: [u8; 32],
}

impl DepositTerms {
    fn payload(&self, set: &ValidatorSet, mint: Pubkey) -> Result<Vec<u8>> {
        let mut bytes = Vec::with_capacity(412);
        bytes.extend_from_slice(b"wGRC-swap\x01\x00\x01");
        bytes.extend_from_slice(&quorum::GRIDCOIN);
        bytes.extend_from_slice(&quorum::DEVNET);
        bytes.extend_from_slice(crate::ID.as_ref());
        bytes.extend_from_slice(set.bridge.as_ref());
        bytes.extend_from_slice(mint.as_ref());
        bytes.extend_from_slice(&set.version.to_le_bytes());
        self.serialize(&mut bytes)?;
        Ok(bytes)
    }

    fn deposit_id(&self) -> [u8; 32] {
        solana_sha256_hasher::hashv(&[
            b"WGRC-DEPOSIT-V1\0", &quorum::GRIDCOIN, &self.txid, &self.vout.to_le_bytes(),
        ]).to_bytes()
    }
}

#[account]
#[derive(InitSpace)]
pub struct DepositEscrow {
    pub terms: DepositTerms,
    pub created_at: i64,
    pub validator_version: u64,
    pub outcome: DepositOutcome,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace)]
pub enum DepositOutcome {
    Pending,
    Released,
    Expired,
    Canceled,
}

#[account]
#[derive(InitSpace)]
pub struct DepositOutpoint {
    pub swap: Pubkey,
}

#[event]
pub struct DepositReleased {
    pub swap: Pubkey,
    pub preimage: [u8; 32],
}

impl DepositEscrow {
    fn challenge_end(&self) -> i64 {
        self.created_at.saturating_add(3600)
    }
}

#[derive(Accounts)]
pub struct ResolveDeposit<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,
    #[account(seeds = [b"bridge"], bump)]
    pub bridge: Account<'info, Bridge>,
    #[account(seeds = [b"validator_set", bridge.key().as_ref()], bump, has_one = bridge)]
    pub validator_set: Account<'info, ValidatorSet>,
    #[account(mut, seeds = [b"mint"], bump)]
    pub mint: Account<'info, Mint>,
    #[account(mut, seeds = [b"swap", swap.terms.secret_hash.as_ref()], bump,
        constraint = matches!(swap.outcome, DepositOutcome::Pending) @ BridgeError::DepositResolved)]
    pub swap: Account<'info, DepositEscrow>,
    #[account(mut, seeds = [b"swap_vault", swap.key().as_ref()], bump,
        token::mint = mint, token::authority = swap)]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    #[account(mut)]
    pub recipient_tokens: Option<Account<'info, TokenAccount>>,
}

impl<'info> ResolveDeposit<'info> {
    fn finish(&mut self, outcome: DepositOutcome, bump: u8) -> Result<()> {
        let seeds: &[&[u8]] = &[b"swap", &self.swap.terms.secret_hash, &[bump]];
        let signer = &[seeds];
        let authority = self.swap.to_account_info();
        let vault = self.vault.to_account_info();
        let program = self.token_program.key();
        // Unsolicited token transfers must never prevent vault closure.
        let balance = self.vault.amount;
        require!(balance >= self.swap.terms.net, BridgeError::InvalidDepositTerms);
        if matches!(outcome, DepositOutcome::Released) {
            let to = self.recipient_tokens.as_ref().ok_or(BridgeError::InvalidDepositRecipient)?;
            token::transfer(CpiContext::new(program, Transfer {
                from: vault.clone(), to: to.to_account_info(), authority: authority.clone(),
            }).with_signer(signer), balance)?;
        } else {
            token::burn(CpiContext::new(program, Burn {
                mint: self.mint.to_account_info(), from: vault.clone(), authority: authority.clone(),
            }).with_signer(signer), balance)?;
        }
        token::close_account(CpiContext::new(program, token::CloseAccount {
            account: vault, destination: self.caller.to_account_info(), authority,
        }).with_signer(signer))?;
        self.swap.outcome = outcome;
        Ok(())
    }
}

#[derive(Accounts)]
#[instruction(terms: DepositTerms)]
pub struct MintHtlcDeposit<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [b"bridge"], bump, constraint = !bridge.paused @ BridgeError::Paused)]
    pub bridge: Box<Account<'info, Bridge>>,
    #[account(seeds = [b"validator_set", bridge.key().as_ref()], bump, has_one = bridge)]
    pub validator_set: Box<Account<'info, ValidatorSet>>,
    #[account(seeds = [b"supply_limit"], bump)]
    pub supply_limit: Account<'info, SupplyLimit>,
    #[account(mut, seeds = [b"mint"], bump)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(init, payer = payer, space = 8 + DepositEscrow::INIT_SPACE,
        seeds = [b"swap", terms.secret_hash.as_ref()], bump)]
    pub swap: Box<Account<'info, DepositEscrow>>,
    #[account(init, payer = payer, space = 8 + DepositOutpoint::INIT_SPACE,
        seeds = [b"swap_deposit_outpoint", terms.txid.as_ref(), &terms.vout.to_le_bytes()], bump)]
    pub outpoint: Account<'info, DepositOutpoint>,
    #[account(init, payer = payer, space = 8 + DepositReceipt::INIT_SPACE,
        seeds = [b"deposit", terms.deposit_id().as_ref()], bump)]
    pub deposit_receipt: Box<Account<'info, DepositReceipt>>,
    #[account(init, payer = payer, seeds = [b"swap_vault", swap.key().as_ref()], bump,
        token::mint = mint, token::authority = swap)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// CHECK: Checked instructions sysvar for native Ed25519 verification.
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(deposit_id: [u8; 32])]
pub struct MintDeposit<'info> {
    #[account(mut)]
    pub mint_operator: Signer<'info>,
    #[account(
        seeds = [b"bridge"],
        bump,
        has_one = mint_operator @ BridgeError::Unauthorized,
        constraint = !bridge.paused @ BridgeError::Paused
    )]
    pub bridge: Account<'info, Bridge>,
    #[account(seeds = [b"supply_limit"], bump)]
    pub supply_limit: Account<'info, SupplyLimit>,
    #[account(mut, seeds = [b"mint"], bump)]
    pub mint: Account<'info, Mint>,
    /// CHECK: The recipient's key is checked against the token account's owner.
    pub recipient: UncheckedAccount<'info>,
    #[account(mut, token::mint = mint, token::authority = recipient)]
    pub recipient_tokens: Account<'info, TokenAccount>,
    #[account(
        init,
        payer = mint_operator,
        space = 8 + DepositReceipt::INIT_SPACE,
        seeds = [b"deposit", deposit_id.as_ref()],
        bump
    )]
    pub deposit_receipt: Account<'info, DepositReceipt>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(nonce: u64)]
pub struct RequestWithdrawal<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        seeds = [b"bridge"],
        bump,
        constraint = !bridge.paused @ BridgeError::Paused
    )]
    pub bridge: Account<'info, Bridge>,
    #[account(seeds = [b"mint"], bump)]
    pub mint: Account<'info, Mint>,
    #[account(mut, token::mint = mint, token::authority = owner)]
    pub owner_tokens: Account<'info, TokenAccount>,
    #[account(
        init,
        payer = owner,
        space = 8 + EscrowWithdrawal::INIT_SPACE,
        seeds = [b"withdrawal", owner.key().as_ref(), &nonce.to_le_bytes()],
        bump
    )]
    pub withdrawal: Account<'info, EscrowWithdrawal>,
    #[account(
        init,
        payer = owner,
        seeds = [b"vault", withdrawal.key().as_ref()],
        bump,
        token::mint = mint,
        token::authority = withdrawal,
        token::token_program = token_program
    )]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ResolveWithdrawal<'info> {
    pub mint_operator: Signer<'info>,
    #[account(seeds = [b"bridge"], bump, has_one = mint_operator @ BridgeError::Unauthorized)]
    pub bridge: Account<'info, Bridge>,
    #[account(mut, seeds = [b"mint"], bump)]
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        seeds = [b"withdrawal", withdrawal.owner.as_ref(), &withdrawal.nonce.to_le_bytes()],
        bump,
        constraint = withdrawal.status == WithdrawalStatus::Pending @ BridgeError::WithdrawalResolved
    )]
    pub withdrawal: Account<'info, EscrowWithdrawal>,
    #[account(
        mut,
        seeds = [b"vault", withdrawal.key().as_ref()],
        bump,
        token::mint = mint,
        token::authority = withdrawal
    )]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct CancelWithdrawal<'info> {
    pub resolution: ResolveWithdrawal<'info>,
    #[account(
        mut,
        constraint = refund_tokens.mint == resolution.mint.key(),
        constraint = refund_tokens.owner == resolution.withdrawal.owner
    )]
    pub refund_tokens: Account<'info, TokenAccount>,
}

#[derive(Accounts)]
pub struct CreateTokenMetadata<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [b"bridge"], bump, has_one = admin @ BridgeError::Unauthorized)]
    pub bridge: Account<'info, Bridge>,
    #[account(seeds = [b"mint"], bump)]
    pub mint: Account<'info, Mint>,
    /// CHECK: The seeds validate the canonical Metaplex account for this mint.
    #[account(
        mut,
        seeds = [b"metadata", metadata_program.key().as_ref(), mint.key().as_ref()],
        bump,
        seeds::program = metadata_program.key()
    )]
    pub metadata: UncheckedAccount<'info>,
    pub metadata_program: Program<'info, Metadata>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct Administer<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"bridge"], bump, has_one = admin @ BridgeError::Unauthorized)]
    pub bridge: Account<'info, Bridge>,
}

#[derive(Accounts)]
pub struct TransferAdmin<'info> {
    pub admin: Signer<'info>,
    pub new_admin: Signer<'info>,
    #[account(mut, seeds = [b"bridge"], bump, has_one = admin @ BridgeError::Unauthorized)]
    pub bridge: Account<'info, Bridge>,
}

#[derive(Accounts)]
pub struct VerifySwapApprovals<'info> {
    #[account(seeds = [b"bridge"], bump)]
    pub bridge: Account<'info, Bridge>,
    #[account(seeds = [b"mint"], bump)]
    pub mint: Account<'info, Mint>,
    #[account(seeds = [b"validator_set", bridge.key().as_ref()], bump, has_one = bridge)]
    pub validator_set: Account<'info, ValidatorSet>,
    /// CHECK: The address constraint and checked loaders require the instructions sysvar.
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct InitializeValidatorSet<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [b"bridge"], bump, has_one = admin @ BridgeError::Unauthorized)]
    pub bridge: Account<'info, Bridge>,
    #[account(
        init,
        payer = admin,
        space = 8 + ValidatorSet::INIT_SPACE,
        seeds = [b"validator_set", bridge.key().as_ref()],
        bump
    )]
    pub validator_set: Account<'info, ValidatorSet>,
    pub system_program: Program<'info, System>,
}

#[account]
#[derive(InitSpace)]
pub struct ValidatorSet {
    pub bridge: Pubkey,
    pub version: u64,
    pub threshold: u8,
    pub validators: [Pubkey; 3],
}

#[derive(Accounts)]
pub struct InitializeSupplyLimit<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [b"bridge"], bump, has_one = admin @ BridgeError::Unauthorized)]
    pub bridge: Account<'info, Bridge>,
    #[account(seeds = [b"mint"], bump)]
    pub mint: Account<'info, Mint>,
    #[account(init, payer = admin, space = 8 + SupplyLimit::INIT_SPACE, seeds = [b"supply_limit"], bump)]
    pub supply_limit: Account<'info, SupplyLimit>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetMaxSupply<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [b"bridge"], bump, has_one = admin @ BridgeError::Unauthorized)]
    pub bridge: Account<'info, Bridge>,
    #[account(seeds = [b"mint"], bump)]
    pub mint: Account<'info, Mint>,
    #[account(mut, seeds = [b"supply_limit"], bump)]
    pub supply_limit: Account<'info, SupplyLimit>,
}

#[account]
#[derive(InitSpace)]
pub struct SupplyLimit {
    pub max_supply: u64,
}

#[account]
#[derive(InitSpace)]
pub struct Bridge {
    pub admin: Pubkey,
    pub mint_operator: Pubkey,
    pub paused: bool,
}

#[account]
#[derive(InitSpace)]
pub struct DepositReceipt {
    pub deposit_id: [u8; 32],
    pub recipient: Pubkey,
    pub amount: u64,
}

#[account]
#[derive(InitSpace)]
/// Legacy record for withdrawals that already burned tokens before the escrow upgrade.
pub struct WithdrawalRequest {
    pub owner: Pubkey,
    pub nonce: u64,
    pub amount: u64,
    #[max_len(MAX_GRIDCOIN_ADDRESS_LEN)]
    pub gridcoin_address: String,
}

#[account]
#[derive(InitSpace)]
pub struct EscrowWithdrawal {
    pub owner: Pubkey,
    pub nonce: u64,
    pub amount: u64,
    #[max_len(MAX_GRIDCOIN_ADDRESS_LEN)]
    pub gridcoin_address: String,
    pub status: WithdrawalStatus,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, InitSpace, PartialEq, Eq)]
pub enum WithdrawalStatus {
    Pending,
    Settled { gridcoin_txid: [u8; 32] },
    Cancelled,
}

#[error_code]
pub enum BridgeError {
    #[msg("The signer is not authorized for this action.")]
    Unauthorized,
    #[msg("The bridge is paused.")]
    Paused,
    #[msg("The amount must be greater than zero.")]
    ZeroAmount,
    #[msg("The destination must be a valid Base58Check address.")]
    InvalidGridcoinAddress,
    #[msg("The authority cannot be the default public key.")]
    InvalidAuthority,
    #[msg("The withdrawal has already been settled or cancelled.")]
    WithdrawalResolved,
    #[msg("A Gridcoin payout transaction ID is required.")]
    InvalidPayoutTxid,
    #[msg("The metadata URI must be an HTTPS URL of at most 200 bytes.")]
    InvalidMetadataUri,
    #[msg("Mint would exceed the configured maximum wGRC supply.")]
    SupplyCapExceeded,
    #[msg("Maximum supply cannot be lower than the current wGRC supply.")]
    CapBelowSupply,
    #[msg("Use three distinct non-default on-curve validator public keys.")]
    InvalidValidatorSet,
    #[msg("Swap approval domain, deployment, validator version or payload length mismatch.")]
    InvalidApprovalContext,
    #[msg("Two distinct configured validators must sign the same swap digest.")]
    InvalidQuorum,
    #[msg("Invalid HTLC deposit terms or insufficient time remaining.")]
    InvalidDepositTerms,
    #[msg("The deposit has already reached a terminal outcome.")]
    DepositResolved,
    #[msg("The deposit is outside the permitted time window.")]
    DepositWindow,
    #[msg("Expected the matching 32-byte preimage.")]
    InvalidPreimage,
    #[msg("Expected a wGRC token account owned by the recorded recipient.")]
    InvalidDepositRecipient,
    #[msg("Invalid HTLC withdrawal terms or insufficient time remaining.")]
    InvalidWithdrawalTerms,
    #[msg("The withdrawal refund deadline has not been reached.")]
    WithdrawalWindow,
    #[msg("Funding was authorized. An unfunded refund is unavailable.")]
    FundingAuthorized,
    #[msg("Invalid withdrawal proposal, chunk or transaction commitment.")]
    InvalidUpload,
    #[msg("Reserve input already locked.")]
    ReserveInputLocked,
}
