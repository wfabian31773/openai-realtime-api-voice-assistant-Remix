-- The "Taken" link in the on-call text (voice v325, Wayne 2026-12-12).
-- A provider's tap is logged as an on_call_attempts row of kind 'link'.
-- Apply once in the Operations Hub (Supabase SQL editor) BEFORE publishing
-- v325. Safe to run twice. Until it runs, a tap shows "We could not record
-- that" and the chain carries on as today (nothing is lost).
BEGIN;
ALTER TABLE on_call_attempts DROP CONSTRAINT IF EXISTS on_call_attempts_kind_check;
ALTER TABLE on_call_attempts ADD CONSTRAINT on_call_attempts_kind_check
  CHECK (kind IN ('warm_transfer', 'call', 'sms', 'nudge_sms', 'link'));
COMMIT;
