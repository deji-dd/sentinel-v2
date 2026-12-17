import { useEffect, useState } from "react";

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
