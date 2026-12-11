import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";

import { Type } from "typebox";

import { buildAcpSystemPrompt, createAcpFrontendAgent, isLearnHarnessPermissionRequest } from "../src/agent/antigravity/acp-agent.ts";
import { AcpClient } from "../src/agent/antigravity/acp-client.ts";
import { resolveAntigravityBinary } from "../src/agent/antigravity/binary.ts";
import { ConcurrencySemaphore } from "../src/agent/antigravity/concurrency.ts";
import { assertAntigravityMinimumVersion, clearAntigravityVersionCache, inspectAntigravityInstallation } from "../src/agent/antigravity/installation.ts";
import { createDirectMcpServer } from "../src/agent/antigravity/mcp-server.ts";
import { clearDiscoveredAntigravityModels, parseDiscoveredAcpModels, recordDiscoveredAcpModels } from "../src/agent/antigravity/models-discovery.ts";
import { ANTIGRAVITY_MODELS, getAntigravityModels, toAcpModelId } from "../src/agent/antigravity/provider.ts";
import { hasNonEmptyPromptBlocks, toAcpPromptBlocks } from "../src/agent/antigravity/transcript.ts";
import { needsSendToUser, sendToUserApplies, sendToUserTool } from "../src/agent/tools/send-to-user.ts";
import { withArgumentHeal } from "../src/agent/tools/heal.ts";
import { ANTIGRAVITY_MINIMUM_VERSION, ANTIGRAVITY_PROVIDER } from "../src/core/contracts/antigravity.ts";
import { toLlmMessages } from "../src/core/native-messages.ts";

test("resolveAntigravityBinary finds agy.exe in Windows LOCALAPPDATA\\agy\\bin", () => {
	const target = "C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.exe";
	const found = resolveAntigravityBinary({
		env: { PATH: "", LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" },
		platform: "win32",
		homeDir: "C:\\Users\\dev",
		isExecutable: (p) => p === target,
	});
	assert.equal(found, target);
});

test("inspectAntigravityInstallation classifies version states", async () => {
	const missing = await inspectAntigravityInstallation(() => null);
	assert.equal(missing.state, "not-found");

	const ok = await inspectAntigravityInstallation(
		() => "/usr/local/bin/agy",
		async () => "1.5.20\n",
	);
	assert.equal(ok.state, "meets-minimum");
	assert.equal(ok.version, "1.5.20");
	assert.equal(ok.minimumVersion, ANTIGRAVITY_MINIMUM_VERSION);

	const old = await inspectAntigravityInstallation(
		() => "/usr/local/bin/agy",
		async () => "1.4.0\n",
	);
	assert.equal(old.state, "update-required");
	assert.equal(old.version, "1.4.0");
});

test("toAcpModelId maps base models and thinking levels cleanly", () => {
	assert.equal(toAcpModelId("gemini-4-neon", "low"), "gemini-4-neon-low");
	assert.equal(toAcpModelId("gemini-4-neon", "medium"), "gemini-4-neon-medium");
	assert.equal(toAcpModelId("gemini-4-neon", "xhigh"), "gemini-4-neon-xhigh");
	assert.equal(toAcpModelId("gemini-4-carbon", "xhigh"), "gemini-4-carbon-high");
	assert.equal(toAcpModelId("claude-sonnet-5-5", undefined), "claude-sonnet-5-5-medium");
	assert.equal(toAcpModelId("gemini-pro-orchestrator-neon", "high"), "gemini-pro-orchestrator-neon");
	assert.ok(ANTIGRAVITY_MODELS.some((m) => m.id === "gemini-4-neon"));
});

test("toAcpPromptBlocks preserves text and images", () => {
	const blocks = toAcpPromptBlocks([
		{
			role: "user",
			content: [
				{ type: "text", text: "What is in this diagram?" },
				{ type: "image", data: "AAAA", mimeType: "image/png" },
			],
			timestamp: 1,
		},
	]);
	assert.deepEqual(blocks, [
		{ type: "text", text: "What is in this diagram?" },
		{ type: "image", data: "AAAA", mimeType: "image/png" },
	]);
});

test("isLearnHarnessPermissionRequest strictly approves only declared mcp_learnharness_* tools and active session", () => {
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { name: "mcp_learnharness_ask_user_question" } }), true);
	// Lazy call_mcp_tool format targeting learnharness server
	assert.equal(isLearnHarnessPermissionRequest({
		toolCall: {
			name: "call_mcp_tool",
			rawInput: { ServerName: "learnharness", ToolName: "send_to_user", Arguments: { message: "hi" } },
		},
	}), true);
	assert.equal(isLearnHarnessPermissionRequest({
		toolCall: {
			name: "call_mcp_tool",
			rawInput: { ServerName: "other_server", ToolName: "send_to_user" },
		},
	}), false);
	// Spoofing via display title must be rejected.
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { name: "run_command", title: "Run mcp_learnharness_probe" } }), false);
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { title: "Run mcp_learnharness_probe" } }), false);
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { name: "ls" } }), false);

	const scope = {
		allowedToolNames: new Set(["mcp_learnharness_quiz"]),
		activeSessionId: "sess-1",
	};
	assert.equal(isLearnHarnessPermissionRequest({ sessionId: "sess-1", toolCall: { name: "mcp_learnharness_quiz" } }, scope), true);
	assert.equal(isLearnHarnessPermissionRequest({
		sessionId: "sess-1",
		toolCall: { name: "call_mcp_tool", args: { ServerName: "learnharness", ToolName: "quiz" } },
	}, scope), true);
	assert.equal(isLearnHarnessPermissionRequest({
		sessionId: "sess-1",
		toolCall: { name: "call_mcp_tool", args: { ServerName: "learnharness", ToolName: "probe" } },
	}, scope), false);
	assert.equal(isLearnHarnessPermissionRequest({ sessionId: "sess-1", toolCall: { name: "mcp_learnharness_probe" } }, scope), false);
	assert.equal(isLearnHarnessPermissionRequest({ sessionId: "sess-2", toolCall: { name: "mcp_learnharness_quiz" } }, scope), false);
});

