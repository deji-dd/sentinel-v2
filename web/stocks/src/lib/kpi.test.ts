import { describe, expect, test } from "bun:test";

import {
	CAGR_BANDS,
	CALMAR_BANDS,
	kpiBand,
	kpiBandTone,
	SHARPE_BANDS,
} from "./kpi";

describe("KPI bands", () => {
	test("band edges map to weak, decent, good and excellent", () => {
		expect(kpiBand(null, SHARPE_BANDS)).toBeNull();
		expect(kpiBand(2.99, SHARPE_BANDS)).toBe("weak");
		expect(kpiBand(3, SHARPE_BANDS)).toBe("decent");
		expect(kpiBand(4.49, SHARPE_BANDS)).toBe("decent");
		expect(kpiBand(4.5, SHARPE_BANDS)).toBe("good");
		expect(kpiBand(6, SHARPE_BANDS)).toBe("excellent");
		expect(kpiBand(9.99, CAGR_BANDS)).toBe("weak");
		expect(kpiBand(15, CAGR_BANDS)).toBe("good");
		expect(kpiBand(20, CAGR_BANDS)).toBe("excellent");
		expect(kpiBand(4.99, CALMAR_BANDS)).toBe("weak");
		expect(kpiBand(5, CALMAR_BANDS)).toBe("decent");
		expect(kpiBand(10, CALMAR_BANDS)).toBe("good");
		expect(kpiBand(15, CALMAR_BANDS)).toBe("excellent");
	});

	test("tone is green only from good upward, and short records always warn", () => {
		expect(kpiBandTone(null, false, SHARPE_BANDS)).toBe("default");
		expect(kpiBandTone(-0.1, false, SHARPE_BANDS)).toBe("danger");
		expect(kpiBandTone(3, false, SHARPE_BANDS)).toBe("warning");
		expect(kpiBandTone(4.5, false, SHARPE_BANDS)).toBe("success");
		expect(kpiBandTone(19.94, false, CAGR_BANDS)).toBe("success");
		expect(kpiBandTone(17.2, false, CALMAR_BANDS)).toBe("success");
		expect(kpiBandTone(11.96, true, SHARPE_BANDS)).toBe("warning");
		expect(kpiBandTone(20.39, true, CAGR_BANDS)).toBe("warning");
	});
});
