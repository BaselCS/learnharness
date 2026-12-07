import type { AssistantMessage, ImageContent, Message, TextContent, ToolCall, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { SEND_TO_USER_TOOL, sendToUserText } from "../../core/native-messages.ts";
import type { AcpContentBlock } from "./acp-client.ts";
import { ACP_MCP_SERVER_NAME } from "./mcp-server.ts";

function pushText(blocks: AcpContentBlock[], text: string): void {
	if (!text) return;
	const last = blocks[blocks.length - 1];
	if (last?.type === "text") {
		last.text += text;
	} else {
		blocks.push({ type: "text", text });
	}
}

function qualifiedToolName(name: string): string {
	const prefix = `mcp_${ACP_MCP_SERVER_NAME}_`;
	return name.startsWith(prefix) ? name : `${prefix}${name}`;
}

function appendUserContent(blocks: AcpContentBlock[], content: UserMessage["content"]): void {
	if (typeof content === "string") {
		pushText(blocks, content);
		return;
	}
	for (const part of content) {
		if (part.type === "text") {
			pushText(blocks, part.text);
		} else if (part.type === "image") {
			blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
		}
	}
}

function formatAssistantMessage(message: AssistantMessage): { text: string; hadNonOutputToolCall: boolean } {
	const parts: string[] = [];
	let hadNonOutputToolCall = false;
	for (const block of message.content) {
		if (block.type === "text" && block.text.trim()) {
			parts.push(block.text);
		} else if (block.type === "toolCall") {
			const call = block as ToolCall;
			if (call.name === SEND_TO_USER_TOOL) {
				const delivered = sendToUserText(call);
				if (delivered) parts.push(delivered);
				continue;
			}
			hadNonOutputToolCall = true;
			parts.push(`<prior_tool_call tool="${qualifiedToolName(call.name)}">${JSON.stringify(call.arguments)}</prior_tool_call>`);
		}
	}
	return { text: parts.join("\n"), hadNonOutputToolCall };
}

function appendToolResult(blocks: AcpContentBlock[], message: ToolResultMessage, tagName: string): void {
	const errAttr = message.isError ? ' error="true"' : "";
	pushText(blocks, `<${tagName} tool="${qualifiedToolName(message.toolName)}"${errAttr}>\n`);
	for (const part of message.content as Array<TextContent | ImageContent>) {
		if (part.type === "text") {
			pushText(blocks, part.text + "\n");
		} else if (part.type === "image") {
			blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
		}
	}
	pushText(blocks, `</${tagName}>`);
}

function isSkippableMessage(message: Message): boolean {
	if (message.role === "system") return true;
	if (message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")) return true;
	if (message.role === "toolResult" && message.toolName === SEND_TO_USER_TOOL && !message.isError) return true;
	return false;
}

/**
 * Convert a LearnHarness transcript (already projected via `toLlmMessages`) into
 * ACP prompt ContentBlocks.
 *
 * - Single user turn passes through cleanly.
 * - Single toolResult (warm session after learner answers a question) uses an
 *   explicit XML wrapper rather than `[Tool result for ...]:` prose.
 * - Multi-turn replays wrap prior turns in `<conversation_history>` and render
 *   `send_to_user` calls as normal assistant prose, avoiding `[Tool call: ...]`
 *   text patterns that cause Gemini models to emit literal tool-call text
 *   instead of invoking real MCP tools.
 */
export function toAcpPromptBlocks(messages: readonly Message[]): AcpContentBlock[] {
	const relevant = messages.filter((m) => !isSkippableMessage(m));
	if (relevant.length === 0) return [];

	if (relevant.length === 1 && relevant[0]?.role === "user") {
		const blocks: AcpContentBlock[] = [];
		appendUserContent(blocks, relevant[0].content);
		return blocks;
	}

	if (relevant.length === 1 && relevant[0]?.role === "toolResult") {
		const blocks: AcpContentBlock[] = [];
		appendToolResult(blocks, relevant[0], "tool_result");
		return blocks;
	}

	const last = relevant[relevant.length - 1]!;
	const splitLast = last.role === "user" || last.role === "toolResult";
	const history = splitLast ? relevant.slice(0, -1) : relevant;

	const blocks: AcpContentBlock[] = [];
	let hadPriorToolCalls = false;

	if (history.length > 0) {
		pushText(blocks, "<conversation_history>\n");
		for (const message of history) {
			if (message.role === "user") {
				pushText(blocks, '<turn role="user">\n');
				appendUserContent(blocks, message.content);
				pushText(blocks, "\n</turn>\n\n");
			} else if (message.role === "assistant") {
				const { text, hadNonOutputToolCall } = formatAssistantMessage(message);
				if (hadNonOutputToolCall) hadPriorToolCalls = true;
				if (text) {
					pushText(blocks, '<turn role="assistant">\n' + text + "\n</turn>\n\n");
				}
			} else if (message.role === "toolResult") {
				hadPriorToolCalls = true;
				appendToolResult(blocks, message, "prior_tool_result");
				pushText(blocks, "\n\n");
			}
		}
		pushText(blocks, "</conversation_history>");
	}

	if (splitLast) {
		if (blocks.length > 0) pushText(blocks, "\n\n");
		if (last.role === "user") {
			appendUserContent(blocks, last.content);
		} else if (last.role === "toolResult") {
			appendToolResult(blocks, last, "latest_tool_result");
		}
	}

	if (hadPriorToolCalls) {
		pushText(
			blocks,
			"\n\nRespond to the latest turn now. Invoke tools only via native tool calls — never write tool calls, XML tags, or JSON tool arguments as plain text.",
		);
	}

	return blocks;
}

export function hasNonEmptyPromptBlocks(blocks: readonly AcpContentBlock[]): boolean {
	return blocks.some((b) => b.type === "image" || (b.type === "text" && b.text.trim().length > 0));
}
