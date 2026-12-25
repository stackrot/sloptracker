import { afterEach, beforeEach, describe, expect, mock, spyOn, test }
	from "bun:test";
import type { Database } from "bun:sqlite";
import { LISTED, PRIVATE } from "../worker/companies";
import { board, combined as change, pageData, news as stories }
	from "../worker/data";
import { FEEDS } from "../worker/feeds";
import { money } from "../worker/format";
import worker from "../worker/index";
import { FEED_GROUPS, RUN_INTERVAL, SHARE_GROUPS, sync, SWEEP_INTERVAL }
	from "../worker/sync";
import { MemoryDb } from "./d1";

const DAY = 24 * 60 * 60 * 1000;
// Quote times on two consecutive days of last week, which keeps them inside
// the year of history the page charts whenever the tests run.
const FIRST = (Math.floor(Date.now() / DAY) - 7) * DAY + 21 * 60 * 60 * 1000;
const SECOND = FIRST + DAY;
const SYMBOLS = new Set(LISTED.map((company) => company.symbol));
// Slot 0 sweeps, and so does every SWEEP-th after it.
const SWEEP = SWEEP_INTERVAL / RUN_INTERVAL;

const realFetch = globalThis.fetch;
let memory: MemoryDb;
let db: Database;
let env: Env;
// What the stubbed Finnhub and feeds return.
let quote: { c: number; pc: number; t: number };
let profile: { shareOutstanding?: number };
let feed: string;
// Symbols Finnhub has no quote or no share count for.
let unquoted: Set<string>;
let uncounted: Set<string>;

function day(ms: number): string
{
	return new Date(ms).toISOString().slice(0, 10);
}

function rss(title: string, link: string, at: number): string
{
	return `<rss><channel><item><title>${title}</title><link>${link}</link>` +
		`<pubDate>${new Date(at).toUTCString()}</pubDate></item></channel></rss>`;
}

// Runs the cron for one slot. Slot n refreshes share group n and fetches
// feed group n, each counted round its own groups.
function run(slot: number): Promise<void>
{
	return sync(env, slot * RUN_INTERVAL);
}

// Enough runs to refresh every share count. From slot 1, none is a sweep,
// which the test below checks.
async function priceAll(from = 1): Promise<void>
{
	for (let slot = from; slot < from + SHARE_GROUPS; slot++)
		await run(slot);
}

async function marketCap(symbol: string): Promise<number | undefined>
{
	return (await board(env))
		.find((row) => row.company.symbol === symbol)?.marketCap;
}

async function history(): Promise<Array<{ day: string; total: number }>>
{
	return (await pageData(env, undefined, 60, true)).history;
}

function news(company?: string, limit = 60): ReturnType<typeof stories>
{
	return stories(env, company, limit);
}

function get(path: string, agent: string): Promise<Response>
{
	return worker.fetch(new Request(`https://slop.stackrot.dev${path}`,
		{ headers: { "user-agent": agent } }), env);
}

// Stores a story as the cron would, with its companies as ",a,b,".
function insert(name: string, at: number, companies: string): void
{
	const url = `https://example.com/${name}`;
	db.query("INSERT INTO news VALUES (?1, ?2, 'Example', ?3, ?4)")
		.run(url, name, at, companies);
	for (const company of companies.split(",").filter(Boolean))
		db.query("INSERT INTO news_companies VALUES (?1, ?2, ?3)")
			.run(company, at, url);
}

// The day's combined market cap, summed here from the per-company rows.
function combined(ms: number): number
{
	const rows = db.query("SELECT symbol, market_cap FROM history WHERE day = ?1")
		.all(day(ms)) as Array<{ symbol: string; market_cap: number }>;
	return rows.filter((row) => SYMBOLS.has(row.symbol))
		.reduce((sum, row) => sum + row.market_cap, 0);
}

beforeEach(() => {
	memory = new MemoryDb();
	db = memory.db;
	env = {
		DB: memory.DB,
		FINNHUB_API_KEY: "test",
		CF_VERSION_METADATA: { id: "v1" },
	} as Env;
	quote = { c: 100, pc: 80, t: FIRST / 1000 };
	profile = { shareOutstanding: 10 };
	feed = "<rss><channel></channel></rss>";
	unquoted = new Set();
	uncounted = new Set();
	spyOn(console, "error").mockImplementation(() => {});
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		const symbol = new URL(url).searchParams.get("symbol")!;
		if (url.includes("/quote?"))
			return Response.json(unquoted.has(symbol)
				? { c: 0, pc: 0, t: 0 } : quote);
		if (url.includes("/stock/profile2?"))
			return Response.json(uncounted.has(symbol) ? {} : profile);
		return new Response(feed);
	}) as typeof fetch;
});

