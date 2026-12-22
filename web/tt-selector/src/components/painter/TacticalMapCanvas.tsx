import * as L from "leaflet";
import "leaflet/dist/leaflet.css";
import {
	Layers,
	LocateFixed,
	Minus,
	MousePointer2,
	Palette,
	Plus,
} from "lucide-react";
import { useCallback, useEffect, useRef } from "react";

import { getMapColor } from "../../lib/map-palette";
import type { RewardInfo } from "../../lib/racket-utils";
import { calculateDailyValue, parseRewardString } from "../../lib/racket-utils";

export interface MapLabel {
	id: string;
	text: string;
	color: string;
	enabled: boolean;
	territories: string[];
	respect: number;
	sectors: number;
	rackets: number;
}

export interface UserMap {
	id?: string;
	name: string;
	labels: MapLabel[];
	assignments: Record<string, string>;
	isPublic?: boolean;
	createdAt?: string | number | Date;
	updatedAt?: string | number | Date;
}

export interface TerritoryMetadataResponse {
	territories: Record<
		string,
		{
			sector: number;
			respect: number;
			size?: number;
			density?: number;
			slots?: number;
			racket?: {
				name: string;
				reward:
					| string
					| {
							type: string;
							quantity: number;
							id: number | null;
					  };
			};
		}
	>;
	prices: {
		items: Record<string, number>;
		points: number;
	};
	itemNames: Record<string, string>;
}

interface TacticalMapCanvasProps {
	metadata: TerritoryMetadataResponse | null;
	labels: MapLabel[];
	assignments: Record<string, string>;
	mutedColors: boolean;
	activeLabelId?: string | null;
	selectedTerritoryId?: string | null;
	onMapReady?: () => void;
	onToggleMutedColors: () => void;
	onTerritoryClick: (territoryId: string) => void;
	onHoverChange: (
		data: {
			territoryId: string;
			sector: number;
			respect: number;
			size?: number;
			density?: number;
			slots?: number;
			racket?: {
				name: string;
				rewardInfo: RewardInfo | null;
				dailyValue: number;
			};
			assignedLabel?: {
				text: string;
				color: string;
			};
		} | null,
		mousePos: { x: number; y: number },
	) => void;
}

const INITIAL_VIEW = { center: [456, 782] as L.LatLngTuple, zoom: 0.1 };
const TERRITORY_DEFAULT_FILL = "#141c27";
const TERRITORY_DEFAULT_FILL_OPACITY = "0.88";
const TERRITORY_DEFAULT_STROKE = "#2b3745";
const TERRITORY_DEFAULT_STROKE_WIDTH = "0.75";
const TERRITORY_ASSIGNED_FILL_OPACITY = "0.82";
const TERRITORY_ASSIGNED_STROKE_WIDTH = "1";
const PAINT_SUPPRESS_AFTER_DRAG_MS = 150;
const LABEL_HEIGHT = 28;
const LABEL_GAP = 5;

