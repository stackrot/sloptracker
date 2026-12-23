-- Which companies each story is about, one row per pair and in date order,
-- so that a company's page reads only its own stories. news.companies still
-- holds a story's tags, as ",nvidia,openai,", and this is derived from it.
CREATE TABLE news_companies (
	company TEXT NOT NULL,
	published_at INTEGER NOT NULL,
	url TEXT NOT NULL,
	PRIMARY KEY (company, published_at, url)
) WITHOUT ROWID;

INSERT INTO news_companies (company, published_at, url)
SELECT tag.value, news.published_at, news.url
FROM news, json_each('["' || replace(trim(news.companies, ','), ',', '","') || '"]') AS tag;
