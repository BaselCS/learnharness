import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Agent, AgentEvent, AgentMessage, AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, JsonObject, Message, Model, StopReason, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";

import packageMetadata from "../../../package.json" with { type: "json" };
import { externalCliEnv } from "../../core/auth-env.ts";
import { newMessageId, SEND_TO_USER_TOOL, sendToUserText, toLlmMessages, type LhMessage } from "../../core/native-messages.ts";
import { QUESTION_TOOLS } from "../../core/pending.ts";
import { NARRATION_GUARD_MAX_BLOCKS } from "../narration-guard.ts";
import { AcpClient, type AcpPromptResult, type AcpSessionUpdate } from "./acp-client.ts";
import { assertAntigravityMinimumVersion } from "./installation.ts";
import { AntigravityError } from "./constants.ts";
import { ACP_MCP_SERVER_NAME, createDirectMcpServer, type DirectMcpServer } from "./mcp-server.ts";
import { recordDiscoveredAcpModels, type AcpAvailableModel } from "./models-discovery.ts";
import { ANTIGRAVITY_MODELS, toAcpModelId } from "./provider.ts";
import { hasNonEmptyPromptBlocks, toAcpPromptBlocks } from "./transcript.ts";

export type RunAcpBinaryOptions = { cwd: string; env: NodeJS.ProcessEnv };
export type RunAcpBinary = (
	args: string[],
	options: RunAcpBinaryOptions,
) => ChildProcessWithoutNullStreams | null | Promise<ChildProcessWithoutNullStreams | null>;

const SESSION_IDLE_MS = 15 * 60_000;

const STOP_REASONS: Record<string, StopReason> = {
	end_turn: "stop",
	stop_sequence: "stop",
	max_tokens: "length",
	max_turn_requests: "length",
	refusal: "error",
	cancelled: "aborted",
};