export function TacticalMapCanvas({
	metadata,
	labels,
	assignments,
	mutedColors,
	activeLabelId,
	selectedTerritoryId,
	onMapReady,
	onToggleMutedColors,
	onTerritoryClick,
	onHoverChange,
}: TacticalMapCanvasProps) {
	const containerRef = useRef<HTMLDivElement>(null);
	const mapRef = useRef<L.Map | null>(null);
	const pathRefs = useRef<Record<string, SVGPathElement>>({});
	const centersRef = useRef<Record<string, { lat: number; lng: number }>>({});
	const labelsLayerRef = useRef<L.LayerGroup | null>(null);
	const racketsGroupRef = useRef<SVGGElement | null>(null);
	const racketDotsRef = useRef<SVGCircleElement[]>([]);
	const isDraggingRef = useRef(false);
	const suppressPaintUntilRef = useRef(0);
	const onMapReadyRef = useRef(onMapReady);
	onMapReadyRef.current = onMapReady;
	const syncVisualsRef = useRef<() => void>(() => {});
	const syncLabelsRef = useRef<() => void>(() => {});

	// Synchronize live racket pins on the map
	const syncRackets = useCallback(() => {
		const racketsGroup = racketsGroupRef.current;
		if (!racketsGroup || !metadata) return;

		racketsGroup.innerHTML = "";
		racketDotsRef.current = [];

		const zoom = mapRef.current?.getZoom() ?? 0.1;
		const scale = 2 ** -zoom;
		const dotRadius = (2.2 * scale).toString();
		const strokeWidth = (0.6 * scale).toString();

		for (const [tid, bp] of Object.entries(metadata.territories)) {
			if (!bp.racket) continue;
			const path = pathRefs.current[tid];
			if (!path) continue;

			try {
				const bbox = path.getBBox();
				const cx = bbox.x + bbox.width / 2;
				const cy = bbox.y + bbox.height / 2;

				centersRef.current[tid] = {
					lat: 912 - cy,
					lng: cx,
				};

				const racketDot = document.createElementNS(
					"http://www.w3.org/2000/svg",
					"circle",
				);
				racketDot.setAttribute("cx", cx.toString());
				racketDot.setAttribute("cy", cy.toString());
				racketDot.setAttribute("r", dotRadius);
				racketDot.setAttribute("fill", "#e8b85e");
				racketDot.setAttribute("stroke", "#07090e");
				racketDot.setAttribute("stroke-width", strokeWidth);
				racketDot.classList.add("racket-dot");
				racketDot.style.pointerEvents = "none";

				racketsGroup.appendChild(racketDot);
				racketDotsRef.current.push(racketDot);
			} catch {
				// fallback
			}
		}
	}, [metadata]);

	// Initialize Leaflet & Load SVG
	useEffect(() => {
		if (!containerRef.current || mapRef.current) return;

		let isCancelled = false;

		const bounds: L.LatLngBoundsExpression = [
			[0, 0],
			[912, 1564],
		];

		const map = L.map(containerRef.current, {
			crs: L.CRS.Simple,
			minZoom: -1.2,
			maxZoom: 2.5,
			maxBounds: bounds,
			maxBoundsViscosity: 0.95,
			zoomSnap: 0,
			zoomDelta: 0.25,
			wheelPxPerZoomLevel: 120,
			wheelDebounceTime: 30,
			zoomAnimation: true,
			zoomAnimationThreshold: 8,
			attributionControl: false,
			zoomControl: false,
			preferCanvas: true,
		});

		mapRef.current = map;
		labelsLayerRef.current = L.layerGroup().addTo(map);

		map.on("dragstart", () => {
			isDraggingRef.current = true;
		});

		map.on("dragend", () => {
			isDraggingRef.current = false;
			suppressPaintUntilRef.current = Date.now() + PAINT_SUPPRESS_AFTER_DRAG_MS;
		});
		map.on("moveend", () => {
			syncLabelsRef.current();
		});

		// Center view on central Torn City district with tactical initial frame
		map.setView(INITIAL_VIEW.center, INITIAL_VIEW.zoom);

		const loadMapSvg = async () => {
			try {
				const res = await fetch("/torn-territory-map.svg");
				let rawSvg = await res.text();

				if (isCancelled || !mapRef.current || mapRef.current !== map) return;

				if (rawSvg.includes("xlink:href") && !rawSvg.includes("xmlns:xlink")) {
					rawSvg = rawSvg.replace(
						/<svg\s/i,
						'<svg xmlns:xlink="http://www.w3.org/1999/xlink" ',
					);
				}

				rawSvg = rawSvg.replace(
					/(href|xlink:href)=["']\/?(images\/[^"']+)["']/g,
					'$1="https://www.torn.com/$2"',
				);

				const parser = new DOMParser();
				const doc = parser.parseFromString(rawSvg, "image/svg+xml");
				const root = doc.documentElement;

				if (root?.nodeName.toLowerCase() !== "svg") return;

				const svgEl = document.createElementNS(
					"http://www.w3.org/2000/svg",
					"svg",
				);
				root.querySelectorAll("script").forEach((s) => {
					s.remove();
				});
				svgEl.innerHTML = root.innerHTML;

				svgEl.removeAttribute("style");
				svgEl.removeAttribute("width");
				svgEl.removeAttribute("height");
				svgEl.classList.remove("leaflet-zoom-hide");
				svgEl.setAttribute("viewBox", "0 0 1564 912");

				const defs = svgEl.querySelector("defs");
				if (defs) defs.innerHTML = "";

				svgEl.querySelectorAll("style").forEach((s) => {
					s.remove();
				});

				// Create dedicated layer for live rackets
				const racketsGroup = document.createElementNS(
					"http://www.w3.org/2000/svg",
					"g",
				);
				racketsGroup.setAttribute("id", "tactical-rackets-group");
				svgEl.appendChild(racketsGroup);
				racketsGroupRef.current = racketsGroup;

				svgEl.style.opacity = "0";
				svgEl.style.transition = "opacity 300ms ease-out";

				if (isCancelled || !mapRef.current || mapRef.current !== map) return;

				L.svgOverlay(svgEl, bounds, {
					interactive: true,
					className: "torn-tactical-overlay",
				}).addTo(map);

				const paths = svgEl.querySelectorAll("path");

				paths.forEach((path) => {
					const dbId = path.getAttribute("db_id") ?? "";
					const label = path.getAttribute("aria-label") ?? "";
					const territoryId = label || dbId;

					path.removeAttribute("class");
					path.removeAttribute("style");

					path.setAttribute("fill", TERRITORY_DEFAULT_FILL);
					path.setAttribute("fill-opacity", TERRITORY_DEFAULT_FILL_OPACITY);
					path.setAttribute("stroke", TERRITORY_DEFAULT_STROKE);
					path.setAttribute("stroke-width", TERRITORY_DEFAULT_STROKE_WIDTH);
					path.style.fill = TERRITORY_DEFAULT_FILL;
					path.style.fillOpacity = TERRITORY_DEFAULT_FILL_OPACITY;
					path.style.stroke = TERRITORY_DEFAULT_STROKE;
					path.style.strokeWidth = TERRITORY_DEFAULT_STROKE_WIDTH;
					path.style.cursor = "pointer";
					path.style.vectorEffect = "non-scaling-stroke";
					path.setAttribute("vector-effect", "non-scaling-stroke");
					path.setAttribute("aria-label", `Territory ${territoryId}`);

					const dispatchTerritoryClick = () => {
						if (
							isDraggingRef.current ||
							Date.now() < suppressPaintUntilRef.current
						) {
							return;
						}
						document.dispatchEvent(
							new CustomEvent("tacticalTerritoryClick", {
								detail: { territoryId },
							}),
						);
					};

					path.addEventListener("click", (e) => {
						e.stopPropagation();
						dispatchTerritoryClick();
					});

					path.addEventListener("keydown", (e) => {
						if (e.key !== "Enter" && e.key !== " ") return;
						e.preventDefault();
						e.stopPropagation();
						dispatchTerritoryClick();
					});

					path.addEventListener("mouseenter", (e) => {
						path.classList.add("territory-hovered");
						document.dispatchEvent(
							new CustomEvent("tacticalTerritoryHover", {
								detail: { territoryId, mouseEvent: e, type: "enter" },
							}),
						);
					});

					path.addEventListener("mousemove", (e) => {
						document.dispatchEvent(
							new CustomEvent("tacticalTerritoryHover", {
								detail: { territoryId, mouseEvent: e, type: "move" },
							}),
						);
					});

					path.addEventListener("mouseleave", () => {
						path.classList.remove("territory-hovered");
						document.dispatchEvent(
							new CustomEvent("tacticalTerritoryHover", {
								detail: { territoryId, type: "leave" },
							}),
						);
					});
					path.addEventListener("focus", () => {
						path.classList.add("territory-hovered");
					});
					path.addEventListener("blur", () => {
						path.classList.remove("territory-hovered");
					});

					pathRefs.current[territoryId] = path;
				});

				// Ultra-smooth racket indicator scaling on zoom using pre-cached DOM nodes
				map.on("zoom", () => {
					const zoom = map.getZoom();
					const scale = 2 ** -zoom;
					const dotRadius = (2.2 * scale).toString();
					const strokeWidth = (0.6 * scale).toString();

					for (const el of racketDotsRef.current) {
						el.setAttribute("r", dotRadius);
						el.setAttribute("stroke-width", strokeWidth);
					}
				});

				svgEl.style.opacity = "1";
				syncVisualsRef.current();
				syncLabelsRef.current();
				syncRackets();
				onMapReadyRef.current?.();
			} catch (err) {
				console.error("[TacticalMapCanvas] SVG Initialization Error:", err);
				onMapReadyRef.current?.();
			}
		};

		void loadMapSvg();

		return () => {
			isCancelled = true;
			pathRefs.current = {};
			centersRef.current = {};
			labelsLayerRef.current = null;
			racketsGroupRef.current = null;
			racketDotsRef.current = [];
			if (mapRef.current) {
				mapRef.current.remove();
				mapRef.current = null;
			}
		};
	}, []);

	useEffect(() => {
		syncRackets();
	}, [syncRackets]);

	// Listen for territory clicks
	useEffect(() => {
		const handleTerritoryClickEvent = (e: Event) => {
			const customEvent = e as CustomEvent<{ territoryId: string }>;
			onTerritoryClick(customEvent.detail.territoryId);
		};

		document.addEventListener(
			"tacticalTerritoryClick",
			handleTerritoryClickEvent,
		);
		return () =>
			document.removeEventListener(
				"tacticalTerritoryClick",
				handleTerritoryClickEvent,
			);
	}, [onTerritoryClick]);

	// Listen for territory hover
	useEffect(() => {
		const handleHoverEvent = (e: Event) => {
			const customEvent = e as CustomEvent<{
				territoryId: string;
				mouseEvent?: MouseEvent;
				type: "enter" | "move" | "leave";
			}>;
			const { territoryId, mouseEvent, type } = customEvent.detail;

			if (type === "leave") {
				onHoverChange(null, { x: 0, y: 0 });
				return;
			}

			if (!metadata) return;
			const bp = metadata.territories[territoryId];
			if (!bp) return;

			let racketData:
				| {
						name: string;
						rewardInfo: RewardInfo | null;
						dailyValue: number;
				  }
				| undefined;

			if (bp.racket) {
				const rewardInfo = parseRewardString(
					bp.racket.reward,
					metadata.itemNames,
				);
				const dailyValue = calculateDailyValue(rewardInfo, metadata.prices);

				racketData = {
					name: bp.racket.name,
					rewardInfo,
					dailyValue,
				};
			}

			const assignedLabelId = assignments[territoryId];
			const assignedLabel = assignedLabelId
				? labels.find((l) => l.id === assignedLabelId)
				: undefined;

			const mousePos = mouseEvent
				? { x: mouseEvent.clientX, y: mouseEvent.clientY }
				: { x: 0, y: 0 };

			onHoverChange(
				{
					territoryId,
					sector: bp.sector,
					respect: bp.respect,
					size: bp.size,
					density: bp.density,
					slots: bp.slots,
					racket: racketData,
					assignedLabel: assignedLabel
						? { text: assignedLabel.text, color: assignedLabel.color }
						: undefined,
				},
				mousePos,
			);
		};

		document.addEventListener("tacticalTerritoryHover", handleHoverEvent);
		return () =>
			document.removeEventListener("tacticalTerritoryHover", handleHoverEvent);
	}, [metadata, assignments, labels, onHoverChange]);

	// Synchronise territory fills, outlines and the selected-territory state
	const syncVisuals = useCallback(() => {
		Object.entries(pathRefs.current).forEach(([tid, path]) => {
			const labelId = assignments[tid];
			const label = labelId ? labels.find((l) => l.id === labelId) : null;
			const isAssigned = Boolean(label?.enabled);
			const displayColor =
				isAssigned && label
					? getMapColor(label.color, mutedColors)
					: TERRITORY_DEFAULT_FILL;

			const fill = isAssigned ? displayColor : TERRITORY_DEFAULT_FILL;
			const fillOpacity = isAssigned
				? TERRITORY_ASSIGNED_FILL_OPACITY
				: TERRITORY_DEFAULT_FILL_OPACITY;
			const stroke = isAssigned ? displayColor : TERRITORY_DEFAULT_STROKE;
			const strokeWidth = isAssigned
				? TERRITORY_ASSIGNED_STROKE_WIDTH
				: TERRITORY_DEFAULT_STROKE_WIDTH;

			if (fill) {
				path.setAttribute("fill", fill);
				path.style.fill = fill;
			}
			path.setAttribute("fill-opacity", fillOpacity);
			path.style.fillOpacity = fillOpacity;
			if (stroke) {
				path.setAttribute("stroke", stroke);
				path.style.stroke = stroke;
			}
			path.setAttribute("stroke-width", strokeWidth);
			path.style.strokeWidth = strokeWidth;
			path.classList.toggle("territory-selected", tid === selectedTerritoryId);
		});
	}, [assignments, labels, mutedColors, selectedTerritoryId]);

	// Render collision-aware faction labels so scattered territories stay legible
	const syncLabels = useCallback(() => {
		const map = mapRef.current;
		const labelsLayer = labelsLayerRef.current;
		if (!map || !labelsLayer) return;
		labelsLayer.clearLayers();

		const getCenter = (tid: string): { lat: number; lng: number } | null => {
			if (centersRef.current[tid]) return centersRef.current[tid];
			const path = pathRefs.current[tid];
			if (!path) return null;
			try {
				const bbox = path.getBBox();
				const center = {
					lat: 912 - (bbox.y + bbox.height / 2),
					lng: bbox.x + bbox.width / 2,
				};
				centersRef.current[tid] = center;
				return center;
			} catch {
				return null;
			}
		};

		const groups: Record<string, string[]> = {};
		Object.entries(assignments).forEach(([tid, lid]) => {
			if (!groups[lid]) groups[lid] = [];
			groups[lid].push(tid);
		});

		const candidates: Array<{
			config: MapLabel;
			count: number;
			anchor: { lat: number; lng: number };
			isActive: boolean;
		}> = [];

		Object.entries(groups).forEach(([lid, tids]) => {
			const config = labels.find((l) => l.id === lid);
			if (!config?.enabled || tids.length === 0) return;

			const ownedCenters = tids
				.map((tid) => getCenter(tid))
				.filter((c): c is { lat: number; lng: number } => !!c);

			if (ownedCenters.length > 0) {
				const centroid = ownedCenters.reduce(
					(acc, center) => {
						acc.lat += center.lat;
						acc.lng += center.lng;
						return acc;
					},
					{ lat: 0, lng: 0 },
				);
				centroid.lat /= ownedCenters.length;
				centroid.lng /= ownedCenters.length;

				// Snap to nearest owned TT center
				let anchor = ownedCenters[0] ?? centroid;
				let bestDistance = Number.POSITIVE_INFINITY;
				ownedCenters.forEach((center) => {
					const dLat = center.lat - centroid.lat;
					const dLng = center.lng - centroid.lng;
					const distSq = dLat * dLat + dLng * dLng;
					if (distSq < bestDistance) {
						bestDistance = distSq;
						anchor = center;
					}
				});

				candidates.push({
					config,
					count: tids.length,
					anchor,
					isActive: config.id === activeLabelId,
				});
			}
		});

		candidates.sort(
			(a, b) =>
				Number(b.isActive) - Number(a.isActive) ||
				b.count - a.count ||
				a.config.text.localeCompare(b.config.text),
		);

		const occupied: Array<{
			left: number;
			right: number;
			top: number;
			bottom: number;
		}> = [];
		const mapWidth = map.getSize().x;

		for (const candidate of candidates) {
			const width = Math.min(
				210,
				Math.max(
					76,
					47 +
						Math.min(24, candidate.config.text.length) * 6.4 +
						String(candidate.count).length * 7.5,
				),
			);
			const point = map.latLngToContainerPoint([
				candidate.anchor.lat,
				candidate.anchor.lng,
			]);
			// Keep labels attached to their territory without letting them spill
			// out of the map viewport when a faction sits close to an edge.
			const halfWidth = width / 2;
			const labelX = Math.min(
				Math.max(point.x, halfWidth + 10),
				Math.max(halfWidth + 10, mapWidth - halfWidth - 10),
			);
			const rect = {
				left: labelX - halfWidth - LABEL_GAP,
				right: labelX + halfWidth + LABEL_GAP,
				top: point.y - LABEL_HEIGHT / 2 - LABEL_GAP,
				bottom: point.y + LABEL_HEIGHT / 2 + LABEL_GAP,
			};
			const collides = occupied.some(
				(other) =>
					rect.left < other.right &&
					rect.right > other.left &&
					rect.top < other.bottom &&
					rect.bottom > other.top,
			);
			if (collides) continue;
			occupied.push(rect);

			const color = getMapColor(candidate.config.color, mutedColors);
			const badge = document.createElement("div");
			badge.className = `map-factions-label-badge${candidate.isActive ? " is-active" : ""}`;
			badge.style.setProperty("--faction-color", color);

			const dot = document.createElement("span");
			dot.className = "map-faction-dot";
			const name = document.createElement("span");
			name.className = "map-faction-name";
			name.textContent = candidate.config.text;
			const count = document.createElement("span");
			count.className = "map-faction-count";
			count.textContent = String(candidate.count);
			badge.append(dot, name, count);

			const icon = L.divIcon({
				className: "map-factions-label",
				html: badge,
				iconSize: [width, LABEL_HEIGHT],
				iconAnchor: [width / 2 + (point.x - labelX), LABEL_HEIGHT / 2],
			});
			const centerPos: L.LatLngExpression = [
				candidate.anchor.lat,
				candidate.anchor.lng,
			];
			L.marker(centerPos, {
				icon,
				interactive: false,
				keyboard: false,
				zIndexOffset: candidate.isActive ? 1000 : 0,
			}).addTo(labelsLayer);
		}
	}, [activeLabelId, assignments, labels, mutedColors]);

	useEffect(() => {
		syncVisualsRef.current = syncVisuals;
		syncVisuals();
		return () => {
			syncVisualsRef.current = () => {};
		};
	}, [syncVisuals]);

	useEffect(() => {
		syncLabelsRef.current = syncLabels;
		syncLabels();
		return () => {
			syncLabelsRef.current = () => {};
		};
	}, [syncLabels]);

	const activeLabel = activeLabelId
		? labels.find((label) => label.id === activeLabelId)
		: undefined;
	const activeColor = activeLabel
		? getMapColor(activeLabel.color, mutedColors)
		: null;

	return (
		<div
			className="relative h-full w-full overflow-hidden bg-[#080c12] select-none"
			aria-label="Tactical territory map"
		>
			<div ref={containerRef} className="h-full w-full" />

			{/* Restrained edge shading keeps the controls readable without washing out the map */}
			<div className="pointer-events-none absolute inset-x-0 top-0 z-[450] h-28 bg-gradient-to-b from-[#070a10]/60 to-transparent" />
			<div className="pointer-events-none absolute inset-x-0 bottom-0 z-[450] h-24 bg-gradient-to-t from-[#070a10]/70 to-transparent" />

			<div className="pointer-events-none absolute inset-0 z-[600] flex flex-col justify-between gap-3 p-4">
				<div className="flex items-start justify-between gap-3">
					<div className="pointer-events-auto flex max-w-[calc(100%-3rem)] items-center gap-2.5 rounded-2xl border border-white/10 bg-[#090d15]/90 px-3 py-2.5 shadow-[0_10px_32px_rgba(0,0,0,0.4)] backdrop-blur-md xl:max-w-[340px]">
						<div
							className="flex size-8 shrink-0 items-center justify-center rounded-xl border border-white/10 bg-white/[0.035]"
							style={activeColor ? { color: activeColor } : undefined}
						>
							<Layers className="size-4" />
						</div>
						<div className="min-w-0">
							<p className="font-mono text-[9px] font-semibold uppercase tracking-[0.17em] text-zinc-500">
								Active brush
							</p>
							<p className="mt-0.5 flex items-center gap-1.5 truncate text-xs font-semibold text-zinc-100">
								{activeLabel ? (
									<>
										<span
											className="size-2 shrink-0 rounded-full"
											style={{ backgroundColor: activeColor ?? undefined }}
										/>
										<span className="truncate">{activeLabel.text}</span>
									</>
								) : (
									"No faction selected"
								)}
							</p>
						</div>
						{activeLabel && (
							<p className="ml-1 hidden shrink-0 border-l border-white/10 pl-3 text-[10px] leading-4 text-zinc-500 xl:block">
								Click to paint
								<br />
								again to release
							</p>
						)}
					</div>

					<div className="pointer-events-auto flex flex-col overflow-hidden rounded-xl border border-white/10 bg-[#090d15]/90 shadow-[0_10px_32px_rgba(0,0,0,0.4)] backdrop-blur-md">
						<button
							type="button"
							onClick={() => mapRef.current?.zoomIn()}
							className="flex size-8 cursor-pointer items-center justify-center border-b border-white/10 text-zinc-300 transition-colors hover:bg-white/10 hover:text-white"
							aria-label="Zoom in"
							title="Zoom in"
						>
							<Plus className="size-3.5" />
						</button>
						<button
							type="button"
							onClick={() => mapRef.current?.zoomOut()}
							className="flex size-8 cursor-pointer items-center justify-center border-b border-white/10 text-zinc-300 transition-colors hover:bg-white/10 hover:text-white"
							aria-label="Zoom out"
							title="Zoom out"
						>
							<Minus className="size-3.5" />
						</button>
						<button
							type="button"
							onClick={() =>
								mapRef.current?.flyTo(INITIAL_VIEW.center, INITIAL_VIEW.zoom, {
									duration: 0.45,
								})
							}
							className="flex size-8 cursor-pointer items-center justify-center text-zinc-300 transition-colors hover:bg-white/10 hover:text-white"
							aria-label="Reset map view"
							title="Reset map view"
						>
							<LocateFixed className="size-3.5" />
						</button>
					</div>
				</div>

				<div className="flex flex-wrap items-end justify-between gap-2">
					<div className="pointer-events-auto flex flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-xl border border-white/10 bg-[#090d15]/90 px-2.5 py-2 font-mono text-[10px] text-zinc-400 shadow-[0_8px_24px_rgba(0,0,0,0.35)] backdrop-blur-md">
						<span className="flex items-center gap-1.5">
							<span className="size-2.5 rounded-[3px] border border-[#344355] bg-[#141c27]" />
							Unclaimed
						</span>
						<span className="h-3 w-px bg-white/10" />
						<span className="flex items-center gap-1.5">
							<span className="size-1.5 rounded-full bg-[#e8b85e] ring-2 ring-[#e8b85e]/20" />
							Racket
						</span>
						<span className="h-3 w-px bg-white/10" />
						<button
							type="button"
							onClick={onToggleMutedColors}
							aria-pressed={mutedColors}
							title="Switch between muted and original faction colours"
							className="-my-0.5 flex cursor-pointer items-center gap-1.5 rounded-lg px-1.5 py-0.5 text-zinc-300 transition-colors hover:bg-white/5 hover:text-zinc-100"
						>
							<Palette className="size-3 text-amber-400/80" />
							{mutedColors ? "Muted colours" : "Full colour"}
						</button>
					</div>

					<div className="hidden items-center gap-1.5 px-1.5 py-1 font-mono text-[10px] text-zinc-500 xl:flex">
						<MousePointer2 className="size-3" />
						Scroll to zoom · drag to pan
					</div>
				</div>
			</div>
		</div>
	);
}
