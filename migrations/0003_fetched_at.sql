-- When the cron last stored a quote for the symbol. quoted_at is the time of
-- the last trade, which stands still while the market is closed, so it
-- can't show that a company has stopped being priced. Existing rows start
-- from shares_at, the last run that also refreshed the share count, until
-- their next quote replaces it.
ALTER TABLE quotes ADD COLUMN fetched_at INTEGER;

UPDATE quotes SET fetched_at = shares_at;
