/**
 * Lightweight FIFO concurrency semaphore for background `agy acp` tasks
 * (e.g. Knowledge Graph extraction, compaction, side questions) so parallel
 * background jobs do not spawn unbounded Antigravity language-server processes.
 */

type Waiter = {
	resolve: (release: () => void) => void;
	reject: (error: Error) => void;
	signal?: AbortSignal;
	onAbort?: () => void;
};

export class ConcurrencySemaphore {
	private readonly maxConcurrency: number;
	private active = 0;
	private readonly queue: Waiter[] = [];

	constructor(maxConcurrency: number) {
		this.maxConcurrency = Math.max(1, Math.floor(maxConcurrency));
	}

	get activeCount(): number {
		return this.active;
	}

	get pendingCount(): number {
		return this.queue.length;
	}

	acquire(signal?: AbortSignal): Promise<() => void> {
		if (signal?.aborted) {
			return Promise.reject(new Error("Request was aborted"));
		}

		if (this.active < this.maxConcurrency) {
			this.active++;
			return Promise.resolve(this.createReleaser());
		}

		return new Promise<() => void>((resolve, reject) => {
			const waiter: Waiter = { resolve, reject, signal };
			if (signal) {
				const onAbort = () => {
					const idx = this.queue.indexOf(waiter);
					if (idx !== -1) this.queue.splice(idx, 1);
					reject(new Error("Request was aborted"));
				};
				waiter.onAbort = onAbort;
				signal.addEventListener("abort", onAbort, { once: true });
			}
			this.queue.push(waiter);
		});
	}

	private createReleaser(): () => void {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const next = this.queue.shift();
			if (next) {
				if (next.signal && next.onAbort) {
					next.signal.removeEventListener("abort", next.onAbort);
				}
				next.resolve(this.createReleaser());
				return;
			}
			this.active = Math.max(0, this.active - 1);
		};
	}
}

const DEFAULT_BACKGROUND_MAX_CONCURRENCY = 2;

function resolveBackgroundConcurrency(): number {
	const raw = process.env.AGY_MAX_CONCURRENCY;
	if (!raw) return DEFAULT_BACKGROUND_MAX_CONCURRENCY;
	const parsed = Number.parseInt(raw, 10);
	return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : DEFAULT_BACKGROUND_MAX_CONCURRENCY;
}

const SEMAPHORE_KEY = Symbol.for("lh.antigravity.background-semaphore");
const semGlobal = globalThis as typeof globalThis & { [SEMAPHORE_KEY]?: ConcurrencySemaphore };

export function getAntigravityBackgroundSemaphore(): ConcurrencySemaphore {
	if (!semGlobal[SEMAPHORE_KEY]) {
		semGlobal[SEMAPHORE_KEY] = new ConcurrencySemaphore(resolveBackgroundConcurrency());
	}
	return semGlobal[SEMAPHORE_KEY];
}
