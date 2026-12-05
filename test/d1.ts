import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";

const MIGRATIONS = new URL("../migrations/", import.meta.url);

type Value = string | number | null;

// The part of a D1 prepared statement the worker uses.
class Statement {
	constructor(
		private readonly memory: MemoryDb,
		readonly sql: string,
		private readonly values: Value[] = [],
	) {}

	bind(...values: Value[]): Statement
	{
		return new Statement(this.memory, this.sql, values);
	}

	run(): { results: unknown[]; success: true; meta: object }
	{
		const results = this.memory.db.query(this.sql).all(...this.values);
		return { results, success: true, meta: {} };
	}

	async all(): Promise<ReturnType<Statement["run"]>>
	{
		this.memory.trips.push([this.sql]);
		return this.run();
	}

	async first(): Promise<unknown>
	{
		return (await this.all()).results[0] ?? null;
	}
}

// An in-memory SQLite database with the repo's migrations applied, behind
// the slice of the D1 API the worker calls, so tests run the real SQL.
export class MemoryDb {
	readonly db = new Database(":memory:");
	// The SQL of each round trip a real D1 binding would have made.
	readonly trips: string[][] = [];
	readonly DB = {
		prepare: (sql: string) => new Statement(this, sql),
		// D1 runs a batch as one transaction.
		batch: async (statements: Statement[]) => {
			this.trips.push(statements.map((statement) => statement.sql));
			return this.db.transaction(
				() => statements.map((statement) => statement.run()))();
		},
	} as unknown as D1Database;

	constructor()
	{
		for (const name of readdirSync(MIGRATIONS).sort())
			this.db.exec(readFileSync(new URL(name, MIGRATIONS), "utf8"));
	}
}
