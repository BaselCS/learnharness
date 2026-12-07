import type { Api, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { ANTIGRAVITY_API, ANTIGRAVITY_PROVIDER } from "./constants.ts";

export type AcpAvailableModel = {
	modelId?: string;
	id?: string;
	name?: string;
	description?: string;
};

const EFFORT_SUFFIX_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/;
const EFFORT_LABEL_RE = /\s*(?:\((Minimal|Low|Medium|High|XHigh|Extra|Max)\)|-(Minimal|Low|Medium|High|XHigh|Extra|Max)|\s+(Minimal|Low|Medium|High|XHigh|Extra|Max))\s*$/i;
const MODEL_ID_RE = /^[a-zA-Z0-9._:/-]+$/;

const DISCOVERED_MODELS_KEY = Symbol.for("lh.antigravity.discovered-models");
const discoveryGlobal = globalThis as typeof globalThis & {
	[DISCOVERED_MODELS_KEY]?: readonly Model<Api>[];
};

function defaultThinkingMapForEfforts(efforts: ReadonlySet<string>): Model<Api>["thinkingLevelMap"] {
	if (efforts.size === 0) {
		return {
			off: null,
			minimal: null,
			low: null,
			medium: "medium",
			high: null,
			xhigh: null,
			max: null,
		};
	}
	return {
		off: null,
		minimal: efforts.has("minimal") ? "minimal" : null,
		low: efforts.has("low") ? "low" : null,
		medium: efforts.has("medium") ? "medium" : null,
		high: efforts.has("high") ? "high" : null,
		xhigh: efforts.has("xhigh") ? "xhigh" : null,
		max: efforts.has("max") ? "max" : null,
	};
}

function prettifyModelName(baseId: string, rawName?: string): string {
	const cleaned = rawName?.replace(EFFORT_LABEL_RE, "").trim();
	if (cleaned && cleaned !== baseId) return cleaned;
	return baseId
		.split(/[-_]+/)
		.filter(Boolean)
		.map((part) => (part.length <= 2 && /^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
		.join(" ");
}

/**
 * Group raw ACP model IDs (e.g. `gemini-4-neon-low`, `gemini-4-neon-high`)
 * into canonical LearnHarness base models with accurate `thinkingLevelMap`,
 * preserving known metadata (contextWindow, maxTokens, display names) from
 * `fallbackModels` when present.
 */
export function parseDiscoveredAcpModels(
	available: readonly AcpAvailableModel[] | undefined,
	fallbackModels: readonly Model<Api>[],
): Model<Api>[] {
	if (!Array.isArray(available) || available.length === 0) return [];

	const fallbackById = new Map<string, Model<Api>>(fallbackModels.map((m) => [m.id, m]));
	const grouped = new Map<string, { name?: string; efforts: Set<string>; hasBare: boolean }>();

	for (const entry of available) {
		const rawId = (entry.modelId ?? entry.id ?? "").trim();
		if (!rawId || !MODEL_ID_RE.test(rawId)) continue;

		const match = EFFORT_SUFFIX_RE.exec(rawId);
		const baseId = match ? match[1]! : rawId;
		const effort = match ? match[2]! : null;

		let group = grouped.get(baseId);
		if (!group) {
			group = { name: entry.name, efforts: new Set<string>(), hasBare: false };
			grouped.set(baseId, group);
		}
		if (!group.name && entry.name) group.name = entry.name;
		if (effort) group.efforts.add(effort);
		else group.hasBare = true;
	}

	const result: Model<Api>[] = [];
	for (const [baseId, group] of grouped) {
		const existing = fallbackById.get(baseId);
		const thinkingLevelMap = group.efforts.size > 0
			? defaultThinkingMapForEfforts(group.efforts)
			: existing?.thinkingLevelMap ?? defaultThinkingMapForEfforts(group.efforts);

		result.push({
			api: ANTIGRAVITY_API,
			provider: ANTIGRAVITY_PROVIDER,
			baseUrl: "",
			input: existing?.input ?? ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			reasoning: existing?.reasoning ?? true,
			contextWindow: existing?.contextWindow ?? 1_048_576,
			maxTokens: existing?.maxTokens ?? 65_536,
			id: baseId,
			name: existing?.name ?? prettifyModelName(baseId, group.name),
			thinkingLevelMap,
		});
	}

	return result;
}

/** Merge live-discovered ACP models with bundled fallbacks (discovered first, deduplicated by id). */
export function mergeAntigravityModels(
	discovered: readonly Model<Api>[],
	fallbackModels: readonly Model<Api>[],
): Model<Api>[] {
	const merged = new Map<string, Model<Api>>();
	for (const model of discovered) merged.set(model.id, model);
	for (const model of fallbackModels) {
		if (!merged.has(model.id)) merged.set(model.id, model);
	}
	return [...merged.values()];
}

export function getDiscoveredAntigravityModels(): readonly Model<Api>[] {
	return discoveryGlobal[DISCOVERED_MODELS_KEY] ?? [];
}

export function recordDiscoveredAcpModels(
	available: readonly AcpAvailableModel[] | undefined,
	fallbackModels: readonly Model<Api>[],
): readonly Model<Api>[] {
	const parsed = parseDiscoveredAcpModels(available, fallbackModels);
	if (parsed.length > 0) {
		discoveryGlobal[DISCOVERED_MODELS_KEY] = parsed;
	}
	return getDiscoveredAntigravityModels();
}

export function clearDiscoveredAntigravityModels(): void {
	discoveryGlobal[DISCOVERED_MODELS_KEY] = undefined;
}

/** Resolve the exact suffix for a discovered or fallback model's thinkingLevelMap. */
export function resolveEffortSuffixForModel(
	model: Model<Api> | undefined,
	level: ThinkingLevel | undefined,
): string | null {
	const map = model?.thinkingLevelMap;
	if (!map) return null;

	const supported = Object.values(map).filter((v): v is string => typeof v === "string" && v.length > 0);
	if (supported.length <= 1) return null;

	const requested = level ?? "medium";
	const direct = map[requested];
	if (typeof direct === "string" && direct.length > 0) return direct;

	// Graceful downgrade when the requested tier isn't supported by this model.
	const order: ThinkingLevel[] = requested === "max" || requested === "xhigh"
		? ["xhigh", "high", "medium", "low"]
		: requested === "minimal"
			? ["low", "medium", "high"]
			: ["medium", "high", "low"];
	for (const candidate of order) {
		const mapped = map[candidate];
		if (typeof mapped === "string" && mapped.length > 0) return mapped;
	}
	return null;
}
