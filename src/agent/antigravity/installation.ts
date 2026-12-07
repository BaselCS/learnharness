import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { externalCliEnv } from "../../core/auth-env.ts";
import { ANTIGRAVITY_MINIMUM_VERSION, type AntigravityStatus } from "../../core/contracts/antigravity.ts";
import { getAntigravityBinary } from "./binary.ts";

export type ReadAntigravityVersion = (binary: string) => Promise<string>;

/** No shell, auth-status command, model call, or credential-file inspection. */
export const readAntigravityVersion: ReadAntigravityVersion = (binary) => new Promise((resolve, reject) => {
	execFile(binary, ["--version"], {
		cwd: tmpdir(),
		env: externalCliEnv(),
		windowsHide: true,
		timeout: 5_000,
		killSignal: "SIGKILL",
		maxBuffer: 4_096,
	}, (error, stdout) => (error ? reject(error) : resolve(stdout)));
});

export async function inspectAntigravityInstallation(
	findBinary: () => string | null = getAntigravityBinary,
	readVersion: ReadAntigravityVersion = readAntigravityVersion,
): Promise<AntigravityStatus> {
	const base = { version: null, minimumVersion: ANTIGRAVITY_MINIMUM_VERSION };
	const binary = findBinary();
	if (!binary) return { ...base, state: "not-found" };
	try {
		const output = await readVersion(binary);
		const match = /(\d+)\.(\d+)\.(\d+)/.exec(output.trim());
		if (!match) return { ...base, state: "version-unchecked" };
		const parts = match.slice(1).map(Number);
		if (!parts.every(Number.isSafeInteger)) return { ...base, state: "version-unchecked" };
		const minimum = ANTIGRAVITY_MINIMUM_VERSION.split(".").map(Number);
		const differing = parts.findIndex((part, index) => part !== minimum[index]);
		const meetsMinimum = differing === -1 || parts[differing]! > minimum[differing]!;
		return { ...base, version: parts.join("."), state: meetsMinimum ? "meets-minimum" : "update-required" };
	} catch {
		return { ...base, state: "version-unchecked" };
	}
}

const VERSION_CACHE_TTL_MS = 60_000;
let cachedVersionCheck: { binary: string; status: AntigravityStatus; expiresAt: number } | null = null;

export function clearAntigravityVersionCache(): void {
	cachedVersionCheck = null;
}

/**
 * Launch-time version guard with a short per-binary cache so warm/follow-up
 * launches avoid spawning `agy --version` repeatedly while still failing fast
 * with a clear upgrade error on outdated binaries.
 */
export async function assertAntigravityMinimumVersion(
	findBinary: () => string | null = getAntigravityBinary,
	readVersion: ReadAntigravityVersion = readAntigravityVersion,
	now: () => number = Date.now,
): Promise<string | null> {
	const binary = findBinary();
	if (!binary) return null;

	const currentTime = now();
	if (cachedVersionCheck && cachedVersionCheck.binary === binary && cachedVersionCheck.expiresAt > currentTime) {
		if (cachedVersionCheck.status.state === "update-required") {
			throw new Error(
				`Antigravity CLI ${cachedVersionCheck.status.version} requires an update. LearnHarness requires at least ${cachedVersionCheck.status.minimumVersion}; update agy outside LearnHarness.`,
			);
		}
		return binary;
	}

	const status = await inspectAntigravityInstallation(() => binary, readVersion);
	cachedVersionCheck = { binary, status, expiresAt: currentTime + VERSION_CACHE_TTL_MS };

	if (status.state === "update-required") {
		throw new Error(
			`Antigravity CLI ${status.version} requires an update. LearnHarness requires at least ${status.minimumVersion}; update agy outside LearnHarness.`,
		);
	}
	return binary;
}
