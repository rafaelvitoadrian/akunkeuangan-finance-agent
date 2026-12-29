import type { DocumentPage } from "./attachment-files.js";

export type AttachmentKey = { id: string; resource: string; threadId: string };
export type Attachment = AttachmentKey & {
  name: string;
  mediaType: string;
  pages: DocumentPage[];
  expiresAt: number;
  createdAt: number;
  linked?: boolean;
};
export interface AttachmentStore {
  put(document: Attachment): Promise<void>;
  get(key: AttachmentKey): Promise<Attachment | null>;
  list(resource: string, threadId: string): Promise<Attachment[]>;
  page(
    key: AttachmentKey,
    index: number,
    from: DocumentPage["state"],
    value: DocumentPage,
  ): Promise<boolean>;
  link(key: AttachmentKey): Promise<boolean>;
  discard(key: AttachmentKey): Promise<void>;
  deleteThread(resource: string, threadId: string): Promise<void>;
}
export const publicAttachment = (doc: Attachment) => ({
  id: doc.id,
  name: doc.name,
  mediaType: doc.mediaType,
  pages: doc.pages.length,
  ready: doc.pages.every((page) => page.state === "ready"),
  ocrPages: doc.pages.flatMap((page, index) =>
    page.state === "pending" ? [index + 1] : [],
  ),
});
export function localAttachments(): AttachmentStore {
  const records = new Map<string, Attachment>();
  const get = (key: AttachmentKey) => {
    const doc = records.get(key.id);
    return doc?.resource === key.resource &&
      doc.threadId === key.threadId &&
      doc.expiresAt > Date.now()
      ? structuredClone(doc)
      : null;
  };
  return {
    async deleteThread(resource, threadId) {
      for (const [id, doc] of records)
        if (doc.resource === resource && doc.threadId === threadId)
          records.delete(id);
    },
    async put(doc) {
      for (const [id, item] of records)
        if (item.expiresAt <= Date.now()) records.delete(id);
      records.set(doc.id, structuredClone(doc));
    },
    async get(key) {
      return get(key);
    },
    async list(resource, threadId) {
      return [...records.values()]
        .filter((doc) => get({ id: doc.id, resource, threadId }))
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 10)
        .map((doc) => structuredClone(doc));
    },
    async page(key, index, from, value) {
      const doc = get(key);
      if (!doc || doc.pages[index]?.state !== from) return false;
      doc.pages[index] = value;
      records.set(doc.id, doc);
      return true;
    },
    async link(key) {
      const doc = get(key);
      if (!doc) return false;
      records.set(doc.id, { ...doc, linked: true });
      return true;
    },
    async discard(key) {
      const doc = get(key);
      if (doc && !doc.linked) records.delete(doc.id);
    },
  };
}
export function d1Attachments(db: D1Database): AttachmentStore {
  type Row = {
    id: string;
    resource: string;
    thread_id: string;
    name: string;
    media_type: string;
    pages: string;
    linked: number;
    expires_at: number;
    created_at: number;
  };
  const fromRow = (row: Row): Attachment => ({
    id: row.id,
    resource: row.resource,
    threadId: row.thread_id,
    name: row.name,
    mediaType: row.media_type,
    pages: JSON.parse(row.pages),
    linked: row.linked === 1,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  });
  return {
    async deleteThread(resource, threadId) {
      await db
        .prepare(
          "DELETE FROM agent_attachments WHERE resource = ? AND thread_id = ?",
        )
        .bind(resource, threadId)
        .run();
    },
    async put(doc) {
      await db
        .prepare("DELETE FROM agent_attachments WHERE expires_at <= ?")
        .bind(Date.now())
        .run();
      await db
        .prepare(
          "INSERT INTO agent_attachments (id, resource, thread_id, name, media_type, pages, linked, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(
          doc.id,
          doc.resource,
          doc.threadId,
          doc.name,
          doc.mediaType,
          JSON.stringify(doc.pages),
          Number(Boolean(doc.linked)),
          doc.expiresAt,
          doc.createdAt,
        )
        .run();
    },
    async get(key) {
      const row = await db
        .prepare(
          "SELECT * FROM agent_attachments WHERE id = ? AND resource = ? AND thread_id = ? AND expires_at > ?",
        )
        .bind(key.id, key.resource, key.threadId, Date.now())
        .first<Row>();
      return row ? fromRow(row) : null;
    },
    async list(resource, threadId) {
      const rows = await db
        .prepare(
          "SELECT * FROM agent_attachments WHERE resource = ? AND thread_id = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 10",
        )
        .bind(resource, threadId, Date.now())
        .all<Row>();
      return rows.results.map(fromRow);
    },
    async page(key, index, from, value) {
      if (!Number.isInteger(index) || index < 0 || index > 9) return false;
      const result = await db
        .prepare(
          "UPDATE agent_attachments SET pages = json_set(pages, ?, json(?)) WHERE id = ? AND resource = ? AND thread_id = ? AND expires_at > ? AND json_extract(pages, ?) = ?",
        )
        .bind(
          `$[${index}]`,
          JSON.stringify(value),
          key.id,
          key.resource,
          key.threadId,
          Date.now(),
          `$[${index}].state`,
          from,
        )
        .run();
      return result.meta.changes === 1;
    },
    async link(key) {
      const result = await db
        .prepare(
          "UPDATE agent_attachments SET linked = 1 WHERE id = ? AND resource = ? AND thread_id = ? AND expires_at > ?",
        )
        .bind(key.id, key.resource, key.threadId, Date.now())
        .run();
      return result.meta.changes === 1;
    },
    async discard(key) {
      await db
        .prepare(
          "DELETE FROM agent_attachments WHERE id = ? AND resource = ? AND thread_id = ? AND linked = 0",
        )
        .bind(key.id, key.resource, key.threadId)
        .run();
    },
  };
}
