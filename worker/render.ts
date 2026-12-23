import { COMPANIES, LISTED, PRIVATE, type Listed, type Private }
	from "./companies";
import { combined, type Board, type Item, type Point } from "./data";
import { FEEDS } from "./feeds";
import { change, day, escape, money, price, stamp } from "./format";
import { companyUrl, feedPath, ORIGIN } from "./urls";

// First 8 hex digits of each file's SHA-256; test/static.test.ts checks them.
export const ASSET_VERSIONS = {
	css: "6bde5936",
	js: "03c18ca3",
};

export interface Page {
	board: Board[];
	history: Point[];
	news: Item[];
	company?: string;
}

interface Meta {
	title: string;
	description: string;
	url: string;
	// The company the page is about, for its structured data.
	about?: string;
}

const HOME: Meta = {
	title: "sloptracker · ai market caps and news",
	description: "Market caps, private valuations and news for the " +
		"companies riding the AI boom.",
	url: `${ORIGIN}/`,
};

const SITE = { "@type": "WebSite", name: "sloptracker", url: HOME.url };

const NAMES = new Map(COMPANIES.map((company) => [company.id, company.name]));

function pageMeta(company?: string): Meta
{
	const listed = LISTED.find((c) => c.id === company);
	if (listed)
		return {
			title: `${listed.name} market cap and news · sloptracker`,
			description: "Market cap, daily change and the latest news " +
				`for ${listed.name}, ticker ${listed.symbol}.`,
			url: companyUrl(listed.id),
			about: listed.name,
		};

	const unlisted = PRIVATE.find((c) => c.id === company);
	if (unlisted)
		return {
			title: `${unlisted.name} valuation and news · sloptracker`,
			description: `${unlisted.name} was last valued at ` +
				`${money(unlisted.valuation)} (${unlisted.event}, ` +
				`${day(unlisted.date)}). This page tracks the latest ` +
				`news about ${unlisted.name}.`,
			url: companyUrl(unlisted.id),
			about: unlisted.name,
		};

	return HOME;
}

function schema(meta: Meta): object
{
	if (!meta.about)
		return {
			...SITE,
			description: meta.description,
			publisher: {
				"@type": "Person",
				name: "stackrot",
				url: "https://stackrot.dev/",
			},
		};

	return {
		"@type": "WebPage",
		name: meta.title,
		url: meta.url,
		description: meta.description,
		isPartOf: SITE,
		about: { "@type": "Organization", name: meta.about },
	};
}

// Escaping "<" stops the JSON from ever closing its script element.
function structuredData(meta: Meta): string
{
	const json = JSON.stringify({
		"@context": "https://schema.org",
		...schema(meta),
	}).replace(/</g, "\\u003c");
	return `<script type="application/ld+json">${json}</script>`;
}

function time(ms: number): string
{
	const iso = new Date(ms).toISOString();
	return `<time datetime="${iso}" data-local>${stamp(ms)} utc</time>`;
}

function delta(fraction: number | null): string
{
	if (fraction === null)
		return `<span class="delta">${change(fraction)}</span>`;

	const up = fraction >= 0;
	return `<span class="delta ${up ? "up" : "down"}">` +
		`<span aria-hidden="true">${up ? "▲" : "▼"}</span> ` +
		`${change(fraction)}</span>`;
}

function chart(points: Point[], subject: string): string
{
	if (points.length < 2) {
		const since = points[0] ? ` began ${day(points[0].day)}` : "";
		return `<p class="note">history${since}; the chart draws ` +
			`once two trading days are in.</p>`;
	}

	const width = 640;
	const height = 140;
	const totals = points.map((p) => p.total);
	const low = Math.min(...totals);
	const high = Math.max(...totals);
	const span = high - low || high * 0.01;
	const x = (i: number) => (i / (points.length - 1)) * width;
	const y = (v: number) => 8 + (1 - (v - low) / span) * (height - 16);
	const line = points
		.map((p, i) => `${x(i).toFixed(1)},${y(p.total).toFixed(1)}`)
		.join(" ");
	const first = points[0];
	const last = points[points.length - 1];
	const label = `${escape(subject)} market cap from ${day(first.day)} ` +
		`(${money(first.total)}) to ${day(last.day)} (${money(last.total)}), ` +
		`ranging from ${money(low)} to ${money(high)}.`;

	return `<figure class="chart">
<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${label}"
	preserveAspectRatio="none">
<polygon class="area" points="0,${height} ${line} ${width},${height}"/>
<polyline class="line" points="${line}" vector-effect="non-scaling-stroke"/>
</svg>
<figcaption><span>${day(first.day)}</span>` +
		`<span>${money(low)} to ${money(high)}</span>` +
		`<span>${day(last.day)}</span></figcaption>
</figure>`;
}

function stats(entries: Array<[string, string]>): string
{
	const items = entries.map(([name, value]) =>
		`<div><dt>${name}</dt> <dd>${value}</dd></div>`);
	return `<dl class="stats">${items.join("\n")}</dl>`;
}