afterEach(() => {
	globalThis.fetch = realFetch;
	mock.restore();
});

describe("sync", () => {
	test("leaves enough runs between sweeps to price everything", () => {
		expect(SHARE_GROUPS).toBeLessThan(SWEEP);
	});

	test("prices every listed company", async () => {
		await priceAll();

		const rows = await board(env);
		expect(rows).toHaveLength(LISTED.length);
		expect(rows.find((row) => row.company === LISTED[0])).toEqual({
			company: LISTED[0],
			price: 100,
			marketCap: 100 * 10e6,
			change: 0.25,
			week: null,
			month: null,
			quotedAt: FIRST,
		});

		quote = { ...quote, c: 110 };
		await run(3);
		expect((await board(env)).map((row) => row.price))
			.toEqual(LISTED.map(() => 110));
	});

	test("converts home-listing share counts for ADRs", async () => {
		const adr = LISTED.find((company) => company.adrRatio)!;
		await priceAll();

		expect(await marketCap(adr.symbol))
			.toBe(100 * 10e6 / adr.adrRatio!);
	});

	test("keeps the stored share count when the profile fails", async () => {
		await priceAll();
		profile = {};
		quote = { ...quote, c: 110 };
		await priceAll(3);

		const { symbol } = LISTED[0];
		expect(await marketCap(symbol)).toBe(110 * 10e6);
		expect(console.error).toHaveBeenCalledWith(
			`profile ${symbol}: no share count`);
	});

	test("prices the rest when one quote is empty", async () => {
		const { symbol } = LISTED[0];
		unquoted.add(symbol);
		await priceAll();

		expect(await marketCap(symbol)).toBeUndefined();
		expect(await board(env)).toHaveLength(LISTED.length - 1);
		expect(console.error).toHaveBeenCalledWith(
			`quote ${symbol}: Error: empty quote`);
	});

	test("prices the rest when Finnhub refuses a call", async () => {
		const stub = globalThis.fetch;
		const { symbol } = LISTED[1];
		globalThis.fetch = (async (input: RequestInfo | URL) =>
			String(input).endsWith(`/quote?symbol=${symbol}`)
				? new Response("limit", { status: 429 })
				: stub(input)) as typeof fetch;
		await priceAll();

		expect(await board(env)).toHaveLength(LISTED.length - 1);
		expect(console.error).toHaveBeenCalledWith(
			`quote ${symbol}: Error: HTTP 429`);
	});

	test("leaves the database alone when it has nothing to store",
		async () => {
			unquoted = SYMBOLS;
			await run(1);

			expect(memory.trips).toEqual([]);
		});

	test("stores stories once, tagged with their companies", async () => {
		const at = Date.now() - 60_000;
		feed = rss("Nvidia and OpenAI sign a deal", "https://example.com/a", at);
		await run(0);
		await run(FEED_GROUPS);

		const stored = {
			url: "https://example.com/a",
			title: "Nvidia and OpenAI sign a deal",
			source: FEEDS[0].source,
			publishedAt: Math.floor(at / 1000) * 1000,
			companies: ["nvidia", "openai"],
		};
		expect(await news()).toEqual([stored]);
		expect(await news("openai")).toEqual([stored]);
		expect(await news("meta")).toEqual([]);
	});

	// Only six calls can wait for a response at once, so a slow Finnhub would
	// otherwise hold the feeds back until they time out.
	test("fetches the feeds before it calls Finnhub", async () => {
		const stub = globalThis.fetch;
		const events: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			if (String(input).includes("finnhub.io")) {
				events.push("finnhub");
				return stub(input);
			}
			await Bun.sleep(1);
			events.push("feed");
			return stub(input);
		}) as typeof fetch;
		await run(1);

		expect(events).toContain("feed");
		expect(events.lastIndexOf("feed"))
			.toBeLessThan(events.indexOf("finnhub"));
	});

	test("drops stories older than the retention window", async () => {
		insert("old", Date.now() - 91 * DAY, ",nvidia,");
		insert("new", Date.now() - 89 * DAY, ",nvidia,");
		await run(SWEEP);

		expect((await news()).map((item) => item.title)).toEqual(["new"]);
		expect(db.query("SELECT url FROM news_companies").all())
			.toEqual([{ url: "https://example.com/new" }]);
	});

	test("lists a story once when its feed changes the date", async () => {
		const at = Date.now() - 120_000;
		feed = rss("Nvidia ships", "https://example.com/a", at);
		await run(0);
		feed = rss("Nvidia ships", "https://example.com/a", at + 60_000);
		await run(FEED_GROUPS);

		expect(await news("nvidia")).toHaveLength(1);
	});
});

