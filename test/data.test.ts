import { afterEach, beforeEach, describe, expect, mock, spyOn, test }
	from "bun:test";
import type { Database } from "bun:sqlite";
import { LISTED } from "../worker/companies";
import { board, pageData, news as stories } from "../worker/data";
import { FEEDS } from "../worker/feeds";
import { money } from "../worker/format";
import worker from "../worker/index";
import { RUN_INTERVAL, sync } from "../worker/sync";
import { MemoryDb } from "./d1";

const DAY = 24 * 60 * 60 * 1000;
// Quote times on two consecutive days of last week, which keeps them inside
// the year of history the page charts whenever the tests run.
const FIRST = (Math.floor(Date.now() / DAY) - 7) * DAY + 21 * 60 * 60 * 1000;
const SECOND = FIRST + DAY;
const SYMBOLS = new Set(LISTED.map((company) => company.symbol));

const realFetch = globalThis.fetch;
let memory: MemoryDb;
let db: Database;
let env: Env;
// What the stubbed Finnhub and feeds return.
let quote: { c: number; pc: number; t: number };
let profile: { shareOutstanding?: number };
let feed: string;

function day(ms: number): string
{
	return new Date(ms).toISOString().slice(0, 10);
}

function rss(title: string, link: string, at: number): string
{
	return `<rss><channel><item><title>${title}</title><link>${link}</link>` +
		`<pubDate>${new Date(at).toUTCString()}</pubDate></item></channel></rss>`;
}

// Runs the cron for one slot. Slot n prices company n and fetches feed n,
// each counted round its own list.
function run(slot: number): Promise<void>
{
	return sync(env, slot * RUN_INTERVAL);
}

// A pricing cycle is one run per listed company.
async function cycle(from = 0, count = LISTED.length): Promise<void>
{
	for (let slot = from; slot < from + count; slot++)
		await run(slot);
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
	spyOn(console, "error").mockImplementation(() => {});
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.includes("/quote?"))
			return Response.json(quote);
		if (url.includes("/stock/profile2?"))
			return Response.json(profile);
		return new Response(feed);
	}) as typeof fetch;
});

afterEach(() => {
	globalThis.fetch = realFetch;
	mock.restore();
});

