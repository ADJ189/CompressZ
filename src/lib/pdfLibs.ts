/**
 * pdfLibs.ts — Shared CDN endpoints for pdfjs-dist and pdf-lib.
 *
 * These same version pins and URLs used to be declared independently in
 * compressPdf.ts, convertPdf.ts, convertOffice.ts, and pages/ocr.ts (one of
 * them even under a differently-spelled constant name, PDFJS_VER vs
 * PDFJS_VERSION) — four places to edit in lockstep if a version ever bumps,
 * and four chances for the copies to silently drift apart. Centralised here
 * so there's exactly one source of truth; every module below now imports
 * these instead of redeclaring them.
 */

import { blobUrlFromVerifiedBytes, fetchVerifiedCdnBytes } from "./cdnIntegrity";
import { importCdnModule, isPagesProxyActive, toPagesCdnUrl } from "./cfCdn";
import { EngineError, toErrorMessage } from "./engineError";
import { beginEngineWarmup, endEngineWarmup, updateEngineWarmup } from "./engineWarmup";
import type { EngineWarning } from "./types";

export const PDFJS_VERSION = "4.4.168";
export const PDFJS_BASE = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}`;
export const PDFLIB_ESM = "https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/+esm";
// fontkit is what pdf-lib needs to embed arbitrary (non-Standard-14) fonts —
// required for embedding a Unicode font so non-Latin OCR text layers don't
// get mangled by Helvetica's WinAnsi-only glyph coverage.
export const FONTKIT_ESM =
  "https://cdn.jsdelivr.net/npm/@pdf-lib/fontkit@1.1.1/+esm";
// Noto Sans covers Latin/Cyrillic/Greek/Vietnamese in one file; it does not
// cover Arabic, Hindi/Devanagari, Bengali, or CJK — those scripts are skipped
// and reported by searchablePdf.ts instead of being drawn as tofu.
// Pinned to an npm version (immutable) rather than `gh/google/fonts@main`,
// which is a moving branch — a font swap there would silently change output.
export const NOTO_SANS_UNICODE_FONT =
  "https://cdn.jsdelivr.net/npm/@expo-google-fonts/noto-sans@0.4.2/400Regular/NotoSans_400Regular.ttf";

// pdf.js module + worker setup used to be re-imported and re-configured
// (GlobalWorkerOptions.workerSrc) independently in compressPdf.ts,
// convertPdf.ts and pages/ocr.ts — three identical dynamic imports, each
// paying the module-fetch/parse cost again if more than one PDF tool runs
// in the same session. Singleton-cached here instead, same pattern as
// ffmpeg.ts's getFFmpeg(): the module is fetched once per page session no
// matter how many callers ask for it.
let _pdfjsLib: any = null;
let _pdfjsPromise: Promise<unknown> | null = null;
let _pdfWorkerBlobUrl: string | null = null;
let _pdfWorkerFallbackWarning: EngineWarning | null = null;

export function getPdfWorkerFallbackWarning(): EngineWarning | null {
  return _pdfWorkerFallbackWarning;
}

async function resolvePdfWorkerSrc(cdnWorkerUrl: string): Promise<string> {
  if (_pdfWorkerBlobUrl) return _pdfWorkerBlobUrl;
  // Always fetch and SHA-256 verify the worker bytes; never fall back to an unverified CDN URL.
  const verifiedBytes = await fetchVerifiedCdnBytes(cdnWorkerUrl);
  _pdfWorkerBlobUrl = blobUrlFromVerifiedBytes(verifiedBytes, "text/javascript");
  _pdfWorkerFallbackWarning = null;
  return _pdfWorkerBlobUrl;
}

export async function getPdfJs(): Promise<any> {
  if (_pdfjsLib) return _pdfjsLib;
  if (_pdfjsPromise) return _pdfjsPromise;
  _pdfjsPromise = (async () => {
    beginEngineWarmup("pdfjs", "Loading PDF.js engine & worker…", 15);
    try {
      const cdnWorkerUrl = `${PDFJS_BASE}/build/pdf.worker.mjs`;
      updateEngineWarmup("pdfjs", 45, "Verifying PDF.js worker script…");
      const [lib, workerSrc] = await Promise.all([
        importCdnModule<any>(`${PDFJS_BASE}/build/pdf.mjs`, { probeUrl: cdnWorkerUrl }),
        resolvePdfWorkerSrc(cdnWorkerUrl),
      ]);
      updateEngineWarmup("pdfjs", 90, "Configuring PDF.js worker runtime…");
      lib.GlobalWorkerOptions.workerSrc = workerSrc;
      _pdfjsLib = lib;
      return lib;
    } catch (err) {
      throw new EngineError(
        `PDF.js could not be loaded: ${toErrorMessage(err, "library failed to fetch")}`,
        "pdfjs",
      );
    } finally {
      endEngineWarmup("pdfjs");
      _pdfjsPromise = null;
    }
  })();
  return _pdfjsPromise;
}

let _pdfLib: any = null;
let _pdfLibPromise: Promise<unknown> | null = null;
export function setPdfLibForTesting(lib: any): void {
  _pdfLib = lib;
  _pdfLibPromise = null;
}
export function resetPdfLibForTesting(): void {
  _pdfLib = null;
  _pdfLibPromise = null;
}
export async function getPdfLib(): Promise<any> {
  if (_pdfLib) return _pdfLib;
  if (_pdfLibPromise) return _pdfLibPromise;
  _pdfLibPromise = (async () => {
    beginEngineWarmup("pdflib", "Loading PDF-lib writer…", 25);
    try {
      const lib = await importCdnModule<any>(PDFLIB_ESM);
      updateEngineWarmup("pdflib", 95, "PDF-lib writer ready");
      _pdfLib = lib;
      return lib;
    } catch (err) {
      throw new EngineError(
        `pdf-lib could not be loaded: ${toErrorMessage(err, "library failed to fetch")}`,
        "pdflib",
      );
    } finally {
      endEngineWarmup("pdflib");
      _pdfLibPromise = null;
    }
  })();
  return _pdfLibPromise;
}

/** Open a PDF document with the standard options every caller here used
 * (no eval, no worker-side fetch, local cmaps/fonts) — one place to keep
 * them in sync instead of three. `bytes` is sliced so callers can safely
 * reuse/transfer their own copy of the buffer afterwards. */
export async function openPdfDocument(bytes: Uint8Array): Promise<any> {
  const lib = await getPdfJs();
  const pdfjsBase = isPagesProxyActive() ? (toPagesCdnUrl(PDFJS_BASE) ?? PDFJS_BASE) : PDFJS_BASE;
  try {
    return await lib.getDocument({
      data: bytes.slice(0),
      cMapUrl: `${pdfjsBase}/cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${pdfjsBase}/standard_fonts/`,
      useSystemFonts: true,
      useWorkerFetch: false,
      isEvalSupported: false,
    }).promise;
  } catch (err) {
    throw new EngineError(
      `PDF.js could not open document: ${toErrorMessage(err, "corrupt or invalid PDF")}`,
      "pdfjs",
    );
  }
}
