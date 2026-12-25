import { LISTED, SYMBOLS, type Listed } from "./companies";
import { FEEDS, parseFeed, type Feed } from "./feeds";

const FINNHUB = "https://finnhub.io/api/v1";
const USER_AGENT = "sloptracker (+https://slop.stackrot.dev)";
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const NEWS_MAX_AGE = 90 * DAY;
// Every run prices every listed company. This has to match the cron in
// wrangler.jsonc, and README.md gives the resulting times;
// test/config.test.ts checks both.
export const RUN_INTERVAL = 15 * MINUTE;
// Each run fetches one group of the feeds. A feed's turn has to come round
// well within NEWS_WINDOW, or a failed fetch would lose stories.
export const FEED_GROUPS = 2;
// Share counts change a few times a year, so each run refreshes one group
// of them. Finnhub's free tier allows 60 calls a minute, and with two
// groups a run stays under half of that.
export const SHARE_GROUPS = 2;
// How often a run also sums the whole chart again and drops old stories.
export const SWEEP_INTERVAL = 60 * MINUTE;
// Parsing is the expensive part. A story older than this when its feed is
// fetched was stored by an earlier fetch, so it is skipped unparsed.
export const NEWS_WINDOW = 6 * 60 * MINUTE;

interface Quote {
	c: number;
	pc: number;
	t: number;
}

interface Profile {
	shareOutstanding?: number;
}

interface Priced {
	symbol: string;
	price: number;
	previous: number;
	quotedAt: number;
	// Null when it wasn't refreshed, which keeps the stored count.
	shares: number | null;
}

interface Jobs {
	shares: Listed[];
	feeds: Feed[];
	sweep: boolean;
}

async function get(url: string, headers: Record<string, string> = {})
{
	const response = await fetch(url, {
		headers: { "user-agent": USER_AGENT, ...headers },
		signal: AbortSignal.timeout(10_000),
	});
	if (!response.ok) {
		// An unread body holds one of the few connections a Worker may
		// have open at once.
		await response.body?.cancel();
		throw new Error(`HTTP ${response.status}`);
	}
	return response;
}

async function finnhub<T>(env: Env, path: string, symbol: string): Promise<T>
{
	const url = `${FINNHUB}/${path}?symbol=${encodeURIComponent(symbol)}`;
	const response = await get(url, { "x-finnhub-token": env.FINNHUB_API_KEY });
	return response.json<T>();
}

export function jobsFor(time: number): Jobs
{
	const slot = Math.floor(time / RUN_INTERVAL);
	return {
		shares: LISTED.filter((_, i) =>
			i % SHARE_GROUPS === slot % SHARE_GROUPS),
		feeds: FEEDS.filter((_, i) =>
			i % FEED_GROUPS === slot % FEED_GROUPS),
		sweep: slot % (SWEEP_INTERVAL / RUN_INTERVAL) === 0,
	};
}

async function shares(env: Env, company: Listed): Promise<number | null>
{
	try {
		const profile = await finnhub<Profile>(env, "stock/profile2",
			company.symbol);
		if (profile.shareOutstanding)
			return profile.shareOutstanding * 1e6 / (company.adrRatio ?? 1);
		console.error(`profile ${company.symbol}: no share count`);
	} catch (error) {
		console.error(`profile ${company.symbol}: ${error}`);
	}
	return null;
}

// A failed profile keeps the stored share count, so only the quote has to
// succeed for the company to be repriced.
async function price(env: Env, company: Listed, refresh: boolean)
	: Promise<Priced>
{
	const [quote, count] = await Promise.all([
		finnhub<Quote>(env, "quote", company.symbol),
		refresh ? shares(env, company) : null,
	]);
	if (!quote.c || !quote.t)
		throw new Error("empty quote");

	return {
		symbol: company.symbol,
		price: quote.c,
		previous: quote.pc,
		quotedAt: quote.t * 1000,
		shares: count,
	};
}

async function prices(env: Env, refresh: Listed[]): Promise<Priced[]>
{
	const results = await Promise.allSettled(LISTED.map((company) =>
		price(env, company, refresh.includes(company))));

	const priced: Priced[] = [];
	results.forEach((result, i) => {
		if (result.status === "fulfilled")
			priced.push(result.value);
		else
			console.error(`quote ${LISTED[i].symbol}: ${result.reason}`);
	});
	return priced;
}

