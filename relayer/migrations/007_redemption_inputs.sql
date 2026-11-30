BEGIN;

CREATE TABLE wgrc.redemption_inputs (
    outpoint text PRIMARY KEY CHECK (outpoint ~ '^[0-9a-f]{64}:[0-9]{1,10}$'),
    withdrawal_address text NOT NULL REFERENCES wgrc.redemption_payouts (withdrawal_address)
);
CREATE INDEX redemption_inputs_withdrawal ON wgrc.redemption_inputs (withdrawal_address);
DROP INDEX wgrc.redemption_one_open_payout_per_reserve;

COMMIT;
