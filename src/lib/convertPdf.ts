/**
 * convertPdf.ts — PDF → Images, for the Convert page. Images → PDF used to
 * be implemented here too; it now lives in imagesToPdf.ts (shared with the
 * dedicated Images → PDF tool) and is re-exported below so existing
 * imports from this file keep working.
 * Reuses the exact pdfjs-dist / pdf-lib CDN loading pattern already used
 * in compressPdf.ts and pages/ocr.ts, so there's nothing new to audit.
 */
import { zipToBlob, zipSupported } from "./zip";
import { getPdfWorkerFallbackWarning, openPdfDocument } from "./pdfLibs";
import type { EngineWarning } from "./types";
import { get2D } from "./gpu";
import { resolveExecutionProfile } from "./settings";
import { clampCanvasDimensions } from "./browserProfile";

export { imagesToPdf } from "./imagesToPdf";

export interface PdfToImagesResult {
  blob: Blob; // single image, or a .zip if multiple pages
  isZip: boolean;
  pageCount: number;
  warnings?: EngineWarning[];
}

export async function pdfToImages(
  file: File,
  format: "png" | "jpeg" | "webp",
  dpi: number,
  onProgress?: (pct: number) => void,
): Promise<PdfToImagesResult> {
  if (!Number.isFinite(dpi) || dpi <= 0) {
    throw new Error(`Invalid PDF render DPI: ${dpi}. Must be a positive number.`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const doc = await openPdfDocument(bytes);
  if (doc.numPages <= 0) {
    await doc.destroy().catch(() => {});
    throw new Error("PDF contains no pages to render.");
  }

  const execProfile = resolveExecutionProfile();
  const maxScale = execProfile.browserProfile.wasm.pdfMaxRenderScale;
  const scale = Math.min(dpi / 72, maxScale);
  const total = doc.numPages;
  const pages: { name: string; data: Uint8Array; mime: string }[] = [];
  const mime =
    format === "jpeg"
      ? "image/jpeg"
      : format === "webp"
        ? "image/webp"
        : "image/png";
  const base = file.name.replace(/\.pdf$/i, "");

  try {
    for (let i = 1; i <= total; i++) {
      const page = await doc.getPage(i);
      let vp = page.getViewport({ scale });
      const clamped = clampCanvasDimensions(vp.width, vp.height, execProfile.browserProfile);
      if (clamped.clamped) {
        const adjustedScale = scale * Math.min(clamped.width / Math.max(1, vp.width), clamped.height / Math.max(1, vp.height));
        vp = page.getViewport({ scale: adjustedScale });
      }
      const w = Math.max(1, Math.floor(vp.width)),
        h = Math.max(1, Math.floor(vp.height));

      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      try {
        const ctx = get2D(c, "pdf", { alpha: format === "png" });
        if (format !== "png") {
          ctx.fillStyle = "#fff";
          ctx.fillRect(0, 0, w, h);
        }
        await page.render({ canvasContext: ctx, viewport: vp, intent: "print" })
          .promise;

        const blob = await new Promise<Blob>((res, rej) =>
          c.toBlob(
            (b) => (b ? res(b) : rej(new Error("toBlob returned null"))),
            mime,
            format === "jpeg" ? 0.92 : undefined,
          ),
        );
        const extensions = new Map([
          ["image/png", "png"], ["image/jpeg", "jpg"], ["image/webp", "webp"],
        ]);
        const ext = extensions.get(blob.type);
        if (!ext) throw new Error(`Unsupported PDF image blob type: ${blob.type || "unknown"}`);
        pages.push({
          mime: blob.type,
          name: `${base}_page${String(i).padStart(2, "0")}.${ext}`,
          data: new Uint8Array(await blob.arrayBuffer()),
        });
      } finally {
        c.width = 0;
        c.height = 0;
        page.cleanup?.();
      }
      onProgress?.(Math.round((i / total) * 95));
    }
  } finally {
    await doc.destroy().catch(() => {});
  }
  onProgress?.(100);

  const workerWarn = getPdfWorkerFallbackWarning();
  const warnings = workerWarn ? [workerWarn] : undefined;

  if (pages.length === 1) {
    // Re-wrap in a fresh Uint8Array so TS sees a concrete ArrayBuffer (not
    // ArrayBufferLike/SharedArrayBuffer) backing — Blob's type requires
    // that, and this also guarantees the exact byte range regardless of
    // how `data` was constructed upstream.
    return {
      blob: new Blob([new Uint8Array(pages[0].data)], { type: pages[0].mime }),
      isZip: false,
      pageCount: 1,
      ...(warnings ? { warnings } : {}),
    };
  }
  if (!zipSupported()) {
    throw new Error(
      "Multi-page PDF → image needs one file per page, which requires ZIP support (CompressionStream) — please use a current version of Chrome, Firefox, Safari, or Edge.",
    );
  }
  return {
    blob: await zipToBlob(pages),
    isZip: true,
    pageCount: pages.length,
    ...(warnings ? { warnings } : {}),
  };
}