function store(env: Env, priced: Priced[], now: number): D1PreparedStatement[]
{
	const rows = JSON.stringify(priced);
	return [
		// "WHERE true" stops SQLite reading ON CONFLICT as a join clause.
		env.DB.prepare(
			`INSERT INTO quotes (symbol, price, prev_close, quoted_at,
				fetched_at, shares, shares_at)
			SELECT value ->> 'symbol', value ->> 'price',
				value ->> 'previous', value ->> 'quotedAt', ?2,
				value ->> 'shares',
				iif(value ->> 'shares' IS NULL, NULL, ?2)
			FROM json_each(?1) WHERE true
			ON CONFLICT (symbol) DO UPDATE SET price = excluded.price,
				prev_close = excluded.prev_close,
				quoted_at = excluded.quoted_at,
				fetched_at = excluded.fetched_at,
				shares = coalesce(excluded.shares, shares),
				shares_at = coalesce(excluded.shares_at, shares_at)`,
		).bind(rows, now),
		env.DB.prepare(
			`INSERT INTO history (day, symbol, market_cap)
			SELECT date(quoted_at / 1000, 'unixepoch'), symbol, price * shares
			FROM quotes
			WHERE symbol IN (SELECT value ->> 'symbol' FROM json_each(?1))
				AND shares IS NOT NULL
			ON CONFLICT (day, symbol) DO UPDATE
				SET market_cap = excluded.market_cap
				WHERE market_cap IS NOT excluded.market_cap`,
		).bind(rows),
	];
}

// Sums the combined market cap of every day from the one since falls on.
// Only days on which every listed company has a value get a total, and a
// total that has not changed is not written again.
function totals(env: Env, since: number): D1PreparedStatement
{
	return env.DB.prepare(
		`INSERT INTO totals (day, total, listed)
		SELECT day, SUM(market_cap), ?1 FROM history
		WHERE day >= date(?2 / 1000, 'unixepoch')
			AND symbol IN (SELECT value FROM json_each(?1))
		GROUP BY day HAVING COUNT(*) = json_array_length(?1)
		ON CONFLICT (day) DO UPDATE SET total = excluded.total,
			listed = excluded.listed
		WHERE total IS NOT excluded.total
			OR listed IS NOT excluded.listed`,
	).bind(SYMBOLS, since);
}

function prune(env: Env, before: number): D1PreparedStatement[]
{
	return ["news", "news_companies"].map((table) => env.DB
		.prepare(`DELETE FROM ${table} WHERE published_at < ?1`)
		.bind(before));
}

async function news(env: Env, feed: Feed, now: number)
	: Promise<D1PreparedStatement[]>
{
	const response = await get(feed.url);
	// The upper bound drops the occasional future-dated item.
	const stories = parseFeed(await response.text(), feed.source,
		now - NEWS_WINDOW, now + 60 * MINUTE);
	if (!stories.length)
		return [];

	const rows = JSON.stringify(stories.map((story) => ({
		...story,
		companies: `,${story.companies.join(",")},`,
	})));
	return [
		env.DB.prepare(
			`INSERT OR IGNORE INTO news
				(url, title, source, published_at, companies)
			SELECT value ->> 'url', value ->> 'title', value ->> 'source',
				value ->> 'publishedAt', value ->> 'companies'
			FROM json_each(?1)`,
		).bind(rows),
		// Tagged from the stored row, as a feed can change the date or title
		// of a story that was stored by an earlier fetch.
		env.DB.prepare(
			`INSERT OR IGNORE INTO news_companies (company, published_at, url)
			SELECT tag.value, news.published_at, news.url
			FROM json_each(?1) AS story
			JOIN news ON news.url = story.value ->> 'url',
				json_each('["' || replace(trim(news.companies, ','),
					',', '","') || '"]') AS tag`,
		).bind(rows),
	];
}

export async function sync(env: Env, scheduledTime: number): Promise<void>
{
	const now = Date.now();
	const jobs = jobsFor(scheduledTime);
	// The feeds go first: a Worker can wait for only six responses at once,
	// and a fetch's timeout also runs while it queues, so a slow Finnhub
	// would time the feeds out before they were sent.
	const stories = await Promise.all(jobs.feeds.map((feed) =>
		news(env, feed, now).catch((error) => {
			console.error(`feed ${feed.source}: ${error}`);
			return [];
		})));
	const priced = await prices(env, jobs.shares);

	const statements = stories.flat();
	if (priced.length)
		statements.push(...store(env, priced, now));
	// New quotes only change the totals of their own days. A sweep sums the
	// whole year again, with or without quotes, so that the totals catch up
	// after the list of companies changes.
	if (jobs.sweep)
		statements.push(totals(env, now - 366 * DAY),
			...prune(env, now - NEWS_MAX_AGE));
	else if (priced.length)
		statements.push(totals(env,
			Math.min(...priced.map((quote) => quote.quotedAt))));
	if (statements.length)
		await env.DB.batch(statements);
}