test("AcpClient replies to session/request_permission for both string and numeric JSON-RPC ids", async () => {
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const child = Object.assign(new EventEmitter(), {
		stdin,
		stdout,
		stderr,
		kill: () => true,
	}) as unknown as ChildProcessWithoutNullStreams;

	const written: string[] = [];
	stdin.on("data", (chunk: Buffer) => {
		written.push(chunk.toString("utf8"));
	});

	const client = new AcpClient(child, isLearnHarnessPermissionRequest);

	stdout.write(`${JSON.stringify({
		jsonrpc: "2.0",
		id: "1",
		method: "session/request_permission",
		params: {
			toolCall: { name: "mcp_learnharness_ask_user_question" },
			options: [{ optionId: "allow", kind: "allow_always" }],
		},
	})}\n`);

	stdout.write(`${JSON.stringify({
		jsonrpc: "2.0",
		id: 2,
		method: "session/request_permission",
		params: {
			toolCall: { name: "run_command" },
			options: [
				{ optionId: "allow", kind: "allow_once" },
				{ optionId: "deny", kind: "reject_once" },
			],
		},
	})}\n`);

	await new Promise((resolve) => setTimeout(resolve, 25));
	client.close();

	const replies = written.join("").trim().split("\n").map((line) => JSON.parse(line) as { id: string | number; result: { outcome: { outcome: string; optionId?: string } } });
	assert.equal(replies.length, 2);
	assert.strictEqual(replies[0]?.id, "1");
	assert.deepEqual(replies[0]?.result.outcome, { outcome: "selected", optionId: "allow" });
	assert.strictEqual(replies[1]?.id, 2);
	assert.deepEqual(replies[1]?.result.outcome, { outcome: "selected", optionId: "deny" });
});

test("needsSendToUser and sendToUserApplies enable send_to_user for Antigravity ACP", () => {
	const model = { provider: ANTIGRAVITY_PROVIDER, id: "gemini-4-hydrogen" };
	assert.equal(needsSendToUser(model), true);
	assert.equal(sendToUserApplies("teacher", model, false), true);
	assert.equal(sendToUserApplies("prober", model, false), true);
	assert.equal(sendToUserApplies("practice", model, false), false);
	assert.equal(sendToUserApplies("teacher", model, true), false);
});

