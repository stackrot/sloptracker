import { COMPANIES, LISTED, PRIVATE, type Listed, type Private }
	from "./companies";
import { combined, type Board, type Item } from "./data";
import { change, money, price, stamp } from "./format";

const NAMES = new Map(COMPANIES.map((company) => [company.id, company.name]));

function row(cells: string[], widths: number[]): string
{
	return cells
		.map((cell, i) => widths[i] < 0
			? cell.padStart(-widths[i])
			: cell.padEnd(widths[i]))
		.join("  ")
		.trimEnd();
}

function listed(board: Board[]): string[]
{
	if (!board.length)
		return ["waiting for the first quotes."];

	const widths = [2, 14, 6, -10, -8, -8, -8];
	const total = board.reduce((sum, r) => sum + r.marketCap, 0);
	const quotedAt = Math.max(...board.map((r) => r.quotedAt));
	return [
		`listed, priced ${stamp(quotedAt)} utc`,
		"",
		row(["#", "company", "ticker", "market cap", "1d", "1w", "1m"],
			widths),
		...board.map((r, i) => row([
			String(i + 1).padStart(2, "0"),
			r.company.name,
			r.company.symbol,
			money(r.marketCap),
			change(r.change),
			change(r.week),
			change(r.month),
		], widths)),
		row([
			"",
			"combined",
			"",
			money(total),
			change(combined(board, "change")),
			change(combined(board, "week")),
			change(combined(board, "month")),
		], widths),
	];
}

function unlisted(): string[]
{
	if (!PRIVATE.length)
		return [];

	const longest = Math.max(...PRIVATE.map((c) => c.name.length));
	const widths = [longest, -10, 10];
	const rows = [...PRIVATE].sort((a, b) => b.valuation - a.valuation);
	return [
		"",
		"private, last reported valuation",
		"",
		row(["company", "valuation", "reported"], widths),
		...rows.map((r) => row([r.name, money(r.valuation), r.date], widths)),
	];
}

function facts(rows: Array<[string, string]>): string[]
{
	return rows.map((cells) => row(cells, [10, 0]));
}

function listedCompany(board: Board[], company: Listed): string[]
{
	const rank = board.findIndex((r) => r.company === company);
	if (rank === -1)
		return ["waiting for the first quote."];

	const r = board[rank];
	return [
		`${company.name} (${company.symbol}), priced ${stamp(r.quotedAt)} utc`,
		"",
		...facts([
			["market cap", money(r.marketCap)],
			["1d", change(r.change)],
			["1w", change(r.week)],
			["1m", change(r.month)],
			["price", price(r.price)],
			["rank", `${rank + 1} of ${board.length} listed`],
		]),
	];
}

function privateCompany(company: Private): string[]
{
	return [
		company.name,
		"",
		...facts([
			["valuation", money(company.valuation)],
			["reported", `${company.date}, ${company.event}`],
			["source", company.source],
		]),
	];
}

function top(board: Board[], id?: string): string[]
{
	const company = LISTED.find((entry) => entry.id === id);
	if (company)
		return listedCompany(board, company);
	const unlistedCompany = PRIVATE.find((entry) => entry.id === id);
	if (unlistedCompany)
		return privateCompany(unlistedCompany);
	return [...listed(board), ...unlisted()];
}

function meta(item: Item): string
{
	const names = item.companies
		.map((id) => NAMES.get(id))
		.filter(Boolean)
		.join(", ");
	return [`${stamp(item.publishedAt)} utc`, item.source, names]
		.filter(Boolean)
		.join(" · ");
}

function stories(news: Item[]): string[]
{
	return [
		"",
		"news",
		"",
		...news.flatMap((item) => [
			meta(item),
			`  ${item.title}`,
			`  ${item.url}`,
		]),
	];
}

export function renderText(board: Board[], news: Item[], company?: string)
	: string
{
	return [
		"sloptracker · ai market caps · valuations · news",
		"",
		...top(board, company),
		...stories(news),
		"",
		"quotes: Finnhub. news: outlet RSS feeds. not investment advice.",
		"",
	].join("\n");
}
