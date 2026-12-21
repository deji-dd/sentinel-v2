import type { CapitalAlertChartContext } from "@sentinel/schemas";
import type { ChartConfiguration } from "chart.js";
import type { AnnotationOptions } from "chartjs-plugin-annotation";

import { renderChartPng } from "./chart-render";

/**
 * Unit-price chart for book insight alerts.
 *
 * Chart.js handles the scale, ticks and label placement; this module only
 * decides what to draw: the unit-price line, an optional reference level (the
 * previous extreme or par) and a marker at the alert's event time. Kept pure so
 * the configuration can be asserted without rendering a PNG.
 */

const WIDTH = 1200;
const HEIGHT = 520;

function fmtTime(iso: string): string {
	const date = new Date(iso);
	return Number.isFinite(date.getTime())
		? date.toISOString().slice(0, 16).replace("T", " ")
		: "";
}

export function buildCapitalNavChartConfig(
	input: CapitalAlertChartContext,
): ChartConfiguration<"line", number[], string> | null {
	const points = [...input.points].sort(
		(a, b) => Date.parse(a.capturedAtIso) - Date.parse(b.capturedAtIso),
	);
	if (points.length < 3) return null;

	const labels = points.map((point) => fmtTime(point.capturedAtIso));
	const values = points.map((point) => point.navPerUnit);

	let eventIndex = -1;
	if (input.eventAtIso) {
		const eventTime = Date.parse(input.eventAtIso);
		if (Number.isFinite(eventTime)) {
			let best = Number.POSITIVE_INFINITY;
			for (let index = 0; index < points.length; index++) {
				const distance = Math.abs(
					Date.parse(points[index]?.capturedAtIso ?? "") - eventTime,
				);
				if (distance < best) {
					best = distance;
					eventIndex = index;
				}
			}
		}
	}

	// A historical sample ("1h ago") gets its own dot on the series, the same
	// way the event itself does. The horizontal reference line alone reads as
	// an arbitrary level; the dot ties it to the moment that produced it.
	let referenceIndex = -1;
	if (input.referenceAtIso) {
		const referenceTime = Date.parse(input.referenceAtIso);
		if (Number.isFinite(referenceTime)) {
			let best = Number.POSITIVE_INFINITY;
			for (let index = 0; index < points.length; index++) {
				const distance = Math.abs(
					Date.parse(points[index]?.capturedAtIso ?? "") - referenceTime,
				);
				if (distance < best) {
					best = distance;
					referenceIndex = index;
				}
			}
		}
	}
	const isEventPoint = (index: number) => index === eventIndex;
	const isReferencePoint = (index: number) =>
		index === referenceIndex && index !== eventIndex;

	const annotations: Record<string, AnnotationOptions> = {};
	if (input.reference && Number.isFinite(input.reference.value)) {
		annotations.reference = {
			type: "line",
			scaleID: "y",
			value: input.reference.value,
			borderColor: "#b3884a",
			borderDash: [7, 5],
			borderWidth: 1.5,
			label: {
				display: true,
				content: input.reference.label,
				position: "start",
				color: "#b3884a",
				backgroundColor: "transparent",
			},
		};
	}
	const eventLabel = labels[eventIndex];
	const eventValue = eventIndex >= 0 ? values[eventIndex] : undefined;
	if (eventLabel) {
		annotations.event = {
			type: "line",
			xMin: eventLabel,
			xMax: eventLabel,
			borderColor: "#9b9386",
			borderDash: [4, 4],
			borderWidth: 1,
			label: {
				display: true,
				content: "NOW",
				position: "end",
				color: "#08765d",
				backgroundColor: "transparent",
			},
		};
		// Crosshair, not just a vertical rule: the horizontal arm runs through
		// the event's own unit price, so the marked dot reads on both axes.
		if (eventValue !== undefined) {
			annotations.eventValue = {
				type: "line",
				scaleID: "y",
				value: eventValue,
				borderColor: "#9b9386",
				borderDash: [4, 4],
				borderWidth: 1,
			};
		}
	}

	const titles = [input.title, input.subtitle].filter(
		(value): value is string => Boolean(value),
	);

	return {
		type: "line",
		data: {
			labels,
			datasets: [
				{
					label: "Unit price",
					data: values,
					borderColor: "#08765d",
					backgroundColor: "rgba(8, 118, 93, 0.18)",
					borderWidth: 2.5,
					fill: "origin",
					tension: 0.18,
					pointRadius: (context) =>
						isEventPoint(context.dataIndex) ||
						isReferencePoint(context.dataIndex)
							? 6
							: 0,
					pointBackgroundColor: values.map((_, index) =>
						isReferencePoint(index) ? "#b3884a" : "#08765d",
					),
					pointBorderColor: "#fcfaf3",
					pointBorderWidth: 2,
				},
			],
		},
		options: {
			responsive: false,
			animation: false,
			layout: { padding: { top: 10, right: 12 } },
			plugins: {
				title: {
					display: titles.length > 0,
					text: titles,
					color: "#14212e",
					align: "start",
					font: {
						size: 20,
						weight: "bold",
						family: "DejaVu Serif, Georgia, serif",
					},
					padding: { bottom: 14 },
				},
				legend: { display: false },
				annotation: { annotations },
			},
			scales: {
				x: {
					ticks: { color: "#6d777d", maxTicksLimit: 6, maxRotation: 0 },
					grid: { color: "rgba(217, 210, 194, 0.8)" },
				},
				y: {
					ticks: {
						color: "#6d777d",
						callback: (value) => Number(value).toFixed(6),
					},
					grid: { color: "rgba(217, 210, 194, 0.8)" },
				},
			},
		},
	};
}

export async function generateCapitalNavChartPng(
	input: CapitalAlertChartContext,
): Promise<Buffer | null> {
	const config = buildCapitalNavChartConfig(input);
	if (!config) return null;
	return renderChartPng(config, WIDTH, HEIGHT);
}
