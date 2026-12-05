import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";

const MIGRATIONS = new URL("../migrations/", import.meta.url);

type Value = string | number | null;

// The part of a D1 prepared statement the worker uses.
class Statement {
	constructor(
		private readonly db: Database,
		private readonly sql: string,
		private readonly values: Value[] = [],
	) {}

	bind(...values: Value[]): Statement
	{
		return new Statement(this.db, this.sql, values);
	}

	run(): { results: unknown[]; success: true; meta: object }
	{
		const results = this.db.query(this.sql).all(...this.values);
		return { results, success: true, meta: {} };
	}

	async all(): Promise<ReturnType<Statement["run"]>>
	{
		return this.run();
	}

	async first(): Promise<unknown>
	{
		return this.run().results[0] ?? null;
	}
}

// An in-memory SQLite database with the repo's migrations applied, behind
// the slice of the D1 API the worker calls, so tests run the real SQL.
export function memoryDb(): { db: Database; DB: D1Database }
{
	const db = new Database(":memory:");
	for (const name of readdirSync(MIGRATIONS).sort())
		db.exec(readFileSync(new URL(name, MIGRATIONS), "utf8"));

	const DB = {
		prepare: (sql: string) => new Statement(db, sql),
		// D1 runs a batch as one transaction.
		batch: async (statements: Statement[]) =>
			db.transaction(() => statements.map((s) => s.run()))(),
	};
	return { db, DB: DB as unknown as D1Database };
}
