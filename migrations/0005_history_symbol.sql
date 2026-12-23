-- Finds one company's days in order. The primary key starts with the day,
-- which suits the totals but not a company's own chart or its market cap a
-- week ago. It holds every column, so those reads never touch the table.
CREATE INDEX history_symbol ON history (symbol, day, market_cap);
