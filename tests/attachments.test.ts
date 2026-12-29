import test from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, StandardFonts, PDFName, PDFString } from "pdf-lib";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { RequestContext } from "@mastra/core/request-context";
import {
  attachmentBytes,
  attachmentType,
  normalizeImage,
  pdfPages,
} from "../src/attachment-files.js";
import { localAttachments, publicAttachment } from "../src/attachment-store.js";
import {
  handleAttachment,
  documentTools,
  ownedAttachment,
} from "../src/attachments.js";
import { d1Attachments } from "../src/attachment-store.js";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { readFile } from "node:fs/promises";

const pixels = Buffer.from([
  255, 255, 255, 255, 255, 0, 0, 255, 0, 0, 0, 255, 0, 255, 0, 255,
]);
const image = jpeg.encode({ data: pixels, width: 2, height: 2 }, 80).data;
async function pdf(
  text = "Makan malam Rp45.000 tanggal 2026-11-26",
  pages = 1,
) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) {
    const page = doc.addPage([300, 300]);
    if (text) page.drawText(text, { x: 10, y: 250, font, size: 10 });
  }
  return Buffer.from(await doc.save());
}
function upload(name: string, type: string, bytes: Uint8Array) {
  return new Request("https://app.invalid/upload", {
    method: "POST",
    headers: { "x-file-name": encodeURIComponent(name), "Content-Type": type },
    body: bytes as BodyInit,
  });
}

test("attachments require matching names, MIME, bounded bytes and verified binary content", async () => {
  for (const name of [
    "photo.exe.jpg",
    "photo.jpg.exe",
    "../photo.jpg",
    "photo.jpg:exe",
    "photo%00.jpg",
    ".jpg",
    "photo\u202Egpj.jpg",
  ])
    assert.throws(() => attachmentType(name, "image/jpeg"));
  assert.throws(() => attachmentType("struk.jpg", "image/png"));
  assert.equal(
    attachmentType("Rekening November.PDF", "application/pdf"),
    "application/pdf",
  );
  for (const bytes of [
    Buffer.from("MZ executable"),
    Buffer.from("<svg onload='alert(1)'/>"),
    image.subarray(0, -2),
    Buffer.concat([image, Buffer.from("payload")]),
  ])
    assert.throws(() => normalizeImage(bytes, "image/jpeg"));
  await assert.rejects(
    attachmentBytes(
      upload("a.jpg", "image/jpeg", new Uint8Array(5 * 1024 * 1024 + 1)),
    ),
    /maksimal 5 MB/,
  );
  await assert.rejects(
    attachmentBytes(
      upload(
        "a.jpg",
        "image/jpeg",
        Buffer.from("EICAR-STANDARD-ANTIVIRUS-TEST-FILE"),
      ),
    ),
    /berbahaya/,
  );
});

test("images are decoded and re-encoded without metadata and PNG resource bombs are rejected", () => {
  const withComment = jpeg.encode(
    {
      data: pixels,
      width: 2,
      height: 2,
      comments: ["<?php malicious metadata ?>"],
    },
    80,
  ).data;
  const result = normalizeImage(withComment, "image/jpeg");
  assert(!result.includes(Buffer.from("malicious metadata")));
  assert.equal(jpeg.decode(result).width, 2);
  const png = PNG.sync.write({ width: 2, height: 2, data: pixels } as PNG);
  assert.equal(jpeg.decode(normalizeImage(png, "image/png")).height, 2);
  const bomb = Buffer.from(png);
  bomb.writeUInt32BE(1_000_000, 16);
  assert.throws(() => normalizeImage(bomb, "image/png"), /megapiksel/);
  assert.throws(() =>
    normalizeImage(Buffer.concat([png, Buffer.from("payload")]), "image/png"),
  );
});

test("a normal resized camera photo fits decoder limits and transparent PNGs use a readable white background", () => {
  const photo = jpeg.encode(
    { data: Buffer.alloc(1600 * 1125 * 4, 255), width: 1600, height: 1125 },
    85,
  ).data;
  assert.equal(jpeg.decode(normalizeImage(photo, "image/jpeg")).width, 1600);
  const transparent = PNG.sync.write({
    width: 2,
    height: 2,
    data: Buffer.alloc(16),
  } as PNG);
  const decoded = jpeg.decode(normalizeImage(transparent, "image/png"));
  assert(decoded.data[0] > 240);
});

