import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";

import { buildAcpSystemPrompt, isLearnHarnessPermissionRequest } from "../src/agent/antigravity/acp-agent.ts";
import { AcpClient } from "../src/agent/antigravity/acp-client.ts";
import { resolveAntigravityBinary } from "../src/agent/antigravity/binary.ts";
import { inspectAntigravityInstallation } from "../src/agent/antigravity/installation.ts";
import { createDirectMcpServer } from "../src/agent/antigravity/mcp-server.ts";
import { ANTIGRAVITY_MODELS, toAcpModelId } from "../src/agent/antigravity/provider.ts";
import { hasNonEmptyPromptBlocks, toAcpPromptBlocks } from "../src/agent/antigravity/transcript.ts";
import { needsSendToUser, sendToUserApplies } from "../src/agent/tools/send-to-user.ts";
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

test("isLearnHarnessPermissionRequest approves only mcp_learnharness_* tools", () => {
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { name: "mcp_learnharness_ask_user_question" } }), true);
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { title: "Run mcp_learnharness_probe" } }), true);
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { name: "ls" } }), false);
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { name: "run_command", title: "Run shell" } }), false);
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
