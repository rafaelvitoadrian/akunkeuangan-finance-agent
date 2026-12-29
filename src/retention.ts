import type { Memory } from "@mastra/memory";
import type { AttachmentStore } from "./attachment-store.js";
import type { FinanceActionStore } from "./finance-actions.js";
import type { AgentEnv } from "./security.js";
import { positiveSetting } from "./config.js";

const DAY_MS = 86_400_000;
const PAGE = 50;

/** Deletes conversations without activity for AGENT_RETENTION_DAYS (0 keeps
 * everything), together with their proposals and documents. */
export async function deleteOldConversations(
  env: AgentEnv,
  memory: Memory,
  actions: FinanceActionStore,
  attachments: AttachmentStore,
  now = Date.now(),
  maxThreads = 200,
) {
  const days = positiveSetting(env.AGENT_RETENTION_DAYS, 365);
  if (!days) return 0;
  const before = now - days * DAY_MS;
  let deleted = 0;
  while (deleted < maxThreads) {
    const { threads } = await memory.listThreads({
      page: 0,
      perPage: PAGE,
      orderBy: { field: "updatedAt", direction: "ASC" },
    });
    const old = threads.filter(
      ({ updatedAt }) => new Date(updatedAt).getTime() < before,
    );
    for (const { id, resourceId } of old) {
      await actions.deleteThread(resourceId, id);
      await attachments.deleteThread(resourceId, id);
      await memory.deleteThread(id);
      deleted++;
    }
    if (old.length < PAGE) break;
  }
  await actions.prune(before);
  return deleted;
}
