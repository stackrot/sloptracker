import { COMPANIES } from "./companies";
import type { Item } from "./data";
import { escape } from "./format";
import { companyUrl, feedPath, ORIGIN } from "./urls";

const NAMES = new Map(COMPANIES.map((company) => [company.id, company.name]));

function entry(item: Item): string
{
	const names = item.companies
		.map((id) => NAMES.get(id))
		.filter((name) => name !== undefined);
	const categories = names
		.map((name) => `<category>${escape(name)}</category>`);
	const description = [item.source, names.join(", ")]
		.filter(Boolean)
		.join(" · ");
	return `<item>
<title>${escape(item.title)}</title>
<link>${escape(item.url)}</link>
<guid>${escape(item.url)}</guid>
<pubDate>${new Date(item.publishedAt).toUTCString()}</pubDate>
<description>${escape(description)}</description>
${categories.join("\n")}
</item>`;
}

export function renderRss(news: Item[], company?: string): string
{
	const name = company && NAMES.get(company);
	const title = name ? `${name} news · sloptracker` : "sloptracker news";
	const subject = name ?? "the companies riding the AI boom";
	const link = company ? companyUrl(company) : `${ORIGIN}/`;
	return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
<title>${escape(title)}</title>
<link>${link}</link>
<description>News about ${escape(subject)}.</description>
<language>en</language>
<atom:link href="${ORIGIN}${feedPath(company)}" rel="self" type="application/rss+xml"/>
${news.map(entry).join("\n")}
</channel>
</rss>
`;
}