async function defaultRunAcp(args: string[], options: RunAcpBinaryOptions): Promise<ChildProcessWithoutNullStreams | null> {
	const binary = await assertAntigravityMinimumVersion();
	if (!binary) return null;
	return spawn(binary, args, {
		cwd: options.cwd,
		env: options.env,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
}

type AcpAssistantSnapshot = AssistantMessage & Pick<LhMessage, "id" | "cliContextWindow">;

function createAssistantSnapshot(model: Model<Api>): AcpAssistantSnapshot {
	return {
		id: newMessageId(),
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

function messageIdOf(message: AgentMessage | undefined): string | null {
	const id = (message as { id?: unknown } | undefined)?.id;
	return typeof id === "string" && id.length > 0 ? id : null;
}

function latestCompactionId(messages: readonly AgentMessage[]): string | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i] as { role?: string; customType?: string; id?: string } | undefined;
		if (m?.role === "custom" && m.customType === "compaction") {
			return typeof m.id === "string" && m.id.length > 0 ? m.id : `idx:${i}`;
		}
	}
	return null;
}

export type PermissionScope = {
	allowedToolNames?: ReadonlySet<string>;
	activeSessionId?: string | null;
};

/**
 * Scope ACP permission requests strictly to LearnHarness's own declared MCP
 * tools and active session ID. Supports both direct `mcp_learnharness_<tool>`
 * names and lazy `call_mcp_tool` calls targeting `ServerName: "learnharness"`.
 * Never trust display titles, which could allow built-in tools to spoof approval.
 */
export function isLearnHarnessPermissionRequest(
	params: Record<string, unknown>,
	scope?: PermissionScope,
): boolean {
	if (scope?.activeSessionId && typeof params.sessionId === "string" && params.sessionId !== scope.activeSessionId) {
		return false;
	}
	const toolCall = params.toolCall as {
		name?: unknown;
		args?: { ServerName?: unknown; ToolName?: unknown };
		rawInput?: { ServerName?: unknown; ToolName?: unknown };
	} | undefined;
	const name = typeof toolCall?.name === "string" ? toolCall.name : "";
	const prefix = `mcp_${ACP_MCP_SERVER_NAME}_`;

	let qualifiedName: string | null = null;
	if (name.startsWith(prefix)) {
		qualifiedName = name;
	} else if (name === "call_mcp_tool") {
		const payload = toolCall?.rawInput ?? toolCall?.args;
		const serverName = typeof payload?.ServerName === "string" ? payload.ServerName : "";
		const toolName = typeof payload?.ToolName === "string" ? payload.ToolName : "";
		if (serverName === ACP_MCP_SERVER_NAME && toolName.length > 0) {
			qualifiedName = `${prefix}${toolName}`;
		}
	}

	if (!qualifiedName) return false;
	if (scope?.allowedToolNames) {
		return scope.allowedToolNames.has(qualifiedName);
	}
	return true;
}

type SchemaLike = {
	type?: string;
	const?: unknown;
	enum?: unknown[];
	anyOf?: SchemaLike[];
	oneOf?: SchemaLike[];
	items?: SchemaLike;
	properties?: Record<string, SchemaLike>;
	required?: string[];
};

function formatSchemaType(schema: unknown, depth = 0): string {
	if (!schema || typeof schema !== "object") return "any";
	const s = schema as SchemaLike;
	if ("const" in s) return JSON.stringify(s.const);
	if (Array.isArray(s.enum) && s.enum.length > 0) {
		return s.enum.map((v) => JSON.stringify(v)).join(" | ");
	}
	const variants = s.anyOf ?? s.oneOf;
	if (Array.isArray(variants) && variants.length > 0) {
		const parts = [...new Set(variants.map((v) => formatSchemaType(v, depth + 1)))];
		return parts.join(" | ");
	}
	if (s.type === "array") {
		return `Array<${formatSchemaType(s.items, depth + 1)}>`;
	}
	if (s.type === "object" && s.properties && depth < 2) {
		const req = new Set(Array.isArray(s.required) ? s.required : []);
		const fields = Object.keys(s.properties).map((key) => `${key}${req.has(key) ? "*" : "?"}`);
		return `{${fields.join(", ")}}`;
	}
	return typeof s.type === "string" ? s.type : "any";
}

function formatToolParameters(parameters: unknown): string {
	if (!parameters || typeof parameters !== "object") return "";
	const schema = parameters as SchemaLike;
	if (!schema.properties || typeof schema.properties !== "object") return "";
	const req = new Set(Array.isArray(schema.required) ? schema.required : []);
	const entries = Object.entries(schema.properties).map(
		([key, prop]) => `${key}${req.has(key) ? "*" : "?"}: ${formatSchemaType(prop)}`,
	);
	return entries.join(", ");
}

/**
 * Antigravity ACP appends the host system prompt after its own coding-agent
 * prompt and exposes LearnHarness's MCP tools either directly under
 * `mcp_learnharness_<name>` or lazily through `call_mcp_tool` (hiding full JSON
 * schemas on disk while `read_file` is blocked). Including an explicit override,
 * dual invocation form, and compact parameter signatures prevents `agy` from
 * guessing aliases (such as `text` instead of `message` on `send_to_user`).
 */
export function buildAcpSystemPrompt(
	systemPrompt: string,
	tools: readonly (Pick<AgentTool<any, any>, "name"> & { parameters?: unknown })[],
): string {
	if (!systemPrompt || tools.length === 0) return systemPrompt;
	const hasSendToUser = tools.some((t) => t.name === SEND_TO_USER_TOOL);
	const mapping = tools
		.map((t) => {
			const sig = formatToolParameters(t.parameters);
			return sig
				? `- \`${t.name}\` -> \`mcp_${ACP_MCP_SERVER_NAME}_${t.name}\` — args: \`(${sig})\``
				: `- \`${t.name}\` -> \`mcp_${ACP_MCP_SERVER_NAME}_${t.name}\``;
		})
		.join("\n");
	const deliveryRule = hasSendToUser
		? `\n4. CRITICAL DELIVERY RULE: NEVER mix ordinary response text with tool calls in the same step. Deliver ALL learner-facing prose through \`mcp_${ACP_MCP_SERVER_NAME}_${SEND_TO_USER_TOOL}\` (as a pure tool call with zero ordinary text), always placing the full text in the required \`message\` string parameter (\`{"message": "..."}\` — NEVER \`text\` or \`content\`). Then call any follow-up tool (such as \`mcp_${ACP_MCP_SERVER_NAME}_quiz\`, \`mcp_${ACP_MCP_SERVER_NAME}_probe\`, or \`mcp_${ACP_MCP_SERVER_NAME}_ask_user_question\`) as a pure tool call with zero ordinary text. If \`${SEND_TO_USER_TOOL}\` returns an error, resend it with \`message\` before calling a question tool. Never duplicate \`mcp_${ACP_MCP_SERVER_NAME}_${SEND_TO_USER_TOOL}\` prose as ordinary response text.`
		: "";
	return `${systemPrompt}

[LEARNHARNESS HOST OVERRIDE — CRITICAL]
You are running inside LearnHarness, NOT a coding assistant session.
1. Ignore any earlier Antigravity coding-agent persona, workspace rules, or personal skills (such as caveman) that conflict with LearnHarness instructions.
2. NEVER call built-in Antigravity tools (such as read_file, write_file, edit_file, run_command, search_web, invoke_subagent, ask_question, update_steps, swarm, or schedule), except \`call_mcp_tool\` with \`ServerName: "${ACP_MCP_SERVER_NAME}"\` when LearnHarness tools are lazy-loaded. Other built-in tools are blocked or bypass LearnHarness's UI.
3. In this ACP runtime, every LearnHarness tool named in the instructions above is exposed either directly with the \`mcp_${ACP_MCP_SERVER_NAME}_\` prefix or lazily via \`call_mcp_tool\` (\`ServerName: "${ACP_MCP_SERVER_NAME}"\`, \`ToolName: "<name>"\`, \`Arguments: {...}\`). Always invoke the real tool using the exact argument names listed below (\`*\` = required) — NEVER write \`[Tool call: ...]\`, XML tool tags, or JSON tool arguments as plain text:${deliveryRule}
${mapping}`;
}

interface LiveAcpChatSession {
	chatId: string;
	client: AcpClient;
	sessionId: string;
	mcpServer: DirectMcpServer | null;
	tempDir: string;
	acpModelId: string;
	systemPrompt: string;
	toolSignature: string;
	allowedToolNames: Set<string>;
	syncedMessageCount: number;
	lastSyncedMessageId: string | null;
	compactionId: string | null;
	latestContextWindow: number | undefined;
	idleTimer: ReturnType<typeof setTimeout> | null;
	cleanup: (force?: boolean) => Promise<void>;
}

function findWarmDeltaStart(messages: readonly AgentMessage[], session: LiveAcpChatSession): number | null {
	if (latestCompactionId(messages) !== session.compactionId) return null;
	if (session.lastSyncedMessageId) {
		for (let i = messages.length - 1; i >= 0; i--) {
			if (messageIdOf(messages[i]) === session.lastSyncedMessageId) {
				return i + 1 < messages.length ? i + 1 : null;
			}
		}
		return null;
	}
	return messages.length > session.syncedMessageCount ? session.syncedMessageCount : null;
}

const LIVE_SESSIONS_KEY = Symbol.for("lh.antigravity.live-acp-sessions");
const SHUTDOWN_HOOKS_KEY = Symbol.for("lh.antigravity.shutdown-hooks");
const globalSessions = globalThis as typeof globalThis & {
	[LIVE_SESSIONS_KEY]?: Map<string, LiveAcpChatSession>;
	[SHUTDOWN_HOOKS_KEY]?: boolean;
};
const liveChatSessions: Map<string, LiveAcpChatSession> = globalSessions[LIVE_SESSIONS_KEY]
	?? (globalSessions[LIVE_SESSIONS_KEY] = new Map<string, LiveAcpChatSession>());

export async function closeAllLiveAcpSessions(force = false): Promise<void> {
	const sessions = [...liveChatSessions.values()];
	liveChatSessions.clear();
	await Promise.allSettled(sessions.map((session) => session.cleanup(force)));
}

function ensureProcessShutdownHooks(): void {
	if (globalSessions[SHUTDOWN_HOOKS_KEY]) return;
	globalSessions[SHUTDOWN_HOOKS_KEY] = true;
	const cleanupAll = () => {
		for (const session of liveChatSessions.values()) {
			clearSessionIdleTimer(session);
			session.client.close({ force: true });
		}
		liveChatSessions.clear();
	};
	process.once("exit", cleanupAll);
	process.once("SIGINT", cleanupAll);
	process.once("SIGTERM", cleanupAll);
}

function clearSessionIdleTimer(session: LiveAcpChatSession): void {
	if (session.idleTimer) {
		clearTimeout(session.idleTimer);
		session.idleTimer = null;
	}
}

function scheduleSessionIdleExpiry(session: LiveAcpChatSession): void {
	clearSessionIdleTimer(session);
	session.idleTimer = setTimeout(() => {
		if (liveChatSessions.get(session.chatId) === session) {
			liveChatSessions.delete(session.chatId);
		}
		void session.cleanup();
	}, SESSION_IDLE_MS);
	session.idleTimer.unref?.();
}

export async function closeLiveAcpSession(chatId: string): Promise<void> {
	const session = liveChatSessions.get(chatId);
	if (!session) return;
	liveChatSessions.delete(chatId);
	await session.cleanup();
}

export interface AcpFrontendOptions {
	/** When provided, keeps one persistent `agy acp` session alive across turns for this chat. */
	chatId?: string;
	onUsage?: (usage: AssistantMessage["usage"], model: string) => void;
	runAcp?: RunAcpBinary;
}

/**
 * True ACP Frontend Adapter for LearnHarness.
 *
 * Lets the unmodified `agy acp` binary own the entire agent loop end-to-end.
 * LearnHarness acts purely as:
 *   1. An ACP frontend rendering `session/update` events onto the UI stream
 *   2. A standard MCP server (`createDirectMcpServer`) executing LearnHarness's
 *      domain tools directly and returning results immediately to `agy`.
 *
 * When `chatId` is supplied, the ACP session stays warm across follow-up turns
 * (15-minute idle expiry) so subsequent turns skip cold start and keep prompt
 * caching hot.
 */
export function createAcpFrontendAgent(
	base: Agent,
	onUsageOrOpts?: ((usage: AssistantMessage["usage"], model: string) => void) | AcpFrontendOptions,
	runAcpArg?: RunAcpBinary,
): Agent {
	const opts: AcpFrontendOptions = typeof onUsageOrOpts === "function"
		? { onUsage: onUsageOrOpts, runAcp: runAcpArg }
		: (onUsageOrOpts ?? {});
	const onUsage = opts.onUsage;
	const runAcp = opts.runAcp ?? defaultRunAcp;
	const chatId = opts.chatId;

	const listeners = new Set<(event: AgentEvent) => void>();
	let aborted = false;
	let activeClient: AcpClient | null = null;
	let activeSessionId: string | null = null;

	const emit = (event: AgentEvent) => {
		for (const listener of listeners) listener(event);
	};

	const proxy = new Proxy(base, {
		get(target, prop, receiver) {
			if (prop === "subscribe") {
				return (listener: (event: AgentEvent) => void) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				};
			}

			if (prop === "abort") {
				return () => {
					aborted = true;
					if (activeClient && activeSessionId) {
						activeClient.notify("session/cancel", { sessionId: activeSessionId });
					}
					activeClient?.close({ force: true });
				};
			}

			if (prop === "prompt") {
				return async (input: string | AgentMessage | AgentMessage[]) => {
					const toAdd: AgentMessage[] = typeof input === "string"
						? [{ role: "user", content: input, timestamp: Date.now() } as AgentMessage]
						: Array.isArray(input)
							? input
							: [input];
					target.state.messages.push(...toAdd);
					await (proxy as Agent).continue();
				};
			}

			if (prop === "continue") {
				return async () => {
					aborted = false;
					const state = target.state;
					const model = state.model as Model<Api>;
					const acpModelId = toAcpModelId(model.id, state.thinkingLevel === "off" ? undefined : state.thinkingLevel);
					const tools = state.tools ?? [];
					const toolSignature = tools.map((t) => t.name).sort().join(",");
					const systemPrompt = state.systemPrompt ?? "";
					const initialCount = state.messages.length;

					let currentAssistant: AcpAssistantSnapshot | null = null;
					let thinkingIndex: number | null = null;
					let textIndex: number | null = null;
					let latestContextWindow: number | undefined;
					let stoppedForQuestion = false;
					let unsubscribeUpdate: (() => void) | null = null;
					let liveSession: LiveAcpChatSession | null = null;
					let reusedSession = false;
					let warmDeltaStart = 0;

					const ensureAssistantMessage = (): AcpAssistantSnapshot => {
						if (!currentAssistant) {
							currentAssistant = createAssistantSnapshot(model);
							if (latestContextWindow !== undefined) {
								currentAssistant.cliContextWindow = latestContextWindow;
							}
							thinkingIndex = null;
							textIndex = null;
							emit({ type: "message_start", message: currentAssistant });
						}
						return currentAssistant;
					};

					const flushAssistantMessage = (reason: StopReason, usage?: AcpPromptResult["usage"], errorMessage?: string) => {
						if (!currentAssistant) return;
						currentAssistant.stopReason = reason;
						if (errorMessage) currentAssistant.errorMessage = errorMessage;
						if (latestContextWindow !== undefined) {
							currentAssistant.cliContextWindow = latestContextWindow;
						}
						if (usage) {
							const input = usage.inputTokens ?? 0;
							const output = (usage.outputTokens ?? 0) + (usage.thoughtTokens ?? 0);
							const cacheRead = usage.cachedReadTokens ?? 0;
							const cacheWrite = usage.cachedWriteTokens ?? 0;
							currentAssistant.usage = {
								input,
								output,
								cacheRead,
								cacheWrite,
								totalTokens: usage.totalTokens ?? (input + output + cacheRead + cacheWrite),
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							};
							onUsage?.(currentAssistant.usage, `${model.provider}:${model.id}`);
						}
						const settled = currentAssistant;
						currentAssistant = null;
						thinkingIndex = null;
						textIndex = null;
						state.messages.push(settled as AgentMessage);
						emit({ type: "message_end", message: settled });
					};

					const isQuestionTool = (toolName: string) =>
						(QUESTION_TOOLS as readonly string[]).includes(toolName) || toolName === "problem";
					let lastSendToUserHadText = false;
					let failedSendToUserPending = false;
					let failedSendToUserBlocks = 0;

					const mcpCallbacks = {
						beforeToolExecute: (_toolCallId: string, toolName: string) => {
							if (stoppedForQuestion) return undefined;
							if (isQuestionTool(toolName) && failedSendToUserPending && failedSendToUserBlocks < NARRATION_GUARD_MAX_BLOCKS) {
								failedSendToUserBlocks++;
								return {
									block: true,
									reason: `Your previous \`${SEND_TO_USER_TOOL}\` call failed, so the learner has not seen that explanation. Resend your learner-facing prose through \`${SEND_TO_USER_TOOL}\` with the required non-empty \`message\` string (\`{"message": "..."}\`), then retry this question.`,
								};
							}
							return undefined;
						},
						onToolStart: (toolCallId: string, toolName: string, args: JsonObject) => {
							if (stoppedForQuestion) return;
							const msg = ensureAssistantMessage();
							const call: ToolCall = {
								type: "toolCall",
								id: toolCallId,
								name: toolName,
								arguments: args,
							};
							if (toolName === SEND_TO_USER_TOOL) {
								lastSendToUserHadText = sendToUserText(call) !== undefined;
							}
							msg.content.push(call);
							emit({ type: "message_update", message: msg, assistantMessageEvent: { type: "toolcall_end", contentIndex: msg.content.length - 1, toolCall: call, partial: msg } });
							flushAssistantMessage("toolUse");
							emit({ type: "tool_execution_start", toolCallId, toolName, args });
						},
						onToolEnd: (toolCallId: string, toolName: string, result: AgentToolResult<unknown>, isError: boolean) => {
							if (stoppedForQuestion) return;
							if (toolName === SEND_TO_USER_TOOL) {
								failedSendToUserPending = isError || !lastSendToUserHadText;
							}
							emit({ type: "tool_execution_end", toolCallId, toolName, result, isError });
							const isQuestionPose = !isError && isQuestionTool(toolName);
							if (isQuestionPose) {
								stoppedForQuestion = true;
								const cancelClient = activeClient;
								const cancelSessionId = activeSessionId;
								if (cancelClient && cancelSessionId) {
									setImmediate(() => cancelClient.notify("session/cancel", { sessionId: cancelSessionId }));
								}
								return;
							}
							const toolResultMsg: ToolResultMessage & Pick<LhMessage, "id"> = {
								id: newMessageId(),
								role: "toolResult",
								toolCallId,
								toolName,
								content: result.content,
								details: result.details as ToolResultMessage["details"],
								isError,
								timestamp: Date.now(),
							};
							state.messages.push(toolResultMsg as AgentMessage);
							emit({ type: "message_start", message: toolResultMsg });
							emit({ type: "message_end", message: toolResultMsg });
						},
					};

					emit({ type: "agent_start" });
					emit({ type: "turn_start" });

					let shouldKeepAlive = false;

					try {
						// 1. Reuse a warm persistent ACP session for this chat if compatible.
						if (chatId) {
							const existing = liveChatSessions.get(chatId);
							if (existing) {
								const deltaStart = findWarmDeltaStart(state.messages, existing);
								const compatible = !existing.client.isClosed
									&& existing.systemPrompt === systemPrompt
									&& existing.toolSignature === toolSignature
									&& deltaStart !== null;
								if (compatible) {
									clearSessionIdleTimer(existing);
									if (existing.acpModelId !== acpModelId) {
										try {
											await existing.client.request("session/set_model", {
												sessionId: existing.sessionId,
												modelId: acpModelId,
											});
											existing.acpModelId = acpModelId;
										} catch {
											// Model switch failed on warm session: fall back cleanly to a fresh session.
											liveChatSessions.delete(chatId);
											await existing.cleanup(true);
											liveSession = null;
										}
									}
									if (liveChatSessions.get(chatId) === existing) {
										liveSession = existing;
										reusedSession = true;
										warmDeltaStart = deltaStart;
										latestContextWindow = existing.latestContextWindow;
										existing.mcpServer?.updateHandlers(tools, mcpCallbacks);
									}
								} else {
									liveChatSessions.delete(chatId);
									await existing.cleanup();
								}
							}
						}

						// 2. Otherwise spin up a fresh `agy acp --stdio --process-per-session --sandbox` session.
						if (!liveSession) {
							ensureProcessShutdownHooks();
							const tempDir = await mkdtemp(join(tmpdir(), "lh-agy-acp-"));
							let mcpServer: DirectMcpServer | null = null;
							let client: AcpClient | null = null;
							let cleaned = false;
							const allowedToolNames = new Set(tools.map((t) => `mcp_${ACP_MCP_SERVER_NAME}_${t.name}`));
							let createdSessionId: string | null = null;

							const cleanup = async (force = false) => {
								if (cleaned) return;
								cleaned = true;
								if (liveSession) clearSessionIdleTimer(liveSession);
								if (chatId && liveChatSessions.get(chatId) === liveSession) {
									liveChatSessions.delete(chatId);
								}
								client?.close({ force });
								if (mcpServer) await mcpServer.close().catch(() => {});
								await rm(tempDir, { recursive: true, force: true }).catch(() => {});
							};

							try {
								if (tools.length > 0) {
									mcpServer = await createDirectMcpServer(tools, mcpCallbacks);
								}

								const child = await runAcp(
									[
										"acp",
										"--stdio",
										"--process-per-session",
										"--include-default-customizations=false",
										"--sandbox",
									],
									{ cwd: tempDir, env: externalCliEnv() },
								);
								if (!child) {
									throw new Error(AntigravityError.NotInstalled);
								}

								client = new AcpClient(child, (params) => isLearnHarnessPermissionRequest(params, {
									allowedToolNames,
									activeSessionId: createdSessionId,
								}));

								await client.request("initialize", {
									protocolVersion: 1,
									clientCapabilities: {},
									clientInfo: { name: packageMetadata.name, version: packageMetadata.version },
								});

								const sessionParams: Record<string, unknown> = {
									cwd: tempDir,
									mcpServers: mcpServer ? [mcpServer.mcpServer] : [],
								};
								const effectiveSystemPrompt = buildAcpSystemPrompt(systemPrompt, tools);
								if (effectiveSystemPrompt) {
									sessionParams._meta = {
										antigravity: {
											systemPrompt: { append: effectiveSystemPrompt },
										},
									};
								}

								const created = await client.request<{
									sessionId: string;
									models?: { currentModelId?: string; availableModels?: AcpAvailableModel[] };
								}>("session/new", sessionParams);
								createdSessionId = created.sessionId;
								recordDiscoveredAcpModels(created.models?.availableModels, ANTIGRAVITY_MODELS);

								// Skip redundant session/set_model if session/new already started on acpModelId.
								if (created.models?.currentModelId !== acpModelId) {
									await client.request("session/set_model", {
										sessionId: created.sessionId,
										modelId: acpModelId,
									});
								}

								liveSession = {
									chatId: chatId ?? "",
									client,
									sessionId: created.sessionId,
									mcpServer,
									tempDir,
									acpModelId,
									systemPrompt,
									toolSignature,
									allowedToolNames,
									syncedMessageCount: 0,
									lastSyncedMessageId: null,
									compactionId: latestCompactionId(state.messages),
									latestContextWindow: undefined,
									idleTimer: null,
									cleanup,
								};
							} catch (setupError) {
								await cleanup(true);
								throw setupError;
							}
						}

						activeClient = liveSession.client;
						activeSessionId = liveSession.sessionId;

						unsubscribeUpdate = liveSession.client.onUpdate((update: AcpSessionUpdate) => {
							if (stoppedForQuestion) return;
							if (update.sessionUpdate === "usage_update") {
								const size = typeof update.size === "number" && Number.isSafeInteger(update.size) && update.size > 0 ? update.size : undefined;
								if (size !== undefined) {
									latestContextWindow = size;
									if (liveSession) liveSession.latestContextWindow = size;
									if (currentAssistant) currentAssistant.cliContextWindow = size;
								}
								return;
							}

							if (update.sessionUpdate === "agent_thought_chunk") {
								const content = update.content as { type?: string; text?: string } | undefined;
								const text = content?.type === "text" ? content.text : undefined;
								if (!text) return;
								const msg = ensureAssistantMessage();
								textIndex = null;
								if (thinkingIndex === null) {
									thinkingIndex = msg.content.length;
									msg.content.push({ type: "thinking", thinking: "" });
								}
								const block = msg.content[thinkingIndex];
								if (block?.type === "thinking") {
									block.thinking += text;
									emit({ type: "message_update", message: msg, assistantMessageEvent: { type: "thinking_delta", contentIndex: thinkingIndex, delta: text, partial: msg } });
								}
								return;
							}

							if (update.sessionUpdate === "agent_message_chunk") {
								const content = update.content as { type?: string; text?: string } | undefined;
								const text = content?.type === "text" ? content.text : undefined;
								if (!text) return;
								const msg = ensureAssistantMessage();
								thinkingIndex = null;
								if (textIndex === null) {
									textIndex = msg.content.length;
									msg.content.push({ type: "text", text: "" });
								}
								const block = msg.content[textIndex];
								if (block?.type === "text") {
									block.text += text;
									emit({ type: "message_update", message: msg, assistantMessageEvent: { type: "text_delta", contentIndex: textIndex, delta: text, partial: msg } });
								}
							}
						});

						// Project through LearnHarness's canonical `toLlmMessages` seam so
						// model-facing custom markers (probe-handoff, subagent-steer, compaction,
						// graph-context, practice-thinking, side-question) reach ACP instead of
						// being dropped, and UI-only markers (plan-block) are stripped.
						const rawMessagesToSend = reusedSession
							? state.messages.slice(warmDeltaStart)
							: state.messages;
						const llmMessages = toLlmMessages(rawMessagesToSend);
						const promptBlocks = toAcpPromptBlocks(llmMessages);

						const saveWarmSync = () => {
							if (chatId && liveSession && !aborted && !liveSession.client.isClosed) {
								liveSession.syncedMessageCount = state.messages.length;
								liveSession.lastSyncedMessageId = messageIdOf(state.messages[state.messages.length - 1]);
								liveSession.compactionId = latestCompactionId(state.messages);
								liveChatSessions.set(chatId, liveSession);
								scheduleSessionIdleExpiry(liveSession);
								shouldKeepAlive = true;
							}
						};

						if (!hasNonEmptyPromptBlocks(promptBlocks)) {
							saveWarmSync();
							const newMessages = state.messages.slice(initialCount);
							const lastMessage = newMessages[newMessages.length - 1] ?? createAssistantSnapshot(model);
							emit({ type: "turn_end", message: lastMessage, toolResults: [] });
							emit({ type: "agent_end", messages: newMessages });
							return;
						}

						const result = await liveSession.client.request<AcpPromptResult>("session/prompt", {
							sessionId: liveSession.sessionId,
							prompt: promptBlocks,
						});

						const reason = stoppedForQuestion
							? "stop"
							: aborted
								? "aborted"
								: (result?.stopReason && STOP_REASONS[result.stopReason]) || "stop";

						if (currentAssistant && !stoppedForQuestion) {
							flushAssistantMessage(reason, result?.usage);
						} else if (result?.usage) {
							const lastAssistant = [...state.messages]
								.slice(initialCount)
								.reverse()
								.find((m): m is AssistantMessage => m.role === "assistant");
							if (lastAssistant) {
								const input = result.usage.inputTokens ?? 0;
								const output = (result.usage.outputTokens ?? 0) + (result.usage.thoughtTokens ?? 0);
								const cacheRead = result.usage.cachedReadTokens ?? 0;
								const cacheWrite = result.usage.cachedWriteTokens ?? 0;
								lastAssistant.usage = {
									input,
									output,
									cacheRead,
									cacheWrite,
									totalTokens: result.usage.totalTokens ?? (input + output + cacheRead + cacheWrite),
									cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
								};
								onUsage?.(lastAssistant.usage, `${model.provider}:${model.id}`);
							}
						}

						saveWarmSync();

						const newMessages = state.messages.slice(initialCount);
						const lastMessage = newMessages[newMessages.length - 1] ?? createAssistantSnapshot(model);
						emit({ type: "turn_end", message: lastMessage, toolResults: [] });
						emit({ type: "agent_end", messages: newMessages });
					} catch (error) {
						if (stoppedForQuestion) {
							if (chatId && liveSession && !liveSession.client.isClosed) {
								liveSession.syncedMessageCount = state.messages.length;
								liveSession.lastSyncedMessageId = messageIdOf(state.messages[state.messages.length - 1]);
								liveSession.compactionId = latestCompactionId(state.messages);
								liveChatSessions.set(chatId, liveSession);
								scheduleSessionIdleExpiry(liveSession);
								shouldKeepAlive = true;
							}
							const newMessages = state.messages.slice(initialCount);
							const lastMessage = newMessages[newMessages.length - 1] ?? createAssistantSnapshot(model);
							emit({ type: "turn_end", message: lastMessage, toolResults: [] });
							emit({ type: "agent_end", messages: newMessages });
						} else {
							const errMsg = error instanceof Error ? error.message : String(error);
							const msg = ensureAssistantMessage();
							flushAssistantMessage(aborted ? "aborted" : "error", undefined, errMsg);
							const newMessages = state.messages.slice(initialCount);
							emit({ type: "turn_end", message: msg, toolResults: [] });
							emit({ type: "agent_end", messages: newMessages });
						}
					} finally {
						unsubscribeUpdate?.();
						activeClient = null;
						activeSessionId = null;
						if (liveSession && !shouldKeepAlive) {
							await liveSession.cleanup();
						}
					}
				};
			}

			return Reflect.get(target, prop, receiver);
		},
	});

	return proxy;
}
