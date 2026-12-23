import { describe, expect, test } from "bun:test";
import { COMPANIES, LISTED, PRIVATE } from "../worker/companies";
import type { Board, Item } from "../worker/data";
import { renderPage } from "../worker/render";
import { renderText } from "../worker/text";
import worker from "../worker/index";

function structuredData(html: string): Record<string, unknown>
{
	const match = html.match(
		/<script type="application\/ld\+json">(.*?)<\/script>/s);
	return JSON.parse(match![1]);
}

const board: Board[] = [{
	company: LISTED[0],
	price: 200,
	marketCap: 4.82e12,
	change: -0.0317,
	week: 0.0512,
	month: null,
	quotedAt: Date.UTC(2026, 10, 4, 21),
}];

const news: Item[] = [{
	url: "https://example.com/a?x=1&y=2",
	title: "Nvidia <script>alert(1)</script>",
	source: "Example",
	publishedAt: Date.UTC(2026, 10, 5, 9, 5),
	companies: ["nvidia"],
}];

describe("render", () => {
	test("escapes feed text in HTML", () => {
		const html = renderPage({ board, history: [], news });

		expect(html).toContain("Nvidia &lt;script&gt;alert(1)&lt;/script&gt;");
		expect(html).toContain('href="https://example.com/a?x=1&amp;y=2"');
		expect(html).not.toContain("<script>alert");
	});

	test("shows market caps and day changes", () => {
		const html = renderPage({ board, history: [], news: [] });

		expect(html).toContain("$4.82T");
		expect(html).toContain("-3.17%");
		expect(html).toContain("+5.12%");
		expect(html).toContain('<span class="delta">n/a</span>');
		expect(html).toContain("no stories yet.");
	});

	test("draws the chart once there are two days", () => {
		const history = [
			{ day: "2026-11-03", total: 23e12 },
			{ day: "2026-11-04", total: 23.4e12 },
		];
		const html = renderPage({ board, history, news: [] });

		expect(html).toContain("<polyline");
		expect(html).toContain("3 nov 2026");
	});

	test("gives each company page its own title and canonical", () => {
		const company = PRIVATE[0];
		const html = renderPage({ board, history: [], news: [],
			company: company.id });

		expect(html).toContain(
			`<title>${company.name} valuation and news · sloptracker</title>`);
		expect(html).toContain('<link rel="canonical" ' +
			`href="https://slop.stackrot.dev/?c=${company.id}">`);
		expect(html).toContain(`${company.name} was last valued at`);
	});

	test("describes each page in structured data", () => {
		const home = renderPage({ board, history: [], news: [] });
		const page = renderPage({ board, history: [], news: [],
			company: LISTED[0].id });

		expect(structuredData(home)).toMatchObject({ "@type": "WebSite" });
		expect(structuredData(page)).toMatchObject({
			"@type": "WebPage",
			url: `https://slop.stackrot.dev/?c=${LISTED[0].id}`,
			about: { "@type": "Organization", name: LISTED[0].name },
		});
	});

	test("renders a plain-text board for the terminal", () => {
		const text = renderText(board, news);

		expect(text).toContain("01  Nvidia          NVDA        $4.82T" +
			"    -3.17%    +5.12%       n/a");
		expect(text).toContain("5 nov 09:05 utc · Example · Nvidia");
	});

	test("leaves removed companies out of plain-text stories", () => {
		const tagged = (companies: string[]) => ({ ...news[0], companies });
		const text = renderText(board,
			[tagged(["nvidia", "removed"]), tagged(["removed"])]);

		expect(text).toContain("5 nov 09:05 utc · Example · Nvidia\n");
		expect(text).toContain("5 nov 09:05 utc · Example\n");
	});
});

describe("routing", () => {
	const env = {} as Env;

	test("rejects other methods", async () => {
		const response = await worker.fetch(
			new Request("https://slop.stackrot.dev/", { method: "POST" }), env);

		expect(response.status).toBe(405);
	});

	test("returns JSON 404 for unknown API paths", async () => {
		const response = await worker.fetch(
			new Request("https://slop.stackrot.dev/api/nope"), env);

		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ error: "not found" });
	});

	test("lists every company page in the sitemap", async () => {
		const response = await worker.fetch(
			new Request("https://slop.stackrot.dev/sitemap.xml"), env);
		const xml = await response.text();

		expect(response.headers.get("content-type"))
			.toStartWith("application/xml");
		expect(xml).toContain("<loc>https://slop.stackrot.dev/</loc>");
		for (const company of COMPANIES)
			expect(xml).toContain(
				`<loc>https://slop.stackrot.dev/?c=${company.id}</loc>`);
	});
});
