export const ORIGIN = "https://slop.stackrot.dev";

export function companyUrl(id: string): string
{
	return `${ORIGIN}/?c=${id}`;
}

export function feedPath(company?: string): string
{
	return company ? `/feed.xml?c=${company}` : "/feed.xml";
}