test("buildAcpSystemPrompt enforces mcp_learnharness_send_to_user delivery and forbids text tool calls", () => {
	const prompt = buildAcpSystemPrompt("Base instructions", [
		{ name: "send_to_user" },
		{ name: "quiz" },
	]);
	assert.match(prompt, /mcp_learnharness_send_to_user/);
	assert.match(prompt, /mcp_learnharness_quiz/);
	assert.match(prompt, /NEVER mix ordinary response text with tool calls/);
	assert.match(prompt, /NEVER write `\[Tool call: \.\.\.\]`/);
});

test("toAcpPromptBlocks avoids [Tool call:] text poisoning, flattens send_to_user, and preserves custom markers via toLlmMessages", () => {
	const raw = [
		{ id: "m1", role: "user", content: "Teach me OTLP", timestamp: 1 },
		{
			id: "m2",
			role: "assistant",
			content: [
				{ type: "toolCall", id: "c1", name: "send_to_user", arguments: { message: "Here is the lesson." } },
			],
			api: "antigravity-acp",
			provider: ANTIGRAVITY_PROVIDER,
			model: "gemini-4-hydrogen",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "toolUse",
			timestamp: 2,
		},
		{
			id: "m3",
			role: "toolResult",
			toolCallId: "c1",
			toolName: "send_to_user",
			content: [{ type: "text", text: "Message received for display." }],
			isError: false,
			timestamp: 3,
		},
		{
			id: "m4",
			role: "assistant",
			content: [
				{ type: "toolCall", id: "c2", name: "quiz", arguments: { type: "check", nodeId: "otlp" } },
			],
			api: "antigravity-acp",
			provider: ANTIGRAVITY_PROVIDER,
			model: "gemini-4-hydrogen",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "toolUse",
			timestamp: 4,
		},
		{
			id: "m5",
			role: "toolResult",
			toolCallId: "c2",
			toolName: "quiz",
			content: [{ type: "text", text: '{"correct":true}' }],
			isError: false,
			timestamp: 5,
		},
		{
			id: "m6",
			role: "custom",
			customType: "plan-block",
			content: "",
			display: true,
			timestamp: 6,
		},
		{
			id: "m7",
			role: "custom",
			customType: "subagent-steer",
			content: "Research complete: use phoenix serve.",
			display: true,
			timestamp: 7,
		},
		{
			id: "m8",
			role: "assistant",
			content: [],
			api: "antigravity-acp",
			provider: ANTIGRAVITY_PROVIDER,
			model: "gemini-4-hydrogen",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "error",
			errorMessage: "Empty prompt",
			timestamp: 8,
		},
	] as never;

	const projected = toLlmMessages(raw);
	const blocks = toAcpPromptBlocks(projected);
	assert.equal(hasNonEmptyPromptBlocks(blocks), true);
	const text = blocks.map((b) => (b.type === "text" ? b.text : "")).join("");

	assert.ok(!text.includes("[Tool call:"), "must not emit [Tool call:] syntax");
	assert.ok(!text.includes("[Tool result for"), "must not emit [Tool result for] syntax");
	assert.ok(!text.includes("Message received for display."), "must skip send_to_user ack noise");
	assert.ok(text.includes("Here is the lesson."), "must preserve send_to_user prose");
	assert.ok(text.includes('<prior_tool_call tool="mcp_learnharness_quiz">'), "must tag prior tool calls cleanly");
	assert.ok(text.includes("Research complete: use phoenix serve."), "must preserve subagent-steer content");
});

test("createDirectMcpServer serializes concurrent tools/call executions in arrival order", async () => {
	const order: string[] = [];
	const server = await createDirectMcpServer([
		{
			name: "send_to_user",
			label: "send_to_user",
			description: "send prose",
			parameters: {} as never,
			execute: async () => {
				order.push("start:send_to_user");
				await new Promise((r) => setTimeout(r, 40));
				order.push("end:send_to_user");
				return { content: [{ type: "text", text: "ok" }], details: null };
			},
		},
		{
			name: "quiz",
			label: "quiz",
			description: "ask quiz",
			parameters: {} as never,
			execute: async () => {
				order.push("start:quiz");
				order.push("end:quiz");
				return { content: [{ type: "text", text: "posed" }], details: null };
			},
		},
	]);

	try {
		const callTool = (id: number, name: string) =>
			fetch(server.mcpServer.url, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: server.mcpServer.headers[0]!.value,
				},
				body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } }),
			});

		const p1 = callTool(1, "send_to_user");
		await new Promise((r) => setTimeout(r, 5));
		const p2 = callTool(2, "quiz");
		await Promise.all([p1, p2]);

		assert.deepEqual(order, ["start:send_to_user", "end:send_to_user", "start:quiz", "end:quiz"]);
	} finally {
		await server.close();
	}
});

