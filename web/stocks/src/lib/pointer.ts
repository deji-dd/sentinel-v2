import { useEffect, useState } from "react";
import type { TouchEvent } from "react";

/**
 * True on touch-first devices (phones/tablets), false with a mouse.
 *
 * Tooltips are hover-only by default, which leaves touch users with no way to
 * open them. Components use this to swap in a tap-friendly trigger.
 */
export function useCoarsePointer(): boolean {
	const [coarse, setCoarse] = useState(false);
	useEffect(() => {
		const query = window.matchMedia("(pointer: coarse)");
		const update = () => setCoarse(query.matches);
		update();
		query.addEventListener("change", update);
		return () => query.removeEventListener("change", update);
	}, []);
	return coarse;
}

/**
 * Recharts' hover trigger follows touchmove, but a plain tap does not always
 * populate its hover state. Replay the touch start as a mousemove on the chart
 * wrapper: the tap opens the tooltip, and the following touchmove keeps it
 * following the finger.
 */
export function primeTooltipOnTouchStart<T extends Element>(
	event: TouchEvent<T>,
): void {
	const touch = event.touches[0] ?? event.changedTouches[0];
	if (!touch) return;
	event.currentTarget.dispatchEvent(
		new MouseEvent("mousemove", {
			bubbles: true,
			cancelable: true,
			clientX: touch.clientX,
			clientY: touch.clientY,
		}),
	);
}
