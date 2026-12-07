/** A job payload as it travels through the queue. */
export interface JobEnvelope<
	TPayload = unknown,
	TName extends string = string,
> {
	/** Stable job name a processor dispatches on. */
	name: TName;
	/** Producer-supplied correlation/idempotency identifier. */
	correlationId: string;
	/** Processor-specific payload. */
	payload: TPayload;
	/** Epoch milliseconds when the producer enqueued the job. */
	enqueuedAt: number;
	/**
	 * Epoch milliseconds by which execution must stop — the serializable form
	 * of an {@link AbortSignal}, which cannot cross Redis. The scheduler sets
	 * this from its per-cycle timeout budget; the consumer arms a per-job
	 * `AbortController` from it and passes that signal to the handler. Absent
	 * means no deadline was imposed (legacy producers, event queues).
	 */
	deadlineAt?: number;
}

export type CreateJobEnvelopeOptions = {
	/**
	 * Producer-supplied correlation/idempotency identifier. Defaults to a
	 * fresh UUID per envelope.
	 */
	correlationId?: string;
	/**
	 * Absolute execution deadline forwarded to the consumer (see
	 * {@link JobEnvelope.deadlineAt}). Omitted entirely when not provided,
	 * so deadline-less producers (event queues, one-offs) stamp no key.
	 */
	deadlineAt?: number;
	/** Epoch ms stamped as `enqueuedAt`. Defaults to `Date.now()`. */
	enqueuedAt?: number;
};

/**
 * The single `JobEnvelope` constructor for every producer in this
 * package: lane one-offs ({@link import("./factories").enqueueOneOffJob}),
 * lazy event/RPC queues, and the queued scheduler executor all stamp
 * envelopes through here so `name`/`correlationId`/`payload`/`enqueuedAt`
 * (and the conditional `deadlineAt`) can never drift apart.
 */
export function createJobEnvelope<TPayload = unknown>(
	name: string,
	payload: TPayload,
	options: CreateJobEnvelopeOptions = {},
): JobEnvelope<TPayload> {
	return {
		name,
		correlationId: options.correlationId ?? crypto.randomUUID(),
		payload,
		enqueuedAt: options.enqueuedAt ?? Date.now(),
		...(options.deadlineAt !== undefined
			? { deadlineAt: options.deadlineAt }
			: {}),
	};
}

/** Normalized processor outcome, stored as the BullMQ job return value. */
export interface JobResult<TData = unknown> {
	ok: boolean;
	data?: TData;
	/** Machine-readable error code when `ok` is false. */
	error?: string;
	durationMs?: number;
}

/**
 * One execution cycle handed to an executor. The caller (scheduler runner)
 * owns the timeout budget, retries and schedule persistence. The production
 * executor is queued: it serializes {@link JobExecutionRequest.deadlineAt}
 * into the job envelope and the worker arms its own signal from it — the
 * caller's live signal itself cannot cross Redis.
 */
export interface JobExecutionRequest {
	/** Worker / job name this cycle belongs to. */
	worker: string;
	/** Identifier stable for the lifetime of this cycle. */
	correlationId: string;
	/** Epoch milliseconds when the cycle was scheduled. */
	scheduledAt: number;
	/**
	 * Aborted by the caller when the execution budget is exceeded. The
	 * queued executor does not forward this live signal (it forwards
	 * {@link JobExecutionRequest.deadlineAt} instead); a local executor
	 * (e.g. a test fake) may pass it straight to its handler.
	 */
	signal?: AbortSignal;
	/**
	 * Epoch-millisecond deadline for this cycle (cycle start + budget), set
	 * whenever the caller imposed one. Queued executors copy it into the job
	 * envelope so the worker can arm an equivalent abort signal from it.
	 */
	deadlineAt?: number;
}

/** Strategy used to execute a scheduled cycle. */
export interface JobExecutor {
	execute(request: JobExecutionRequest): Promise<number | boolean | void>;
}