test("PDF text is extracted, scans request OCR, and active or over-limit documents are refused", async () => {
  const pages = await pdfPages(await pdf());
  assert.match(pages[0].text, /Rp45\.000/);
  assert.equal(pages[0].state, "ready");
  assert.equal((await pdfPages(await pdf("")))[0].state, "pending");
  await assert.rejects(pdfPages(await pdf("page", 11)), /10 halaman/);
  const active = await PDFDocument.load(await pdf());
  active.addJavaScript("bad", "globalThis.pdfExecuted = true;");
  await assert.rejects(pdfPages(Buffer.from(await active.save())), /skrip/);
  const launch = await PDFDocument.load(await pdf());
  launch.catalog.set(
    PDFName.of("OpenAction"),
    launch.context.obj({
      S: PDFName.of("Launch"),
      F: PDFString.of("virus.exe"),
    }),
  );
  await assert.rejects(pdfPages(Buffer.from(await launch.save())), /skrip/);
  assert.equal((globalThis as any).pdfExecuted, undefined);
  await assert.rejects(
    pdfPages(Buffer.concat([await pdf(), Buffer.from("MZ payload")])),
    /data tambahan/,
  );
});

test("owned documents retain text for later questions, isolate users and threads, and OCR claims a page once", async () => {
  const store = localAttachments();
  const scope = { store, resource: "owner", threadId: crypto.randomUUID() };
  let ocrCalls = 0;
  const settings = {
    ...scope,
    env: {},
    token: "bearer-private-token",
    signal: new AbortController().signal,
    readImage: async () => {
      ocrCalls++;
      return "Gaji Rp1.000.000";
    },
  };
  const uploaded = await handleAttachment({
    ...settings,
    request: upload("scan.pdf", "application/pdf", await pdf("")),
  });
  const document = (await uploaded.json()) as {
    id: string;
    ready: boolean;
    ocrPages: number[];
  };
  assert.equal(document.ready, false);
  await assert.rejects(ownedAttachment(scope, document.id));
  const page = await handleAttachment({
    ...settings,
    id: document.id,
    pageNumber: 1,
    request: upload("page.jpg", "image/jpeg", image),
  });
  assert.equal(((await page.json()) as { ready: boolean }).ready, true);
  await assert.rejects(
    handleAttachment({
      ...settings,
      id: document.id,
      pageNumber: 1,
      request: upload("page.jpg", "image/jpeg", image),
    }),
    /sudah atau sedang/,
  );
  assert.equal(ocrCalls, 1);
  await assert.rejects(
    ownedAttachment({ ...scope, resource: "other" }, document.id),
  );
  await assert.rejects(
    ownedAttachment({ ...scope, threadId: crypto.randomUUID() }, document.id),
  );
  const context = new RequestContext();
  context.set("documents", scope);
  const tools = documentTools();
  await assert.rejects(
    tools.read_uploaded_document.execute!(
      { id: document.id, page: 1, offset: 0 },
      { requestContext: context } as any,
    ),
  );
  await store.link({
    id: document.id,
    resource: scope.resource,
    threadId: scope.threadId,
  });
  const read = await tools.read_uploaded_document.execute!(
    { id: document.id, page: 1, offset: 0 },
    { requestContext: context } as any,
  );
  assert.match(JSON.stringify(read), /Gaji Rp1\.000\.000/);
  const saved = await ownedAttachment(scope, document.id);
  await store.discard(saved);
  assert(
    await store.get(saved),
    "linked documents remain available to their conversation",
  );
  assert.equal(publicAttachment(saved).name, "scan.pdf");
  await store.put({ ...saved, expiresAt: Date.now() - 1 });
  await assert.rejects(ownedAttachment(scope, document.id));
});

