import { MessageList } from "@mastra/core/agent/message-list";
import type { MastraDBMessage } from "@mastra/core/memory";
import type { Memory } from "@mastra/memory";
import type { UIMessage } from "ai";

const maxMarkdownLength = 5_000;
export const memoryMessageLimit = 16;

export function redactSessionText(text: string, token?: string): string {
  const redacted = text.replace(
    /\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi,
    "[token disembunyikan]",
  );
  return token && token.length >= 8
    ? redacted.replaceAll(token, "[token disembunyikan]")
    : redacted;
}

export function messageText(message: MastraDBMessage): string {
  return message.content.parts
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
    .trim();
}

export function conversationMarkdown(
  messages: MastraDBMessage[],
  token?: string,
): string {
  const sections: string[] = [];
  let remaining = maxMarkdownLength;
  for (const message of messages.slice(-memoryMessageLimit).reverse()) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const attachment = message.content.metadata?.attachment as
      { name?: string; pages?: number } | undefined;
    const text = redactSessionText(
      messageText(message) +
        (attachment?.name
          ? `\nLampiran: ${attachment.name} (${attachment.pages} halaman).`
          : ""),
      token,
    );
    if (!text) continue;
    const clipped = text.length > 800 ? `${text.slice(0, 800)}…` : text;
    const quoted = clipped
      .split(/\r\n|\n|\r/)
      .map((line) => `> ${line}`)
      .join("\n");
    const section = `### ${message.role === "user" ? "Pengguna" : "Asisten"}\n${quoted}`;
    if (section.length + 2 > remaining) break;
    sections.unshift(section);
    remaining -= section.length + 2;
  }
  return sections.join("\n\n");
}

export async function loadOwnedConversation(
  memory: Memory,
  threadId: string,
  resourceId: string,
  perPage: number,
) {
  const { messages } = await memory.recall({
    threadId,
    resourceId,
    page: 0,
    perPage,
    orderBy: { field: "createdAt", direction: "DESC" },
  });
  return [...messages].sort(
    (a, b) =>
      new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime() ||
      Number(a.role !== "user") - Number(b.role !== "user"),
  );
}

export async function saveConversationMessage(
  memory: Memory,
  threadId: string,
  resourceId: string,
  message: UIMessage,
) {
  const messages = new MessageList({ threadId, resourceId })
    .add(message, message.role === "user" ? "input" : "response")
    .get.all.db();
  await memory.saveMessages({ messages });
}

export async function scopedMessageId(
  threadId: string,
  clientId: unknown,
): Promise<string> {
  if (typeof clientId !== "string" || !clientId || clientId.length > 200)
    return crypto.randomUUID();
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([threadId, clientId])),
  );
  return `user-${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
