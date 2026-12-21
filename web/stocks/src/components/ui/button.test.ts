import { describe, expect, test } from "bun:test";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { Button } from "./button";

describe("Button asChild", () => {
	test("slots onto the child element instead of treating the children array as the target", () => {
		const html = renderToStaticMarkup(
			createElement(
				Button,
				{ asChild: true },
				createElement("a", { href: "#/" }, "Back to the fund"),
			),
		);

		expect(html).toContain('<a href="#/"');
		expect(html).toContain('data-slot="button"');
		expect(html).toContain("Back to the fund");
	});

	test("keeps the child element when a loading spinner is added", () => {
		const html = renderToStaticMarkup(
			createElement(
				Button,
				{ asChild: true, loading: true },
				createElement("a", { href: "#/" }, "Back to the fund"),
			),
		);

		expect(html).toContain('<a href="#/"');
		expect(html).toContain('aria-busy="true"');
		expect(html).toContain('aria-label="Loading"');
	});
});
