import { afterEach, beforeEach, describe, expect, mock, spyOn, test }
	from "bun:test";
import type { Database } from "bun:sqlite";
import { LISTED } from "../worker/companies";
import { board, history, news } from "../worker/data";
import { FEEDS } from "../worker/feeds";
import { sync } from "../worker/sync";
import { memoryDb } from "./d1";

const DAY = 24 * 60 * 60 * 1000;
// Quote times on two consecutive days of last week, which keeps them inside
// the year of history the page charts whenever the tests run.
const FIRST = (Math.floor(Date.now() / DAY) - 7) * DAY + 21 * 60 * 60 * 1000;
const SECOND = FIRST + DAY;
const SYMBOLS = new Set(LISTED.map((company) => company.symbol));

const realFetch = globalThis.fetch;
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
	return sync(env, slot * 2 * 60 * 1000);
}

// A pricing cycle is one run per listed company.
async function cycle(from = 0, count = LISTED.length): Promise<void>
{
	for (let slot = from; slot < from + count; slot++)
		await run(slot);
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
	const memory = memoryDb();
	db = memory.db;
	env = { DB: memory.DB, FINNHUB_API_KEY: "test" } as Env;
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
		expect(await history(env)).toEqual([]);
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
		expect(await news(env)).toEqual([stored]);
		expect(await news(env, "openai")).toEqual([stored]);
		expect(await news(env, "meta")).toEqual([]);
	});

	test("drops stories older than the retention window", async () => {
		db.query(`INSERT INTO news VALUES
			('https://example.com/old', 'Old', 'Example', ?1, ',nvidia,'),
			('https://example.com/new', 'New', 'Example', ?2, ',nvidia,')`)
			.run(Date.now() - 91 * DAY, Date.now() - 89 * DAY);
		await run(0);

		expect((await news(env)).map((item) => item.title)).toEqual(["New"]);
	});
});

describe("news", () => {
	test("returns the newest stories first, up to the limit", async () => {
		const insert = db.query(
			"INSERT INTO news VALUES (?1, ?2, 'Example', ?3, ?4)");
		insert.run("https://example.com/1", "One", 1000, ",nvidia,");
		insert.run("https://example.com/2", "Two", 3000, ",meta,nvidia,");
		insert.run("https://example.com/3", "Three", 2000, ",meta,");

		const titles = async (company?: string, limit?: number) =>
			(await news(env, company, limit)).map((item) => item.title);
		expect(await titles()).toEqual(["Two", "Three", "One"]);
		expect(await titles("nvidia")).toEqual(["Two", "One"]);
		expect(await titles(undefined, 2)).toEqual(["Two", "Three"]);
	});
});

describe("history", () => {
	test("charts a day once every listed company has a value", async () => {
		await cycle(0, LISTED.length - 1);
		expect(await history(env)).toEqual([]);

		await run(LISTED.length - 1);
		expect(await history(env))
			.toEqual([{ day: day(FIRST), total: combined(FIRST) }]);
	});

	test("follows the latest quote of the day", async () => {
		await cycle();
		const [before] = await history(env);
		quote = { ...quote, c: 120 };
		await run(LISTED.length + 1);

		const [after] = await history(env);
		expect(after.total).toBe(combined(FIRST));
		expect(after.total - before.total).toBe(20 * 10e6);
	});

	test("leaves out a day that is still missing a company", async () => {
		await cycle();
		quote = { ...quote, t: SECOND / 1000 };
		await cycle(LISTED.length, 3);

		expect((await history(env)).map((point) => point.day))
			.toEqual([day(FIRST)]);

		await cycle(LISTED.length + 3, LISTED.length - 3);
		expect(await history(env)).toEqual([
			{ day: day(FIRST), total: combined(FIRST) },
			{ day: day(SECOND), total: combined(SECOND) },
		]);
	});

	test("ignores companies that are no longer listed", async () => {
		await cycle();
		db.query("INSERT INTO history VALUES (?1, 'GONE', 5e12)")
			.run(day(FIRST));
		await cycle(LISTED.length);

		expect(await history(env))
			.toEqual([{ day: day(FIRST), total: combined(FIRST) }]);
	});

	test("sums the year again at the start of each cycle", async () => {
		await cycle();
		quote = { ...quote, t: SECOND / 1000 };
		await cycle(LISTED.length);
		// As if the first day had been summed for another list of companies.
		db.query("UPDATE totals SET listed = '[]', total = 1 WHERE day = ?1")
			.run(day(FIRST));

		await run(2 * LISTED.length + 1);
		expect((await history(env)).map((point) => point.day))
			.toEqual([day(SECOND)]);

		await run(2 * LISTED.length);
		expect(await history(env)).toEqual([
			{ day: day(FIRST), total: combined(FIRST) },
			{ day: day(SECOND), total: combined(SECOND) },
		]);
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
