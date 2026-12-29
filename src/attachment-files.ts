import { Buffer } from "node:buffer";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import {
  PDFDocument,
  PDFDict,
  PDFName,
  PDFArray,
  PDFStream,
  PDFNumber,
} from "pdf-lib";
import { getDocumentProxy } from "unpdf";
import { AgentError } from "./errors.js";

export const attachmentLimits = {
  bytes: 5 * 1024 * 1024,
  pages: 10,
  pixels: 2_000_000,
  pageText: 12_000,
};
export type DocumentPage = {
  text: string;
  state: "ready" | "pending" | "processing";
};
function reject(message: string, status = 422): never {
  throw new AgentError(status, "ATTACHMENT_INVALID", message);
}

export function attachmentType(name: string, mediaType: string) {
  if (
    name !== name.trim() ||
    name.length > 120 ||
    !/^[\p{L}\p{N}_()\[\] .-]+$/u.test(name) ||
    name.startsWith(".") ||
    /\.(exe|com|cmd|bat|js|mjs|vbs|ps1|sh|php\d?|phtml|html?|svg|jar|scr|msi|zip|rar|7z)\./i.test(
      name,
    )
  )
    reject(
      "Nama file tidak valid. Gunakan nama sederhana dengan ekstensi PDF, JPG, JPEG, atau PNG.",
    );
  const extension = name.split(".").at(-1)?.toLowerCase();
  const expected = (
    {
      pdf: "application/pdf",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      png: "image/png",
    } as Record<string, string>
  )[extension || ""];
  if (!expected || mediaType.toLowerCase() !== expected)
    reject(
      "Ekstensi dan jenis file harus cocok: PDF, JPG/JPEG, atau PNG.",
      415,
    );
  return expected;
}

