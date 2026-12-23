import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { COMPANIES, LISTED, PRIVATE, SYMBOLS } from "../worker/companies";
import { FEEDS } from "../worker/feeds";
import { FEED_GROUPS, NEWS_WINDOW, RUN_INTERVAL, SHARE_GROUPS, SWEEP_INTERVAL }
	from "../worker/sync";

function file(path: string): string
{
	return readFileSync(`${import.meta.dir}/../${path}`, "utf8");
}

// Any other path is served from public/ without running the Worker.
test("every route the Worker handles is sent to it", () => {
	const routes = [...file("worker/index.ts").matchAll(/case "([^"]+)":/g)]
		.map(([, path]) => path.startsWith("/api/") ? "/api/*" : path);
	const [, list] = file("wrangler.jsonc")
		.match(/"run_worker_first": (\[[^\]]*\])/)!;

	expect([...new Set(routes)].sort()).toEqual(JSON.parse(list).sort());
});

// The job rotation counts cron runs, so it has to know how often they fire.
describe("cron", () => {
	const minutes = RUN_INTERVAL / 60_000;

	test("fires as often as the job rotation expects", () => {
		expect(file("wrangler.jsonc"))
			.toContain(`"crons": ["*/${minutes} * * * *"]`);
	});

	test("matches the times and feeds in the README", () => {
		const readme = file("README.md");
		const groups = [...Array(SHARE_GROUPS).keys()].join(" ");

		expect(readme).toContain(`runs every ${minutes} minutes`);
		expect(readme).toContain(
			`fetched every ${FEED_GROUPS * minutes} minutes`);
		expect(readme).toContain(`needs ${SHARE_GROUPS} runs`);
		expect(readme).toContain(
			`the whole year again every ${SWEEP_INTERVAL / 60_000} minutes`);
		expect(readme).toContain(`about ${minutes} minutes old at most`);
		expect(readme).toContain(`and ${2 * minutes} after one failed quote`);
		expect(readme).toContain(`for i in ${groups}; do curl ` +
			`"localhost:8787/cdn-cgi/handler/scheduled?time=$((i * ${RUN_INTERVAL}))"`);
		for (const feed of FEEDS)
			expect(readme).toContain(feed.source);
	});

	// A story is only parsed while it is newer than NEWS_WINDOW.
	test("survives several failed fetches of a feed", () => {
		expect(5 * FEED_GROUPS * RUN_INTERVAL).toBeLessThan(NEWS_WINDOW);
	});

	// A local run can land in the same minute as the live one, so each
	// stays under half of the free tier's 60 calls.
	test("stays within Finnhub's rate limit", () => {
		const calls = LISTED.length + Math.ceil(LISTED.length / SHARE_GROUPS);

		expect(calls).toBeLessThanOrEqual(30);
		expect(file("README.md")).toContain(`makes ${calls} calls at most`);
	});
});

// Ids go into URLs, the sitemap and a comma-separated column as they are,
// and dates are printed without being parsed.
describe("companies", () => {
	test("have unique ids that are safe in a URL and a list", () => {
		const ids = COMPANIES.map((company) => company.id);

		expect(new Set(ids).size).toBe(ids.length);
		for (const id of ids)
			expect(id).toMatch(/^[a-z0-9-]+$/);
	});

	// Stored totals are matched on this list, so its order must not follow
	// the order companies happen to be listed in.
	test("have unique tickers, kept in a fixed order for the totals", () => {
		const symbols = LISTED.map((company) => company.symbol);

		expect(new Set(symbols).size).toBe(symbols.length);
		expect(JSON.parse(SYMBOLS)).toEqual([...symbols].sort());
	});

	test("give each valuation a real date and a web source", () => {
		for (const company of PRIVATE) {
			expect(company.valuation).toBeGreaterThan(0);
			expect(company.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
			expect(new Date(company.date).toISOString())
				.toStartWith(company.date);
			expect(company.source).toStartWith("https://");
		}
	});
});