function listedSection(page: Page): string
{
	const rows = page.board;
	if (!rows.length)
		return `<section class="section" aria-labelledby="listed-heading">
<h2 id="listed-heading">listed</h2>
<p class="note">waiting for the first quotes.</p>
</section>`;

	const total = rows.reduce((sum, row) => sum + row.marketCap, 0);
	const quotedAt = Math.max(...rows.map((row) => row.quotedAt));
	const body = rows.map((row, i) => `<tr>
<td class="rank">${String(i + 1).padStart(2, "0")}</td>
<td><a href="/?c=${row.company.id}">${escape(row.company.name)}</a></td>
<td class="ticker">${row.company.symbol}</td>
<td class="num">${money(row.marketCap)}</td>
<td class="num">${delta(row.change)}</td>
<td class="num">${delta(row.week)}</td>
<td class="num month">${delta(row.month)}</td>
<td class="num price">${price(row.price)}</td>
</tr>`).join("\n");

	return `<section class="section" aria-labelledby="listed-heading">
<h2 id="listed-heading">listed</h2>
<p class="headline"><span class="figure">${money(total)}</span>
${delta(combined(rows, "change"))}</p>
<p class="note">combined market cap of ${rows.length} companies, ` +
		`priced ${time(quotedAt)}</p>
${stats([
		["1w", delta(combined(rows, "week"))],
		["1m", delta(combined(rows, "month"))],
	])}
${chart(page.history, "Combined")}
<table class="board">
<thead><tr><th scope="col" class="rank"><span class="sr">rank</span>#</th>
<th scope="col">company</th><th scope="col" class="ticker">ticker</th>
<th scope="col" class="num">market cap</th>
<th scope="col" class="num">1d</th>
<th scope="col" class="num">1w</th>
<th scope="col" class="num month">1m</th>
<th scope="col" class="num price">price</th></tr></thead>
<tbody>
${body}
</tbody>
</table>
</section>`;
}

function byValuation(): Private[]
{
	return [...PRIVATE].sort((a, b) => b.valuation - a.valuation);
}

// Links a valuation to the report it came from.
function report(company: Private): string
{
	return `<a href="${escape(company.source)}" rel="noopener">` +
		`↳ ${escape(company.event)}, ${day(company.date)}</a>`;
}

function privateSection(): string
{
	if (!PRIVATE.length)
		return "";

	const rows = byValuation();
	const total = rows.reduce((sum, row) => sum + row.valuation, 0);
	const body = rows.map((row) => `<tr>
<td><a href="/?c=${row.id}">${escape(row.name)}</a></td>
<td class="num">${money(row.valuation)}</td>
<td class="event">${report(row)}</td>
</tr>`).join("\n");

	return `<section class="section" aria-labelledby="private-heading">
<h2 id="private-heading">private</h2>
<p class="headline"><span class="figure">${money(total)}</span></p>
<p class="note">combined last reported valuation of ${rows.length} ` +
		`private companies</p>
<table class="board">
<thead><tr><th scope="col">company</th>
<th scope="col" class="num">valuation</th>
<th scope="col" class="event">reported</th></tr></thead>
<tbody>
${body}
</tbody>
</table>
</section>`;
}

function listedCompany(page: Page, company: Listed): string
{
	const rank = page.board.findIndex((row) => row.company === company);
	const heading = `<h2 id="company-heading">${escape(company.name)} · ` +
		`${company.symbol}</h2>`;
	if (rank === -1)
		return `${heading}
<p class="note">waiting for the first quote.</p>`;

	const row = page.board[rank];
	return `${heading}
<p class="headline"><span class="figure">${money(row.marketCap)}</span>
${delta(row.change)}</p>
<p class="note">market cap, priced ${time(row.quotedAt)}</p>
${stats([
		["1w", delta(row.week)],
		["1m", delta(row.month)],
		["price", price(row.price)],
		["rank", `${rank + 1} of ${page.board.length} listed`],
	])}
${chart(page.history, company.name)}`;
}

function privateCompany(company: Private): string
{
	const rows = byValuation();
	return `<h2 id="company-heading">${escape(company.name)}</h2>
<p class="headline"><span class="figure">${money(company.valuation)}</span></p>
<p class="note">last reported valuation</p>
${stats([
		["reported", report(company)],
		["rank", `${rows.indexOf(company) + 1} of ${rows.length} private`],
	])}`;
}

function companySection(page: Page, id: string): string
{
	const listed = LISTED.find((company) => company.id === id);
	const unlisted = PRIVATE.find((company) => company.id === id);
	const body = listed ? listedCompany(page, listed)
		: unlisted ? privateCompany(unlisted) : "";
	return `<section class="section" aria-labelledby="company-heading">
${body}
</section>`;
}

