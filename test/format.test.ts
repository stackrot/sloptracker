import { describe, expect, test } from "bun:test";
import { money } from "../worker/format";

describe("money", () => {
	test("uses the unit each value rounds into", () => {
		expect(money(1.5e12)).toBe("$1.50T");
		expect(money(965e9)).toBe("$965B");
		expect(money(12.3e9)).toBe("$12.3B");
		expect(money(2e9)).toBe("$2B");
		expect(money(450e6)).toBe("$450M");
	});

	test("moves up a unit instead of printing 1000", () => {
		expect(money(999.4e9)).toBe("$999B");
		expect(money(999.5e9)).toBe("$1.00T");
		expect(money(999.9e9)).toBe("$1.00T");
		expect(money(1e12)).toBe("$1.00T");
		expect(money(999.4e6)).toBe("$999M");
		expect(money(999.5e6)).toBe("$1B");
	});
});