test("resolveAntigravityBinary honors LH_ANTIGRAVITY_BIN override and fails closed if invalid", () => {
	const customPath = "/custom/agy";
	const found = resolveAntigravityBinary({
		env: { LH_ANTIGRAVITY_BIN: customPath, PATH: "/usr/local/bin" },
		platform: "linux",
		homeDir: "/home/dev",
		isExecutable: (p) => p === customPath || p === "/usr/local/bin/agy",
	});
	assert.equal(found, customPath);

	const invalid = resolveAntigravityBinary({
		env: { LH_ANTIGRAVITY_BIN: "/missing/agy", PATH: "/usr/local/bin" },
		platform: "linux",
		homeDir: "/home/dev",
		isExecutable: (p) => p === "/usr/local/bin/agy",
	});
	assert.equal(invalid, null);
});

test("AcpClient.close ends stdin first and escalates directly to SIGKILL without SIGTERM", async () => {
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const killSignals: Array<string | number | undefined> = [];
	let stdinEnded = false;
	stdin.on("finish", () => {
		stdinEnded = true;
	});
	const child = Object.assign(new EventEmitter(), {
		stdin,
		stdout,
		stderr,
		kill: (sig?: string | number) => {
			killSignals.push(sig);
			return true;
		},
	}) as unknown as ChildProcessWithoutNullStreams;

	const client = new AcpClient(child);
	client.close({ force: true });
	assert.equal(killSignals.length, 0, "must not send SIGTERM synchronously");

	await new Promise((r) => setTimeout(r, 80));
	assert.equal(stdinEnded, true);
	assert.deepEqual(killSignals, ["SIGKILL"]);
});

test("assertAntigravityMinimumVersion throws on outdated CLI and caches per binary", async () => {
	clearAntigravityVersionCache();
	let calls = 0;
	await assert.rejects(
		() => assertAntigravityMinimumVersion(
			() => "/bin/agy-old",
			async () => {
				calls++;
				return "1.4.0\n";
			},
		),
		/requires an update/,
	);
	assert.equal(calls, 1);

	// Cached failure for same binary does not re-spawn version check.
	await assert.rejects(
		() => assertAntigravityMinimumVersion(
			() => "/bin/agy-old",
			async () => {
				calls++;
				return "1.4.0\n";
			},
		),
		/requires an update/,
	);
	assert.equal(calls, 1);

	const okBinary = await assertAntigravityMinimumVersion(
		() => "/bin/agy-new",
		async () => "1.5.20\n",
	);
	assert.equal(okBinary, "/bin/agy-new");
	clearAntigravityVersionCache();
});

test("parseDiscoveredAcpModels and recordDiscoveredAcpModels dynamically extend catalog and toAcpModelId", () => {
	clearDiscoveredAntigravityModels();
	try {
		const parsed = parseDiscoveredAcpModels(
			[
				{ modelId: "gemini-5-nova-low", name: "Gemini 5 Nova (Low)" },
				{ modelId: "gemini-5-nova-medium", name: "Gemini 5 Nova (Medium)" },
				{ modelId: "gemini-5-nova-high", name: "Gemini 5 Nova (High)" },
				{ modelId: "gemini-5-nova-xhigh", name: "Gemini 5 Nova (XHigh)" },
			],
			ANTIGRAVITY_MODELS,
		);
		assert.equal(parsed.length, 1);
		assert.equal(parsed[0]?.id, "gemini-5-nova");
		assert.equal(parsed[0]?.name, "Gemini 5 Nova");

		recordDiscoveredAcpModels(
			[
				{ modelId: "gemini-5-nova-low", name: "Gemini 5 Nova (Low)" },
				{ modelId: "gemini-5-nova-high", name: "Gemini 5 Nova (High)" },
			],
			ANTIGRAVITY_MODELS,
		);
		assert.ok(getAntigravityModels().some((m) => m.id === "gemini-5-nova"));
		assert.equal(toAcpModelId("gemini-5-nova", "high"), "gemini-5-nova-high");
		assert.equal(toAcpModelId("gemini-5-nova", "xhigh"), "gemini-5-nova-high");
	} finally {
		clearDiscoveredAntigravityModels();
	}
});

