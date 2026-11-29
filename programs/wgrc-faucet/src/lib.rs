use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount, TransferChecked};

// Run anchor keys sync with the intended deployment keypair before building.
declare_id!("3pFGVpHnoktMm9Fjqb1Dofg7iV5SFnn6VZVZYbZftYFa");

// Devnet wGRC mint: 4cwiLPuXXsYqsWJCWi31HYSJVWpGMj7YySxAj3HTgF8S.
const WGRC_MINT: Pubkey = Pubkey::new_from_array([
    53, 200, 64, 190, 27, 163, 238, 166, 133, 1, 162, 249, 237, 174, 149, 147,
    87, 152, 3, 131, 38, 21, 76, 83, 26, 10, 200, 133, 74, 49, 219, 223,
]);
const WGRC_DECIMALS: u8 = 8;
const ONE_WGRC: u64 = 100_000_000;
const CLAIM_INTERVAL_SECONDS: i64 = 24 * 60 * 60;

#[program]
pub mod wgrc_faucet {
    use super::*;

    /// Initialize with a claim amount expressed in wGRC base units.
    pub fn initialize(ctx: Context<Initialize>, claim_amount: u64) -> Result<()> {
        validate_claim_amount(claim_amount)?;
        ctx.accounts.faucet.set_inner(Faucet {
            authority: ctx.accounts.authority.key(),
            claim_amount,
        });
        Ok(())
    }

    /// Change the amount for future claims without resetting cooldowns.
    pub fn set_claim_amount(ctx: Context<SetClaimAmount>, claim_amount: u64) -> Result<()> {
        validate_claim_amount(claim_amount)?;
        ctx.accounts.faucet.claim_amount = claim_amount;
        Ok(())
    }

    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let record = &mut ctx.accounts.claim_record;
        if let Some(last_claim_at) = record.last_claim_at {
            require!(
                now.saturating_sub(last_claim_at) >= CLAIM_INTERVAL_SECONDS,
                FaucetError::ClaimTooSoon
            );
        }

        let amount = ctx.accounts.faucet.claim_amount;
        require!(ctx.accounts.vault.amount >= amount, FaucetError::InsufficientVaultFunds);
        let faucet_seeds: &[&[u8]] = &[b"faucet", &[ctx.bumps.faucet]];
        token::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.recipient_tokens.to_account_info(),
                    authority: ctx.accounts.faucet.to_account_info(),
                },
            )
            .with_signer(&[faucet_seeds]),
            amount,
            WGRC_DECIMALS,
        )?;
        record.last_claim_at = Some(now);
        Ok(())
    }
}

fn validate_claim_amount(amount: u64) -> Result<()> {
    require!(
        (ONE_WGRC..=10 * ONE_WGRC).contains(&amount),
        FaucetError::InvalidClaimAmount
    );
    Ok(())
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()))]
    pub program: Program<'info, crate::program::WgrcFaucet>,
    #[account(
        constraint = program_data.upgrade_authority_address == Some(authority.key())
            @ FaucetError::Unauthorized
    )]
    pub program_data: Account<'info, ProgramData>,
    #[account(init, payer = authority, space = 8 + Faucet::INIT_SPACE, seeds = [b"faucet"], bump)]
    pub faucet: Account<'info, Faucet>,
    #[account(address = WGRC_MINT)]
    pub mint: Account<'info, Mint>,
    #[account(
        init_if_needed,
        payer = authority,
        associated_token::mint = mint,
        associated_token::authority = faucet,
        associated_token::token_program = token_program
    )]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetClaimAmount<'info> {
    pub authority: Signer<'info>,
    #[account(mut, seeds = [b"faucet"], bump, has_one = authority @ FaucetError::Unauthorized)]
    pub faucet: Account<'info, Faucet>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub claimant: Signer<'info>,
    #[account(seeds = [b"faucet"], bump)]
    pub faucet: Account<'info, Faucet>,
    #[account(address = WGRC_MINT)]
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = faucet,
        associated_token::token_program = token_program
    )]
    pub vault: Account<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = claimant,
        associated_token::mint = mint,
        associated_token::authority = claimant,
        associated_token::token_program = token_program
    )]
    pub recipient_tokens: Account<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = claimant,
        space = 8 + ClaimRecord::INIT_SPACE,
        seeds = [b"claim", claimant.key().as_ref()],
        bump
    )]
    pub claim_record: Account<'info, ClaimRecord>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[account]
#[derive(InitSpace)]
pub struct Faucet {
    pub authority: Pubkey,
    pub claim_amount: u64,
}

#[account]
#[derive(InitSpace)]
pub struct ClaimRecord {
    pub last_claim_at: Option<i64>,
}

#[error_code]
pub enum FaucetError {
    #[msg("Only the faucet authority may perform this action.")]
    Unauthorized,
    #[msg("The claim amount must be between 1 and 10 wGRC.")]
    InvalidClaimAmount,
    #[msg("This wallet must wait 24 hours after its previous claim.")]
    ClaimTooSoon,
    #[msg("The faucet vault does not have enough wGRC for this claim.")]
    InsufficientVaultFunds,
}