describe("news", () => {
	test("returns the newest stories first, up to the limit", async () => {
		insert("one", 1000, ",nvidia,");
		insert("two", 3000, ",meta,nvidia,");
		insert("three", 2000, ",meta,");

		const titles = async (company?: string, limit?: number) =>
			(await news(company, limit)).map((item) => item.title);
		expect(await titles()).toEqual(["two", "three", "one"]);
		expect(await titles("nvidia")).toEqual(["two", "one"]);
		expect(await titles(undefined, 2)).toEqual(["two", "three"]);
	});

	test("finds a company's stories without scanning or sorting", async () => {
		await news("nvidia");
		const [[sql]] = memory.trips;
		const plan = db.query(`EXPLAIN QUERY PLAN ${sql}`)
			.all("nvidia", 60) as Array<{ detail: string }>;
		const steps = plan.map((step) => step.detail).join("\n");

		expect(steps).toContain("SEARCH tag USING PRIMARY KEY (company=?)");
		expect(steps).not.toMatch(/SCAN|TEMP B-TREE/);
	});

	test("tags the stories that were stored before the table was", () => {
		const old = new MemoryDb("0004_news_companies.sql");
		old.db.query(`INSERT INTO news VALUES
			('https://example.com/a', 'A', 'Example', 1, ',thinking-machines,meta,'),
			('https://example.com/b', 'B', 'Example', 2, ',meta,')`).run();
		old.migrate("0004_news_companies.sql");

		expect(old.db.query("SELECT company, url FROM news_companies").all())
			.toEqual([
				{ company: "meta", url: "https://example.com/a" },
				{ company: "meta", url: "https://example.com/b" },
				{ company: "thinking-machines", url: "https://example.com/a" },
			]);
	});
});

describe("history", () => {
	test("charts a day once every listed company has a value", async () => {
		await run(1);
		expect(await history()).toEqual([]);

		await run(2);
		expect(await history())
			.toEqual([{ day: day(FIRST), total: combined(FIRST) }]);
	});

	test("follows the latest quotes of the day", async () => {
		await priceAll();
		const [before] = await history();
		quote = { ...quote, c: 120 };
		await run(3);

		const [after] = await history();
		expect(after.total).toBe(combined(FIRST));
		expect(after.total / before.total).toBeCloseTo(1.2);
	});

	test("leaves out a day that is still missing a company", async () => {
		await priceAll();
		quote = { ...quote, t: SECOND / 1000 };
		unquoted.add(LISTED[2].symbol);
		await run(3);

		expect((await history()).map((point) => point.day))
			.toEqual([day(FIRST)]);

		unquoted.clear();
		await run(SWEEP + 1);
		expect(await history()).toEqual([
			{ day: day(FIRST), total: combined(FIRST) },
			{ day: day(SECOND), total: combined(SECOND) },
		]);
	});

	test("ignores companies that are no longer listed", async () => {
		await priceAll();
		db.query("INSERT INTO history VALUES (?1, 'GONE', 5e12)")
			.run(day(FIRST));
		quote = { ...quote, c: 120 };
		await run(3);

		const [point] = await history();
		expect(point.total).toBe(combined(FIRST));
		expect(point.total).toBeLessThan(5e12);
	});

	test("charts the last year only", async () => {
		const old = FIRST - 400 * DAY;
		quote = { ...quote, t: old / 1000 };
		await priceAll();
		quote = { ...quote, t: FIRST / 1000 };
		await run(3);

		expect(db.query("SELECT day FROM totals ORDER BY day").all())
			.toEqual([{ day: day(old) }, { day: day(FIRST) }]);
		expect((await history()).map((point) => point.day))
			.toEqual([day(FIRST)]);
	});

	test("sums the year again on a sweep", async () => {
		const old = FIRST - 350 * DAY;
		quote = { ...quote, t: old / 1000 };
		await priceAll();
		quote = { ...quote, t: FIRST / 1000 };
		await run(3);
		// As if the old day had been summed for another list of companies.
		db.query("UPDATE totals SET listed = '[]' WHERE day = ?1")
			.run(day(old));

		await run(SWEEP + 1);
		expect((await history()).map((point) => point.day))
			.toEqual([day(FIRST)]);

		await run(2 * SWEEP);
		expect(await history()).toEqual([
			{ day: day(old), total: combined(old) },
			{ day: day(FIRST), total: combined(FIRST) },
		]);
	});

	test("sums the year again without any quotes", async () => {
		await priceAll();
		db.query("UPDATE totals SET listed = '[]'").run();
		unquoted = SYMBOLS;
		await run(SWEEP);

		expect(await history())
			.toEqual([{ day: day(FIRST), total: combined(FIRST) }]);
	});

	test("only writes history and totals when they change", async () => {
		await priceAll();
		db.exec(`CREATE TEMP TABLE rewrites (day TEXT);
			CREATE TEMP TRIGGER retotal AFTER UPDATE ON totals
			BEGIN INSERT INTO rewrites VALUES (new.day); END;
			CREATE TEMP TRIGGER recap AFTER UPDATE ON history
			BEGIN INSERT INTO rewrites VALUES (new.day); END`);
		const rewrites = () => db.query("SELECT day FROM rewrites").all();

		await priceAll(3);
		expect(rewrites()).toEqual([]);

		quote = { ...quote, c: 120 };
		await run(5);
		expect(rewrites())
			.toEqual(Array(LISTED.length + 1).fill({ day: day(FIRST) }));
	});
});

