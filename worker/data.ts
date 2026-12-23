import { COMPANIES, LISTED, SYMBOLS, type Listed } from "./companies";

export interface Board {
	company: Listed;
	price: number;
	marketCap: number;
	change: number;
	quotedAt: number;
}

export interface Point {
	day: string;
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
}

interface NewsRow {
	url: string;
	title: string;
	source: string;
	published_at: number;
	companies: string;
}

function quotesQuery(env: Env): D1PreparedStatement
{
	return env.DB.prepare("SELECT * FROM quotes");
}

function toBoard(results: QuoteRow[]): Board[]
{
	const quotes = new Map(results.map((row) => [row.symbol, row]));

	const rows: Board[] = [];
	for (const company of LISTED) {
		const q = quotes.get(company.symbol);
		if (!q?.price || !q.prev_close || !q.shares || !q.quoted_at)
			continue;
		rows.push({
			company,
			price: q.price,
			marketCap: q.price * q.shares,
			change: q.price / q.prev_close - 1,
			quotedAt: q.quoted_at,
		});
	}
	return rows.sort((a, b) => b.marketCap - a.marketCap);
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

// Everything a page shows, read in one round trip to D1. The plain-text
// page has no chart, so it asks for no history.
export async function pageData(env: Env, company: string | undefined,
	stories: number, chart: boolean): Promise<PageData>
{
	const statements = [quotesQuery(env), newsQuery(env, company, stories)];
	if (chart)
		statements.push(historyQuery(env));
	// A batch has one result type, but each statement here has its own.
	const results = await env.DB.batch(statements);
	return {
		board: toBoard(results[0].results as QuoteRow[]),
		news: toItems(results[1].results as NewsRow[]),
		history: chart ? results[2].results as Point[] : [],
	};
}