describe("sync", () => {
	test("prices one company per run", async () => {
		await run(0);

		expect(await board(env)).toEqual([{
			company: LISTED[0],
			price: 100,
			marketCap: 100 * 10e6,
			change: 0.25,
			quotedAt: FIRST,
		}]);
	});

	test("converts home-listing share counts for ADRs", async () => {
		const adr = LISTED.findIndex((company) => company.adrRatio);
		await run(adr);

		const [row] = await board(env);
		expect(row.marketCap).toBe(100 * 10e6 / LISTED[adr].adrRatio!);
	});

	test("keeps the stored share count when the profile fails", async () => {
		await run(0);
		profile = {};
		quote = { ...quote, c: 110 };
		await run(LISTED.length);

		const [row] = await board(env);
		expect(row.marketCap).toBe(110 * 10e6);
		expect(console.error).toHaveBeenCalledWith(
			`profile ${LISTED[0].symbol}: no share count`);
	});

	test("stores nothing for an empty quote", async () => {
		quote = { c: 0, pc: 0, t: 0 };
		await run(0);

		expect(await board(env)).toEqual([]);
		expect(await history()).toEqual([]);
		expect(console.error).toHaveBeenCalledWith(
			`quote ${LISTED[0].symbol}: Error: empty quote`);
	});

	test("stores stories once, tagged with their companies", async () => {
		const at = Date.now() - 60_000;
		feed = rss("Nvidia and OpenAI sign a deal", "https://example.com/a", at);
		await run(0);
		await run(FEEDS.length);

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

	test("drops stories older than the retention window", async () => {
		insert("old", Date.now() - 91 * DAY, ",nvidia,");
		insert("new", Date.now() - 89 * DAY, ",nvidia,");
		await run(0);

		expect((await news()).map((item) => item.title)).toEqual(["new"]);
		expect(db.query("SELECT url FROM news_companies").all())
			.toEqual([{ url: "https://example.com/new" }]);
	});

	test("lists a story once when its feed changes the date", async () => {
		const at = Date.now() - 120_000;
		feed = rss("Nvidia ships", "https://example.com/a", at);
		await run(0);
		feed = rss("Nvidia ships", "https://example.com/a", at + 60_000);
		await run(FEEDS.length);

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
		await cycle(0, LISTED.length - 1);
		expect(await history()).toEqual([]);

		await run(LISTED.length - 1);
		expect(await history())
			.toEqual([{ day: day(FIRST), total: combined(FIRST) }]);
	});

	test("follows the latest quote of the day", async () => {
		await cycle();
		const [before] = await history();
		quote = { ...quote, c: 120 };
		await run(LISTED.length + 1);

		const [after] = await history();
		expect(after.total).toBe(combined(FIRST));
		expect(after.total - before.total).toBe(20 * 10e6);
	});

	test("leaves out a day that is still missing a company", async () => {
		await cycle();
		quote = { ...quote, t: SECOND / 1000 };
		await cycle(LISTED.length, 3);

		expect((await history()).map((point) => point.day))
			.toEqual([day(FIRST)]);

		await cycle(LISTED.length + 3, LISTED.length - 3);
		expect(await history()).toEqual([
			{ day: day(FIRST), total: combined(FIRST) },
			{ day: day(SECOND), total: combined(SECOND) },
		]);
	});

	test("ignores companies that are no longer listed", async () => {
		await cycle();
		db.query("INSERT INTO history VALUES (?1, 'GONE', 5e12)")
			.run(day(FIRST));
		quote = { ...quote, c: 120 };
		await run(LISTED.length + 1);

		const [point] = await history();
		expect(point.total).toBe(combined(FIRST));
		expect(point.total).toBeLessThan(5e12);
	});

	test("charts the last year only", async () => {
		const old = FIRST - 400 * DAY;
		quote = { ...quote, t: old / 1000 };
		await cycle();
		quote = { ...quote, t: FIRST / 1000 };
		await cycle(LISTED.length);

		expect(db.query("SELECT day FROM totals ORDER BY day").all())
			.toEqual([{ day: day(old) }, { day: day(FIRST) }]);
		expect((await history()).map((point) => point.day))
			.toEqual([day(FIRST)]);
	});

	test("sums the year again at the start of each cycle", async () => {
		const old = FIRST - 350 * DAY;
		quote = { ...quote, t: old / 1000 };
		await cycle();
		quote = { ...quote, t: FIRST / 1000 };
		await cycle(LISTED.length);
		// As if the old day had been summed for another list of companies.
		db.query("UPDATE totals SET listed = '[]' WHERE day = ?1")
			.run(day(old));

		await run(2 * LISTED.length + 1);
		expect((await history()).map((point) => point.day))
			.toEqual([day(FIRST)]);

		await run(2 * LISTED.length);
		expect(await history()).toEqual([
			{ day: day(old), total: combined(old) },
			{ day: day(FIRST), total: combined(FIRST) },
		]);
	});

	test("sums the year again without a quote for the first company",
		async () => {
			await cycle();
			db.query("UPDATE totals SET listed = '[]'").run();
			quote = { c: 0, pc: 0, t: 0 };
			await run(LISTED.length);

			expect(await history())
				.toEqual([{ day: day(FIRST), total: combined(FIRST) }]);
		});

	test("only writes a total when it changes", async () => {
		await cycle();
		db.exec(`CREATE TEMP TABLE rewrites (day TEXT);
			CREATE TEMP TRIGGER rewrite AFTER UPDATE ON totals
			BEGIN INSERT INTO rewrites VALUES (new.day); END`);
		const rewrites = () => db.query("SELECT day FROM rewrites").all();

		await cycle(LISTED.length);
		expect(rewrites()).toEqual([]);

		quote = { ...quote, c: 120 };
		await run(2 * LISTED.length + 1);
		expect(rewrites()).toEqual([{ day: day(FIRST) }]);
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
		await cycle(0, LISTED.length - 1);
		expect((await status()).oldest_quote).toBeNull();

		await run(LISTED.length - 1);
		expect((await status()).oldest_quote).not.toBeNull();
	});

	test("has no oldest quote while a company has no share count",
		async () => {
			profile = {};
			await run(0);
			profile = { shareOutstanding: 10 };
			await cycle(1, LISTED.length - 1);
			expect((await status()).oldest_quote).toBeNull();

			await run(LISTED.length);
			expect((await status()).oldest_quote).not.toBeNull();
		});

	test("shows when one company has stopped being priced", async () => {
		spyOn(Date, "now").mockReturnValue(start);
		await cycle();
		// An hour on, the market is closed, so the quotes have not moved,
		// and the profiles fail. Every company but the third is priced.
		spyOn(Date, "now").mockReturnValue(start + HOUR);
		profile = {};
		await cycle(LISTED.length, 2);
		await cycle(LISTED.length + 3, LISTED.length - 3);

		expect(await status()).toEqual({
			version: "v1",
			priced_at: new Date(FIRST).toISOString(),
			oldest_quote: new Date(start).toISOString(),
			latest_story: null,
		});

		await run(LISTED.length + 2);
		expect((await status()).oldest_quote)
			.toBe(new Date(start + HOUR).toISOString());
	});

	test("ignores quotes left behind by a removed company", async () => {
		spyOn(Date, "now").mockReturnValue(start);
		db.query("INSERT INTO quotes (symbol, quoted_at, fetched_at, " +
			"shares) VALUES ('GONE', 1, 1, 1)").run();
		await cycle();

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
	});
});

describe("pages", () => {
	beforeEach(async () => {
		feed = rss("Nvidia ships a chip", "https://example.com/chip",
			Date.now() - 60_000);
		await cycle();
		quote = { ...quote, t: SECOND / 1000 };
		await cycle(LISTED.length);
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