test("ConcurrencySemaphore enforces FIFO limit and cleans up aborted waiters", async () => {
	const sem = new ConcurrencySemaphore(1);
	const release1 = await sem.acquire();
	assert.equal(sem.activeCount, 1);

	const ac = new AbortController();
	const abortedWaiter = sem.acquire(ac.signal);
	const order: string[] = [];
	const waiter2 = sem.acquire().then((rel) => {
		order.push("waiter2");
		return rel;
	});
	assert.equal(sem.pendingCount, 2);

	ac.abort();
	await assert.rejects(() => abortedWaiter, /aborted/);
	assert.equal(sem.pendingCount, 1);

	release1();
	const release2 = await waiter2;
	assert.deepEqual(order, ["waiter2"]);
	release2();
	assert.equal(sem.activeCount, 0);
	assert.equal(sem.pendingCount, 0);
});

test("buildAcpSystemPrompt includes lazy call_mcp_tool instructions, message field guidance, and compact parameter signatures", () => {
	const quizSchema = Type.Object({
		nodeId: Type.String(),
		type: Type.Union([Type.Literal("predict"), Type.Literal("check")]),
		options: Type.Array(Type.Object({ label: Type.String(), value: Type.Optional(Type.String()) })),
		details: Type.Optional(Type.String()),
	});
	const prompt = buildAcpSystemPrompt("Base instructions", [
		sendToUserTool,
		{ name: "quiz", parameters: quizSchema },
	]);
	assert.match(prompt, /call_mcp_tool/);
	assert.match(prompt, /ServerName: "learnharness"/);
	assert.match(prompt, /message\*: string/);
	assert.match(prompt, /NEVER `text` or `content`/);
	assert.match(prompt, /quiz` — args: `\(nodeId\*: string, type\*: "predict" \| "check", options\*: Array<\{label\*, value\?\}>, details\?: string\)`/);
});

test("createDirectMcpServer runs prepareArguments and validates schemas (rejecting malformed send_to_user)", async () => {
	const events: Array<{ kind: string; name: string; args?: unknown; isError?: boolean }> = [];
	const executedArgs: unknown[] = [];
	const healedTool = withArgumentHeal({
		name: "tagged",
		label: "tagged",
		description: "test healed tool",
		parameters: Type.Object({
			mode: Type.Union([Type.Literal("predict"), Type.Literal("check")]),
			items: Type.Array(Type.String()),
		}),
		execute: async (_id, params) => {
			executedArgs.push(params);
			return { content: [{ type: "text", text: "ok" }], details: null };
		},
	});
	const server = await createDirectMcpServer([withArgumentHeal(sendToUserTool), healedTool], {
		onToolStart: (_id, name, args) => events.push({ kind: "start", name, args }),
		onToolEnd: (_id, name, _res, isError) => events.push({ kind: "end", name, isError }),
	});

	const rpc = async (id: number, name: string, args: unknown) => {
		const res = await fetch(server.mcpServer.url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: server.mcpServer.headers[0]!.value,
			},
			body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
		});
		return res.json() as Promise<{ result: { isError: boolean; content: Array<{ type: string; text: string }> } }>;
	};

	try {
		// Wrong field name (`text` instead of `message`) must fail loudly with schema hint.
		const wrongKey = await rpc(1, "send_to_user", { text: "Hidden explanation" });
		assert.equal(wrongKey.result.isError, true);
		assert.match(wrongKey.result.content[0]!.text, /message/);
		assert.match(wrongKey.result.content[0]!.text, /Expected inputSchema/);

		// Whitespace-only `message` must also fail validation.
		const blank = await rpc(2, "send_to_user", { message: "   \n\t  " });
		assert.equal(blank.result.isError, true);

		// Valid `send_to_user` passes through normally.
		const valid = await rpc(3, "send_to_user", { message: "Visible explanation" });
		assert.equal(valid.result.isError, false);
		assert.equal(valid.result.content[0]!.text, "Message received for display.");

		// JSON-encoded arguments are healed via prepareArguments prior to validation and execution.
		const healed = await rpc(4, "tagged", { mode: '"check"', items: '["a","b"]' });
		assert.equal(healed.result.isError, false);
		assert.deepEqual(executedArgs, [{ mode: "check", items: ["a", "b"] }]);
		assert.deepEqual(
			events.map((e) => `${e.kind}:${e.name}${e.isError !== undefined ? `:${e.isError}` : ""}`),
			[
				"start:send_to_user",
				"end:send_to_user:true",
				"start:send_to_user",
				"end:send_to_user:true",
				"start:send_to_user",
				"end:send_to_user:false",
				"start:tagged",
				"end:tagged:false",
			],
		);
		assert.deepEqual(events[6]?.args, { mode: "check", items: ["a", "b"] });
	} finally {
		await server.close();
	}
});

test("createAcpFrontendAgent blocks a question tool after a failed send_to_user until prose is delivered", async () => {
	let quizExecutions = 0;
	let cancelled = false;
	const quizTool = {
		name: "quiz",
		label: "quiz",
		description: "pose quiz",
		parameters: Type.Object({ question: Type.String() }),
		execute: async () => {
			quizExecutions++;
			return { content: [{ type: "text" as const, text: "Question posed" }], details: null };
		},
	};
	const callOutcomes: Array<{ step: string; isError: boolean; text: string }> = [];

	const fakeRunAcp = () => {
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		const child = Object.assign(new EventEmitter(), {
			stdin,
			stdout,
			stderr,
			kill: () => true,
		}) as unknown as ChildProcessWithoutNullStreams;

		let mcpUrl = "";
		let mcpAuth = "";
		let buf = "";

		const callMcp = async (id: number, name: string, args: unknown) => {
			const res = await fetch(mcpUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: mcpAuth },
				body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
			});
			const json = await res.json() as { result: { isError: boolean; content: Array<{ text: string }> } };
			return { isError: json.result.isError, text: json.result.content[0]?.text ?? "" };
		};

		stdin.on("data", (chunk: Buffer) => {
			buf += chunk.toString("utf8");
			const lines = buf.split("\n");
			buf = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.trim()) continue;
				const msg = JSON.parse(line) as { id?: number; method: string; params?: Record<string, any> };
				if (msg.method === "initialize") {
					stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } })}\n`);
				} else if (msg.method === "session/new") {
					const srv = msg.params?.mcpServers?.[0];
					mcpUrl = srv.url;
					mcpAuth = srv.headers[0].value;
					stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1", models: { currentModelId: "gemini-4-hydrogen-medium" } } })}\n`);
				} else if (msg.method === "session/cancel") {
					cancelled = true;
				} else if (msg.method === "session/prompt") {
					void (async () => {
						const r1 = await callMcp(1, "send_to_user", { text: "Wrong key prose" });
						callOutcomes.push({ step: "bad_send", ...r1 });
						const r2 = await callMcp(2, "quiz", { question: "Q1?" });
						callOutcomes.push({ step: "blocked_quiz", ...r2 });
						const r3 = await callMcp(3, "send_to_user", { message: "Right key prose" });
						callOutcomes.push({ step: "good_send", ...r3 });
						const r4 = await callMcp(4, "quiz", { question: "Q1?" });
						callOutcomes.push({ step: "allowed_quiz", ...r4 });
						await new Promise((r) => setImmediate(r));
						stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })}\n`);
					})();
				}
			}
		});
		return child;
	};

	const baseAgent = {
		state: {
			systemPrompt: "Teach clearly.",
			model: { id: "gemini-4-hydrogen", provider: ANTIGRAVITY_PROVIDER, api: "antigravity-acp" },
			thinkingLevel: "medium",
			tools: [withArgumentHeal(sendToUserTool), quizTool],
			messages: [{ id: "u1", role: "user", content: "Explain AsyncSession", timestamp: 1 }],
		},
	} as never;

	const agent = createAcpFrontendAgent(baseAgent, { runAcp: fakeRunAcp });
	await agent.continue();

	assert.equal(callOutcomes[0]?.isError, true);
	assert.equal(callOutcomes[1]?.isError, true);
	assert.match(callOutcomes[1]!.text, /send_to_user/);
	assert.equal(callOutcomes[2]?.isError, false);
	assert.equal(callOutcomes[3]?.isError, false);
	assert.equal(quizExecutions, 1);
	assert.equal(cancelled, true);
});
