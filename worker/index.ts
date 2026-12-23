import { PRIVATE } from "./companies";
import { board, freshness, isCompany, news, pageData } from "./data";
import { renderPage, renderSitemap } from "./render";
import { renderRss } from "./rss";
import { sync } from "./sync";
import { renderText } from "./text";

const SECURITY_HEADERS = {
	"referrer-policy": "strict-origin-when-cross-origin",
	"strict-transport-security": "max-age=63072000; includeSubDomains; preload",
	"x-content-type-options": "nosniff",
	"x-frame-options": "DENY",
	"permissions-policy": "camera=(), microphone=(), geolocation=()",
} as const;

const CACHE = "public, max-age=60";

// How many stories each kind of response lists.
const STORIES = { html: 60, text: 20, json: 100, rss: 60 } as const;

function isCli(ua: string | null): boolean
{
	return !!ua && /curl|wget|httpie|libfetch/i.test(ua);
}

// Cloudflare copies this per-response nonce onto the bot-detection scripts
// it injects, so they run without allowing arbitrary inline scripts.
function policy(): string
{
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	const nonce = btoa(String.fromCharCode(...bytes));
	return [
		"default-src 'self'",
		"base-uri 'none'",
		`script-src 'nonce-${nonce}' 'self' https://static.cloudflareinsights.com`,
		"style-src 'self'",
		"img-src 'self'",
		"connect-src 'self' https://cloudflareinsights.com",
		"object-src 'none'",
		"frame-ancestors 'none'",
		"form-action 'self'",
		"upgrade-insecure-requests",
	].join("; ");
}

function json(body: unknown, status = 200): Response
{
	return new Response(JSON.stringify(body, null, "\t") + "\n", {
		status,
		headers: {
			...SECURITY_HEADERS,
			"access-control-allow-origin": "*",
			"cache-control": status === 200 ? CACHE : "no-store",
			"content-type": "application/json; charset=utf-8",
		},
	});
}

async function companies(env: Env): Promise<Response>
{
	const rows = await board(env);
	const fraction = (value: number | null) =>
		value === null ? null : Number(value.toFixed(6));
	return json({
		listed: rows.map((row) => ({
			id: row.company.id,
			name: row.company.name,
			symbol: row.company.symbol,
			price: row.price,
			market_cap: Math.round(row.marketCap),
			change: fraction(row.change),
			change_1w: fraction(row.week),
			change_1m: fraction(row.month),
			quoted_at: new Date(row.quotedAt).toISOString(),
		})),
		private: PRIVATE.map((company) => ({
			id: company.id,
			name: company.name,
			valuation: company.valuation,
			event: company.event,
			date: company.date,
			source: company.source,
		})),
	});
}

async function stories(env: Env, company?: string): Promise<Response>
{
	const items = await news(env, company, STORIES.json);
	return json({
		items: items.map((item) => ({
			title: item.title,
			url: item.url,
			source: item.source,
			published_at: new Date(item.publishedAt).toISOString(),
			companies: item.companies,
		})),
	});
}

async function status(env: Env): Promise<Response>
{
	const fresh = await freshness(env);
	const iso = (ms: number | null) => ms ? new Date(ms).toISOString() : null;
	return json({
		version: env.CF_VERSION_METADATA.tag || env.CF_VERSION_METADATA.id,
		priced_at: iso(fresh.pricedAt),
		oldest_quote: iso(fresh.oldestQuote),
		latest_story: iso(fresh.latestStory),
	});
}

function xml(body: string, type: string): Response
{
	return new Response(body, {
		headers: {
			...SECURITY_HEADERS,
			"cache-control": CACHE,
			"content-type": `${type}; charset=utf-8`,
		},
	});
}

async function rss(env: Env, company?: string): Promise<Response>
{
	const items = await news(env, company, STORIES.rss);
	return xml(renderRss(items, company), "application/rss+xml");
}

async function home(request: Request, env: Env, company?: string)
	: Promise<Response>
{
	if (isCli(request.headers.get("user-agent"))) {
		const data = await pageData(env, company, STORIES.text, false);
		return new Response(renderText(data.board, data.news, company), {
			headers: {
				...SECURITY_HEADERS,
				"cache-control": CACHE,
				"content-type": "text/plain; charset=utf-8",
				vary: "user-agent",
			},
		});
	}

	const data = await pageData(env, company, STORIES.html, true);
	return new Response(renderPage({ ...data, company }), {
		headers: {
			...SECURITY_HEADERS,
			"cache-control": CACHE,
			"content-security-policy": policy(),
			"content-type": "text/html; charset=utf-8",
			vary: "user-agent",
		},
	});
}

async function route(request: Request, env: Env): Promise<Response>
{
	const url = new URL(request.url);
	const param = url.searchParams.get("c");
	const company = isCompany(param) ? param : undefined;
	// The page falls back to the home page for a company it doesn't know,
	// but a script should hear about its typo.
	const unknown = !!param && !company;

	// Only the paths under run_worker_first in wrangler.jsonc reach the
	// Worker. The rest are served from public/ without running it, so a
	// new route has to be listed there as well.
	switch (url.pathname) {
	case "/":
		return home(request, env, company);
	case "/api/companies":
		return companies(env);
	case "/api/news":
		return unknown
			? json({ error: "unknown company" }, 404)
			: stories(env, company);
	case "/api/status":
		return status(env);
	case "/feed.xml":
		return unknown
			? json({ error: "unknown company" }, 404)
			: rss(env, company);
	case "/sitemap.xml":
		return xml(renderSitemap(), "application/xml");
	default:
		return url.pathname.startsWith("/api/")
			? json({ error: "not found" }, 404)
			: env.ASSETS.fetch(request);
	}
}

export default {
	async fetch(request, env): Promise<Response> {
		if (request.method !== "GET" && request.method !== "HEAD")
			return new Response(null, {
				status: 405,
				headers: { ...SECURITY_HEADERS, allow: "GET, HEAD" },
			});
		return route(request, env);
	},

	async scheduled(controller, env, ctx): Promise<void> {
		ctx.waitUntil(sync(env, controller.scheduledTime));
	},
} satisfies ExportedHandler<Env>;