function filters(current?: string): string
{
	const link = (href: string, label: string, active: boolean) =>
		`<a href="${href}"${active ? ' aria-current="page"' : ""}>${label}</a>`;
	const links = [
		link("/#news", "all", !current),
		...COMPANIES.map((c) =>
			link(`/?c=${c.id}`, escape(c.name), c.id === current)),
	];
	return `<nav class="filters" aria-label="Companies">` +
		`${links.join("\n")}</nav>`;
}

function newsSection(page: Page): string
{
	const items = page.news.map((item) => {
		const tags = item.companies
			.map((id) => NAMES.get(id))
			.filter(Boolean)
			.map((name) => escape(name!).toLowerCase())
			.join(" · ");
		return `<li>
<p class="meta">${time(item.publishedAt)} · ${escape(item.source)}</p>
<a href="${escape(item.url)}" rel="noopener">${escape(item.title)}</a>
<p class="tags">${tags}</p>
</li>`;
	}).join("\n");

	const heading = page.company
		? `news · ${escape(NAMES.get(page.company)!.toLowerCase())}`
		: "news";
	return `<section class="section" id="news" aria-labelledby="news-heading">
<h2 id="news-heading">${heading}</h2>
<p class="note"><a href="${feedPath(page.company)}">↳ rss</a></p>
${filters(page.company)}
${items ? `<ol class="stories">\n${items}\n</ol>`
		: `<p class="note">no stories yet.</p>`}
</section>`;
}

function hints(): string
{
	const sources = FEEDS.map((feed) => escape(feed.source)).join(", ");
	return `<section class="section hints" aria-label="Sources and endpoints">
<p><span class="prompt" aria-hidden="true">$</span> curl ${ORIGIN}</p>
<p><span class="prompt" aria-hidden="true">$</span> curl "${ORIGIN}/?c=nvidia"</p>
<p><span class="prompt" aria-hidden="true">$</span> curl ${ORIGIN}/api/companies</p>
<p><span class="prompt" aria-hidden="true">$</span> curl "${ORIGIN}/api/news?c=nvidia"</p>
<p><span class="prompt" aria-hidden="true">$</span> curl "${ORIGIN}/feed.xml?c=nvidia"</p>
<p class="sources">quotes and share counts from Finnhub. news from the ` +
		`RSS feeds of ${sources}. 1w and 1m are changes in market cap. ` +
		`private valuations link to their report. ` +
		`not investment advice.</p>
<button id="cycle-phosphor" class="phosphor-control" type="button" hidden>` +
		`↳ phosphor: amber</button>
</section>`;
}

function breadcrumb(company?: string): string
{
	const site = `<a href="https://stackrot.dev">stackrot.dev</a> / `;
	if (!company)
		return `${site}slop`;
	return `${site}<a href="/">slop</a> / ` +
		escape(NAMES.get(company)!.toLowerCase());
}

export function renderSitemap(): string
{
	const urls = [HOME.url, ...COMPANIES.map((c) => companyUrl(c.id))];
	const entries = urls.map((url) => `<url><loc>${url}</loc></url>`);
	return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.join("\n")}
</urlset>
`;
}

export function renderPage(page: Page): string
{
	const meta = pageMeta(page.company);
	const title = escape(meta.title);
	const description = escape(meta.description);
	const feedTitle = meta.about
		? `${escape(meta.about)} news` : "sloptracker news";
	const top = page.company
		? companySection(page, page.company)
		: `${listedSection(page)}\n${privateSection()}`;
	return `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="${description}">
<meta name="theme-color" content="#080806">
<link rel="canonical" href="${meta.url}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:type" content="website">
<meta property="og:url" content="${meta.url}">
<meta property="og:image" content="${ORIGIN}/icon.png">
<meta name="twitter:card" content="summary">
<title>${title}</title>
<link rel="icon" href="/favicon.ico" sizes="48x48">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/icon.png">
<link rel="alternate" type="application/rss+xml" title="${feedTitle}"` +
		` href="${feedPath(page.company)}">
<link rel="stylesheet" href="/styles.css?v=${ASSET_VERSIONS.css}">
<script src="/site.js?v=${ASSET_VERSIONS.js}" defer></script>
${structuredData(meta)}
</head>
<body>
<div class="overlay grain" aria-hidden="true"></div>
<div class="overlay scanlines" aria-hidden="true"></div>
<div class="overlay vignette" aria-hidden="true"></div>
<main>
<div class="content">
<p class="login-line">${breadcrumb(page.company)}</p>
<h1 class="title">sloptracker<span class="cursor" aria-hidden="true">_</span></h1>
<p class="tagline">ai market caps · valuations · news</p>
<div class="divider" aria-hidden="true"></div>
${top}
<div class="divider" aria-hidden="true"></div>
${newsSection(page)}
<div class="divider" aria-hidden="true"></div>
${hints()}
</div>
</main>
<span class="stack-addr" id="stack-addr" aria-hidden="true">0x7ffd00000000</span>
<span class="phosphor-status" id="phosphor-status" role="status" aria-live="polite"></span>
</body>
</html>
`;
}