describe("changes", () => {
	const { symbol } = LISTED[0];

	// The first company's market cap so many days before its latest quote.
	function past(days: number, marketCap: number): void
	{
		db.query("INSERT INTO history VALUES (?1, ?2, ?3)")
			.run(day(FIRST - days * DAY), symbol, marketCap);
	}

	async function changes(): Promise<Array<number | null>>
	{
		const row = (await board(env))
			.find((entry) => entry.company.symbol === symbol)!;
		return [row.week, row.month];
	}

	beforeEach(() => priceAll());

	test("compare with the last trading day a week and a month before",
		async () => {
			past(6, 1);
			past(8, 800e6);
			past(9, 1);
			past(22, 1);
			past(33, 500e6);

			expect(await changes()).toEqual([0.25, 1]);
		});

	test("are missing without a day close enough to compare", async () => {
		expect(await changes()).toEqual([null, null]);

		past(13, 1);
		past(40, 1);
		expect(await changes()).toEqual([null, null]);
	});

	test("combine only when every company has one", async () => {
		past(7, 500e6);
		expect(change(await board(env), "week")).toBeNull();

		db.query("DELETE FROM history WHERE symbol = ?1 AND day < ?2")
			.run(symbol, day(FIRST));
		db.query(`INSERT INTO history
			SELECT date(day, '-7 days'), symbol, market_cap / 2 FROM history`)
			.run();
		expect(change(await board(env), "week")).toBeCloseTo(1);
	});

	test("are read from the index alone", async () => {
		memory.trips.length = 0;
		await board(env);
		const plan = db.query(`EXPLAIN QUERY PLAN ${memory.trips[0][0]}`)
			.all() as Array<{ detail: string }>;

		expect(plan.filter((step) => step.detail === "SEARCH history USING " +
			"COVERING INDEX history_symbol (symbol=? AND day>? AND day<?)"))
			.toHaveLength(2);
	});
});

describe("status", () => {
	const HOUR = 60 * 60 * 1000;
	const start = Date.now();

	async function status(): Promise<Record<string, string | null>>
	{
		return (await get("/api/status", "Uptime-Kuma/2.5.13")).json();
	}

	test("has no oldest quote until every company is priced", async () => {
		await run(1);
		expect((await status()).oldest_quote).toBeNull();

		await run(2);
		expect((await status()).oldest_quote).not.toBeNull();
	});

	test("has no oldest quote while a company has no share count",
		async () => {
			uncounted.add(LISTED[0].symbol);
			await priceAll();
			expect((await status()).oldest_quote).toBeNull();

			uncounted.clear();
			await priceAll(3);
			expect((await status()).oldest_quote).not.toBeNull();
		});

	test("shows when one company has stopped being priced", async () => {
		spyOn(Date, "now").mockReturnValue(start);
		await priceAll();
		// An hour on, the market is closed, so the quotes have not moved,
		// and the profiles fail. Every company but the third is priced.
		spyOn(Date, "now").mockReturnValue(start + HOUR);
		profile = {};
		unquoted.add(LISTED[2].symbol);
		await priceAll(3);

		expect(await status()).toEqual({
			version: "v1",
			priced_at: new Date(FIRST).toISOString(),
			oldest_quote: new Date(start).toISOString(),
			latest_story: null,
		});

		unquoted.clear();
		await run(5);
		expect((await status()).oldest_quote)
			.toBe(new Date(start + HOUR).toISOString());
	});

	test("ignores quotes left behind by a removed company", async () => {
		spyOn(Date, "now").mockReturnValue(start);
		db.query("INSERT INTO quotes (symbol, quoted_at, fetched_at, " +
			"shares) VALUES ('GONE', 1, 1, 1)").run();
		await priceAll();

		expect((await status()).oldest_quote)
			.toBe(new Date(start).toISOString());
	});
});