test("a configured antivirus scanner must explicitly return clean and fails closed on outages", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const store = localAttachments();
  const scope = {
    store,
    resource: "owner",
    threadId: crypto.randomUUID(),
    env: { AGENT_ATTACHMENT_SCAN_URL: "https://scanner.invalid" },
    token: "private-token",
    signal: new AbortController().signal,
    readImage: async () => "Receipt",
  };
  for (const verdict of [{ clean: false }, { status: "clean" }]) {
    globalThis.fetch = async () => Response.json(verdict);
    await assert.rejects(
      handleAttachment({
        ...scope,
        request: upload("photo.jpg", "image/jpeg", image),
      }),
      /ditolak/,
    );
  }
  globalThis.fetch = async () => {
    throw new Error("offline");
  };
  await assert.rejects(
    handleAttachment({
      ...scope,
      request: upload("photo.jpg", "image/jpeg", image),
    }),
    /belum tersedia/,
  );
  globalThis.fetch = async () => Response.json({ clean: true });
  assert.equal(
    (
      await handleAttachment({
        ...scope,
        request: upload("photo.jpg", "image/jpeg", image),
      })
    ).status,
    201,
  );
});

test("D1 persists scoped documents, claims OCR atomically and deletes only drafts", async (t) => {
  const local = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default {fetch(){return new Response('OK')}}",
      d1Databases: { DB: "documents" },
    }),
  );
  t.after(() => local.dispose());
  const db = await local.getD1Database("DB");
  const migration = await readFile(
    new URL("../migrations/0004_attachments.sql", import.meta.url),
    "utf8",
  );
  for (const statement of migration.split(";").filter((value) => value.trim()))
    await db.prepare(statement).run();
  const first = d1Attachments(db);
  const second = d1Attachments(db);
  const doc = {
    id: crypto.randomUUID(),
    resource: "owner",
    threadId: "thread-a",
    name: "scan.pdf",
    mediaType: "application/pdf",
    pages: [{ text: "", state: "pending" as const }],
    createdAt: Date.now(),
    expiresAt: Date.now() + 60000,
  };
  await first.put(doc);
  const claims = await Promise.all([
    first.page(doc, 0, "pending", { text: "", state: "processing" }),
    second.page(doc, 0, "pending", { text: "", state: "processing" }),
  ]);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(await second.get({ ...doc, resource: "other" }), null);
  await second.page(doc, 0, "processing", {
    text: "Gaji 1000000",
    state: "ready",
  });
  assert.equal((await first.get(doc))?.pages[0].text, "Gaji 1000000");
  assert(await first.link(doc));
  await second.discard(doc);
  assert(await first.get(doc));
  const draft = { ...doc, id: crypto.randomUUID() };
  await first.put(draft);
  await second.discard(draft);
  assert.equal(await first.get(draft), null);
});

test("document tools paginate complete text and do not expose unsubmitted drafts", async () => {
  const store = localAttachments();
  const context = new RequestContext();
  const scope = { store, resource: "owner", threadId: "pagination" };
  context.set("documents", scope);
  const doc = {
    id: crypto.randomUUID(),
    resource: scope.resource,
    threadId: scope.threadId,
    name: "pages.pdf",
    mediaType: "application/pdf",
    pages: [
      { text: "A".repeat(12000), state: "ready" as const },
      { text: "B".repeat(8000), state: "ready" as const },
    ],
    createdAt: Date.now(),
    expiresAt: Date.now() + 60000,
  };
  await store.put(doc);
  const tools = documentTools();
  assert.deepEqual(
    await tools.list_uploaded_documents.execute!({}, {
      requestContext: context,
    } as any),
    [],
  );
  await store.link(doc);
  const first = (await tools.read_uploaded_document.execute!(
    { id: doc.id, page: 1, offset: 0 },
    { requestContext: context } as any,
  )) as { next: { page: number; offset: number }; pages: { text: string }[] };
  assert.equal(first.pages[0].text.length, 12000);
  assert.deepEqual(first.next, { page: 2, offset: 0 });
  const second = (await tools.read_uploaded_document.execute!(
    { id: doc.id, ...first.next },
    { requestContext: context } as any,
  )) as { next: unknown; pages: { text: string }[] };
  assert.equal(second.pages[0].text.length, 8000);
  assert.equal(second.next, null);
});
