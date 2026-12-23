import { COMPANIES, LISTED, SYMBOLS, type Listed } from "./companies";

export interface Board {
	company: Listed;
	price: number;
	marketCap: number;
	// Changes are fractions. The day's is in price since the last close, and
	// the others are in market cap, null while there is nothing to compare.
	change: number;
	week: number | null;
	month: number | null;
	quotedAt: number;
}

export interface Point {
	day: string;
	// One company's market cap, or every listed company's combined.
	total: number;
}

export interface Item {
	url: string;
	title: string;
	source: string;
	publishedAt: number;
	companies: string[];
}

export interface PageData {
	board: Board[];
	history: Point[];
	news: Item[];
}

export interface Freshness {
	// The time of the newest quote's last trade.
	pricedAt: number | null;
	// When the cron last priced the listed company that has waited longest
	// for it, or null while any of them has no market cap yet.
	oldestQuote: number | null;
	latestStory: number | null;
}

interface QuoteRow {
	symbol: string;
	price: number | null;
	prev_close: number | null;
	quoted_at: number | null;
	shares: number | null;
	week_cap: number | null;
	month_cap: number | null;
}

interface NewsRow {
	url: string;
	title: string;
	source: string;
	published_at: number;
	companies: string;
}

// A company's market cap on the last trading day at least this long before
// its latest one. It gives up after five days, which is longer than any
// market holiday, rather than compare with a day before a gap.
function capBefore(ago: string): string
{
	const latest = `date(quoted_at / 1000, 'unixepoch', '${ago}')`;
	return `(SELECT market_cap FROM history
		WHERE history.symbol = quotes.symbol
			AND day BETWEEN date(${latest}, '-5 days') AND ${latest}
		ORDER BY day DESC LIMIT 1)`;
}

function quotesQuery(env: Env): D1PreparedStatement
{
	return env.DB.prepare(
		`SELECT *, ${capBefore("-7 days")} AS week_cap,
			${capBefore("-1 month")} AS month_cap
		FROM quotes`,
	);
}

function toBoard(results: QuoteRow[]): Board[]
{
	const quotes = new Map(results.map((row) => [row.symbol, row]));

	const rows: Board[] = [];
	for (const company of LISTED) {
		const q = quotes.get(company.symbol);
		if (!q?.price || !q.prev_close || !q.shares || !q.quoted_at)
			continue;
		const marketCap = q.price * q.shares;
		rows.push({
			company,
			price: q.price,
			marketCap,
			change: q.price / q.prev_close - 1,
			week: q.week_cap && marketCap / q.week_cap - 1,
			month: q.month_cap && marketCap / q.month_cap - 1,
			quotedAt: q.quoted_at,
		});
	}
	return rows.sort((a, b) => b.marketCap - a.marketCap);
}

// The change in the whole board's market cap, or null while any company
// has nothing to compare.
export function combined(board: Board[], period: "change" | "week" | "month")
	: number | null
{
	let total = 0;
	let before = 0;
	for (const row of board) {
		const change = row[period];
		if (change === null)
			return null;
		total += row.marketCap;
		before += row.marketCap / (1 + change);
	}
	return total / before - 1;
}

function companyHistoryQuery(env: Env, company: Listed): D1PreparedStatement
{
	return env.DB.prepare(
		`SELECT day, market_cap AS total FROM history
		WHERE symbol = ?1 AND day >= date('now', '-1 year') ORDER BY day`,
	).bind(company.symbol);
}

// The cron stores a total only for days on which every listed company has a
// value, so a missed quote or a newly added company never shows up as a
// crash. Totals summed for an earlier list of companies are left out until
// the cron has summed them again.
function historyQuery(env: Env): D1PreparedStatement
{
	return env.DB.prepare(
		`SELECT day, total FROM totals
		WHERE day >= date('now', '-1 year') AND listed = ?1 ORDER BY day`,
	).bind(SYMBOLS);
}

function newsQuery(env: Env, company: string | undefined, limit: number)
	: D1PreparedStatement
{
	if (!company)
		return env.DB.prepare(
			"SELECT * FROM news ORDER BY published_at DESC LIMIT ?1",
		).bind(limit);

	return env.DB.prepare(
		`SELECT news.* FROM news_companies AS tag
		JOIN news ON news.url = tag.url
		WHERE tag.company = ?1
		ORDER BY tag.published_at DESC LIMIT ?2`,
	).bind(company, limit);
}

function toItems(results: NewsRow[]): Item[]
{
	return results.map((row) => ({
		url: row.url,
		title: row.title,
		source: row.source,
		publishedAt: row.published_at,
		companies: row.companies.split(",").filter(Boolean),
	}));
}

export function isCompany(id: string | null): id is string
{
	return !!id && COMPANIES.some((company) => company.id === id);
}

export async function board(env: Env): Promise<Board[]>
{
	const { results } = await quotesQuery(env).all<QuoteRow>();
	return toBoard(results);
}

export async function news(env: Env, company: string | undefined,
	limit: number): Promise<Item[]>
{
	const { results } = await newsQuery(env, company, limit).all<NewsRow>();
	return toItems(results);
}

// The time of the last trade stands still while the market is closed, so
// only the time the cron stored a quote can show that one company has
// stopped being priced. A company without a share count has no market cap
// and is missing from the board, so it counts as not priced.
export async function freshness(env: Env): Promise<Freshness>
{
	const row = await env.DB.prepare(
		`SELECT (SELECT MAX(quoted_at) FROM quotes) AS pricedAt,
		(SELECT iif(COUNT(fetched_at) = json_array_length(?1),
				MIN(fetched_at), NULL)
			FROM quotes
			WHERE symbol IN (SELECT value FROM json_each(?1))
				AND shares IS NOT NULL) AS oldestQuote,
		(SELECT MAX(published_at) FROM news) AS latestStory`,
	).bind(SYMBOLS).first<Freshness>();
	return row ?? { pricedAt: null, oldestQuote: null, latestStory: null };
}

// Private companies have no history to chart.
function chartQuery(env: Env, id: string | undefined)
	: D1PreparedStatement | undefined
{
	if (!id)
		return historyQuery(env);
	const company = LISTED.find((entry) => entry.id === id);
	return company && companyHistoryQuery(env, company);
}

// Everything a page shows, read in one round trip to D1. The plain-text
// page has no chart, so it asks for no history.
export async function pageData(env: Env, company: string | undefined,
	stories: number, chart: boolean): Promise<PageData>
{
	const statements = [quotesQuery(env), newsQuery(env, company, stories)];
	const query = chart ? chartQuery(env, company) : undefined;
	if (query)
		statements.push(query);
	// A batch has one result type, but each statement here has its own.
	const results = await env.DB.batch(statements);
	return {
		board: toBoard(results[0].results as QuoteRow[]),
		news: toItems(results[1].results as NewsRow[]),
		history: query ? results[2].results as Point[] : [],
	};
}