describe("api", () => {
	test("rejects a company it doesn't track", async () => {
		const response = await get("/api/news?c=nvidiaa", "curl/8.5.0");

		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ error: "unknown company" });
		expect((await get("/api/news", "curl/8.5.0")).status).toBe(200);
		expect((await get("/api/news?c=nvidia", "curl/8.5.0")).status)
			.toBe(200);
		expect((await get("/feed.xml?c=nvidiaa", "curl/8.5.0")).status)
			.toBe(404);
	});

	test("serves each company's news as RSS", async () => {
		insert("chip&co", Date.UTC(2026, 10, 4, 21, 10), ",nvidia,openai,");
		insert("other", 2000, ",meta,");
		const response = await get("/feed.xml?c=nvidia", "Feedly/1.0");
		const feed = await response.text();

		expect(response.headers.get("content-type"))
			.toBe("application/rss+xml; charset=utf-8");
		expect(feed.split("<item>")).toHaveLength(2);
		expect(feed).toContain("<title>Nvidia news · sloptracker</title>");
		expect(feed).toContain("<title>chip&amp;co</title>");
		expect(feed).toContain("<link>https://example.com/chip&amp;co</link>");
		expect(feed).toContain(
			"<pubDate>Wed, 04 Nov 2026 21:10:00 GMT</pubDate>");
		expect(feed).toContain("<category>OpenAI</category>");
		expect(feed).toContain(
			'href="https://slop.stackrot.dev/feed.xml?c=nvidia" rel="self"');

		const all = await (await get("/feed.xml", "Feedly/1.0")).text();
		expect(all.split("<item>")).toHaveLength(3);
		expect(all).toContain('/feed.xml" rel="self"');
	});
});

describe("pages", () => {
	beforeEach(async () => {
		feed = rss("Nvidia ships a chip", "https://example.com/chip",
			Date.now() - 60_000);
		await priceAll();
		quote = { ...quote, t: SECOND / 1000 };
		await run(3);
		memory.trips.length = 0;
	});

	test("reads the HTML page in one round trip", async () => {
		const html = await (await get("/", "Mozilla/5.0")).text();

		expect(memory.trips).toHaveLength(1);
		expect(memory.trips[0]).toHaveLength(3);
		expect(html).toContain("<polyline");
		expect(html).toContain(money(combined(SECOND)));
		expect(html).toContain("Nvidia ships a chip");
	});

	test("charts a listed company's own market cap", async () => {
		const { id, symbol } = LISTED[0];
		const data = await pageData(env, id, 60, true);

		expect(data.history).toEqual([
			{ day: day(FIRST), total: (await marketCap(symbol))! },
			{ day: day(SECOND), total: (await marketCap(symbol))! },
		]);
	});

	test("reads no history for a private company", async () => {
		await get(`/?c=${PRIVATE[0].id}`, "Mozilla/5.0");

		expect(memory.trips).toHaveLength(1);
		expect(memory.trips[0]).toHaveLength(2);
	});

	test("reads no chart history for the plain-text page", async () => {
		const text = await (await get("/", "curl/8.5.0")).text();

		expect(memory.trips).toHaveLength(1);
		expect(memory.trips[0]).toHaveLength(2);
		expect(memory.trips[0].join()).not.toContain("totals");
		expect(text).toContain(`  ${money(combined(SECOND))}  `);
		expect(text).toContain("https://example.com/chip");
	});

	test("lists fewer stories on the plain-text page", async () => {
		for (let i = 0; i < 70; i++)
			insert(`meta/${i}`, Date.now() - i, ",meta,");

		const count = async (agent: string) =>
			(await (await get("/?c=meta", agent)).text())
				.split("https://example.com/meta/").length - 1;
		expect(await count("Mozilla/5.0")).toBe(60);
		expect(await count("curl/8.5.0")).toBe(20);
	});
});