export async function attachmentBytes(request: Request) {
  const length = Number(request.headers.get("content-length"));
  if (length > attachmentLimits.bytes)
    reject("Ukuran file maksimal 5 MB.", 413);
  const reader = request.body?.getReader();
  if (!reader) reject("File kosong.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > attachmentLimits.bytes) {
        await reader.cancel();
        reject("Ukuran file maksimal 5 MB.", 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (!size) reject("File kosong.");
  const data = Buffer.concat(chunks);
  if (data.includes(Buffer.from("EICAR-STANDARD-ANTIVIRUS-TEST-FILE")))
    reject("File ditolak karena memuat pola berbahaya.");
  return data;
}

function dimensions(width: number, height: number) {
  if (
    !width ||
    !height ||
    width > 4096 ||
    height > 4096 ||
    width * height > attachmentLimits.pixels
  )
    reject(
      "Resolusi foto maksimal 2 megapiksel. Kecilkan foto lalu unggah kembali.",
    );
}

export function normalizeImage(data: Buffer, mediaType: string) {
  try {
    let image: { width: number; height: number; data: Uint8Array };
    if (mediaType === "image/png") {
      if (
        !data
          .subarray(0, 8)
          .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
        data.length < 45
      )
        reject("Isi file bukan PNG yang valid.");
      if (
        data.readUInt32BE(8) !== 13 ||
        data.toString("ascii", 12, 16) !== "IHDR"
      )
        reject("Header PNG tidak valid.");
      dimensions(data.readUInt32BE(16), data.readUInt32BE(20));
      if (data[28] !== 0)
        reject(
          "PNG interlaced tidak didukung. Ekspor ulang sebagai PNG biasa atau JPG.",
        );
      // Bound the PNG framing before inflating; reject animation and data after IEND.
      let position = 8;
      let ended = false;
      while (position + 12 <= data.length) {
        const length = data.readUInt32BE(position);
        const type = data.toString("ascii", position + 4, position + 8);
        if (type === "IHDR" && position !== 8)
          reject("PNG memiliki header ganda.");
        if (
          length > data.length - position - 12 ||
          ["acTL", "fcTL", "fdAT"].includes(type)
        )
          reject("Struktur PNG tidak didukung.");
        position += 12 + length;
        if (type === "IEND") {
          ended = length === 0 && position === data.length;
          break;
        }
      }
      if (!ended) reject("PNG rusak atau memiliki data tambahan.");
      image = PNG.sync.read(data, { checkCRC: true, skipRescale: false });
      for (let index = 0; index < image.data.length; index += 4) {
        const alpha = image.data[index + 3] / 255;
        for (let channel = 0; channel < 3; channel++)
          image.data[index + channel] = Math.round(
            255 - (255 - image.data[index + channel]) * alpha,
          );
        image.data[index + 3] = 255;
      }
    } else {
      if (
        mediaType !== "image/jpeg" ||
        data[0] !== 255 ||
        data[1] !== 216 ||
        data[data.length - 2] !== 255 ||
        data[data.length - 1] !== 217
      )
        reject("Isi file bukan JPEG yang valid atau memiliki data tambahan.");
      image = jpeg.decode(data, {
        useTArray: true,
        tolerantDecoding: false,
        maxResolutionInMP: 2,
        maxMemoryUsageInMB: 48,
      });
      dimensions(image.width, image.height);
    }
    // Encode pixels only: EXIF, comments, file attachments and appended payloads are not copied.
    return jpeg.encode(
      { width: image.width, height: image.height, data: image.data },
      85,
    ).data;
  } catch (error) {
    if (error instanceof AgentError) throw error;
    return reject(
      "Foto rusak, terlalu besar, atau tidak bisa diverifikasi. Unggah JPG atau PNG yang valid.",
    );
  }
}

const forbidden = new Set([
  "JS",
  "JavaScript",
  "OpenAction",
  "AA",
  "Launch",
  "EmbeddedFiles",
  "EmbeddedFile",
  "Filespec",
  "RichMedia",
  "XFA",
  "SubmitForm",
  "ImportData",
  "GoToR",
  "GoToE",
  "URI",
  "Sound",
  "Movie",
]);
export async function pdfPages(data: Buffer): Promise<DocumentPage[]> {
  if (
    !/^%PDF-(?:1\.[0-7]|2\.0)/.test(data.toString("latin1", 0, 9)) ||
    !/%%EOF\s*$/.test(data.toString("latin1", Math.max(0, data.length - 128)))
  )
    reject("Isi PDF tidak valid, terpotong, atau memiliki data tambahan.");
  let proxy: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
  try {
    const document = await PDFDocument.load(data, {
      ignoreEncryption: false,
      throwOnInvalidObject: true,
      updateMetadata: false,
    });
    if (document.isEncrypted) reject("PDF berpassword tidak didukung.");
    const pageCount = document.getPageCount();
    if (!pageCount || pageCount > attachmentLimits.pages)
      reject("PDF maksimal 10 halaman.");
    let visited = 0;
    let imagePixels = 0;
    const seen = new Set<unknown>();
    const inspect = (object: unknown) => {
      if (seen.has(object)) return;
      seen.add(object);
      if (++visited > 40_000) reject("PDF terlalu kompleks untuk diproses.");
      if (object instanceof PDFName && forbidden.has(object.decodeText()))
        reject(
          "PDF berisi skrip, tautan aktif, atau lampiran tertanam. Ekspor PDF statis lalu unggah kembali.",
        );
      if (object instanceof PDFDict) {
        if (object.get(PDFName.of("Subtype")) === PDFName.of("Image")) {
          const width = document.context
            .lookup(object.get(PDFName.of("Width")), PDFNumber)
            ?.asNumber();
          const height = document.context
            .lookup(object.get(PDFName.of("Height")), PDFNumber)
            ?.asNumber();
          if (
            !width ||
            !height ||
            width < 0 ||
            height < 0 ||
            width * height > 16_000_000 ||
            (imagePixels += width * height) > 64_000_000
          )
            reject(
              "Resolusi gambar dalam PDF terlalu besar. Ekspor dengan resolusi lebih rendah.",
            );
        }
        for (const [key, value] of object.entries()) {
          inspect(key);
          inspect(value);
        }
      }
      if (object instanceof PDFArray)
        for (const value of object.asArray()) inspect(value);
      if (object instanceof PDFStream) inspect(object.dict);
    };
    for (const [, object] of document.context.enumerateIndirectObjects())
      inspect(object);
    proxy = await getDocumentProxy(new Uint8Array(data), {
      useSystemFonts: false,
      disableFontFace: true,
      useWorkerFetch: false,
      maxImageSize: attachmentLimits.pixels,
      stopAtErrors: true,
      useWasm: false,
    });
    if (proxy.numPages !== pageCount)
      reject("Struktur halaman PDF tidak konsisten.");
    const pages: DocumentPage[] = [];
    for (let number = 1; number <= pageCount; number++) {
      const page = await proxy.getPage(number);
      const viewport = page.getViewport({ scale: 1 });
      if (viewport.width > 5000 || viewport.height > 5000)
        reject("Ukuran halaman PDF terlalu besar.");
      const content = await page.getTextContent();
      const text = content.items
        .map((item) =>
          "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "",
        )
        .join("")
        .trim();
      if (text.length > attachmentLimits.pageText)
        reject(
          "Teks halaman PDF terlalu panjang. Pecah dokumen menjadi bagian lebih kecil.",
        );
      pages.push({ text, state: text ? "ready" : "pending" });
      page.cleanup();
    }
    return pages;
  } catch (error) {
    if (error instanceof AgentError) throw error;
    return reject(
      "PDF rusak, berpassword, atau tidak bisa diverifikasi. Ekspor ulang sebagai PDF statis.",
    );
  } finally {
    await proxy?.loadingTask.destroy();
  }
}
