-- The combined market cap the page charts, one row per day, so that the
-- page reads a row per day rather than a row per company per day. The cron
-- derives it from history (worker/sync.ts), and only for days on which every
-- listed company has a value. listed is the JSON array of the symbols that
-- were summed, so a total for an earlier company list is never charted.
CREATE TABLE totals (
	day TEXT PRIMARY KEY,
	total REAL NOT NULL,
	listed TEXT NOT NULL
) WITHOUT ROWID;

INSERT INTO totals (day, total, listed)
SELECT day, SUM(market_cap), symbols
FROM history, (SELECT '["AMD","AMZN","ARM","AVGO","CBRS","CRWV","GOOGL","META","MSFT","MU","NBIS","NVDA","ORCL","PLTR","SMCI","SPCX","TSM"]' AS symbols)
WHERE symbol IN (SELECT value FROM json_each(symbols))
GROUP BY day HAVING COUNT(*) = json_array_length(symbols);
