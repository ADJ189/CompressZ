/**
 * convertOffice.ts — DOCX and PPTX conversion for the Convert page.
 *
 * DOCX: uses mammoth.js (CDN) to turn the document into semantic HTML —
 * it handles headings, lists, tables, and embedded images well. That HTML
 * is then rasterised page-by-page with html2canvas and assembled into a
 * PDF with pdf-lib (already a dependency elsewhere in the app). This is
 * an image-based PDF (like every browser-side HTML→PDF approach without a
 * real layout engine) — text won't be selectable, but formatting is
 * preserved far better than a plain-text dump.
 *
 * PPTX: there is no reasonable client-side library for full slide
 * rendering (that needs a real layout engine for OOXML DrawingML). Rather
 * than pull in something that only partially works, this extracts each
 * slide's text runs directly from the underlying OOXML XML (a PPTX is
 * just a ZIP of XML files) using the project's own zip.ts, and produces
 * a clean, readable, correctly-ordered TEXT reconstruction — explicitly
 * not a visual/layout-accurate conversion. That limitation is surfaced in
 * the UI, not hidden.
 */
import { readZip, zipSupported } from "./zip";
import { applyScriptSri } from "./cdnIntegrity";
import { isPagesProxyActive, probePagesProxy, toPagesCdnUrl } from "./cfCdn";
import { PDFLIB_ESM } from "./pdfLibs";
import type { TrustedTypesFactoryLike, TrustedTypesPolicyLike } from "./trustedTypesGuard";
import type { Html2CanvasRenderer, MammothLibrary } from "./types";
import {
  convertDocxToVectorPdf,
  convertPptxToVectorPdf,
  type VectorPdfOptions,
} from "./conversions/vectorOfficePdf";

const MAMMOTH_ESM =
  "https://cdn.jsdelivr.net/npm/mammoth@1.11.0/mammoth.browser.min.js";
const H2C_UMD =
  "https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js";

// ── Shared pinned UMD loader (mammoth.js, html2canvas) ────────
const umdLoadingCache = new Map<string, Promise<unknown>>();
function loadPinnedUmd<T>(
  url: string,
  globalKey: string,
  label: string,
  isValid: (value: unknown) => value is T,
): Promise<T> {
  const win = window as unknown as Record<string, unknown>;
  const existing = win[globalKey];
  if (isValid(existing)) return Promise.resolve(existing);
  const inflight = umdLoadingCache.get(url);
  if (inflight) return inflight as Promise<T>;
  const p = new Promise<T>((resolve, reject) => {
    const attempted = new Set<string>();
    const attachScript = (srcUrl: string) => {
      attempted.add(srcUrl);
      const s = document.createElement("script");
      applyScriptSri(s, url);
      s.src = srcUrl;
      s.onload = () => {
        const lib = win[globalKey];
        if (isValid(lib)) resolve(lib);
        else reject(new Error(`${globalKey} not found on window after load`));
      };
      s.onerror = () => {
        s.remove();
        const proxyUrl = toPagesCdnUrl(url);
        if (srcUrl === proxyUrl && !attempted.has(url)) {
          attachScript(url);
          return;
        }
        if (srcUrl === url && proxyUrl && !attempted.has(proxyUrl)) {
          void probePagesProxy(url).then(
            (active) => {
              if (active && !attempted.has(proxyUrl)) {
                attachScript(proxyUrl);
                return;
              }
              reject(new Error(`Failed to load ${label}`));
            },
            () => {
              reject(new Error(`Failed to load ${label}`));
            },
          );
          return;
        }
        reject(new Error(`Failed to load ${label}`));
      };
      document.head.appendChild(s);
    };

    const initialSrc = isPagesProxyActive() ? (toPagesCdnUrl(url) ?? url) : url;
    attachScript(initialSrc);
  }).catch((err) => {
    umdLoadingCache.delete(url);
    throw err;
  });
  umdLoadingCache.set(url, p);
  return p;
}

function isMammothLibrary(val: unknown): val is MammothLibrary {
  return (
    typeof val === "object" &&
    val !== null &&
    typeof (val as MammothLibrary).convertToHtml === "function" &&
    typeof (val as MammothLibrary).extractRawText === "function"
  );
}

function isHtml2CanvasRenderer(val: unknown): val is Html2CanvasRenderer {
  return typeof val === "function";
}

function loadMammoth(): Promise<MammothLibrary> {
  return loadPinnedUmd(MAMMOTH_ESM, "mammoth", "mammoth.js (docx reader)", isMammothLibrary);
}

function loadHtml2Canvas(): Promise<Html2CanvasRenderer> {
  return loadPinnedUmd(H2C_UMD, "html2canvas", "html2canvas renderer", isHtml2CanvasRenderer);
}

export function wrapExportedHtmlDocument(sanitizedBody: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline';"></head><body>${sanitizedBody}</body></html>`;
}

// ── DOCX ─────────────────────────────────────────────────────
export async function docxToHtml(file: File): Promise<string> {
  const mammoth = await loadMammoth();
  const { value } = await mammoth.convertToHtml({
    arrayBuffer: await file.arrayBuffer(),
  });
  return wrapExportedHtmlDocument(sanitizeHtmlForRender(value, { allowIds: true }));
}

export async function docxToText(file: File): Promise<string> {
  const mammoth = await loadMammoth();
  const { value } = await mammoth.extractRawText({
    arrayBuffer: await file.arrayBuffer(),
  });
  return value;
}

export async function docxToPdf(
  file: File,
  progressOrOpts?: ((pct: number) => void) | VectorPdfOptions,
): Promise<Blob> {
  return convertDocxToVectorPdf(file, progressOrOpts);
}

// ── PPTX ─────────────────────────────────────────────────────
interface SlideText {
  index: number;
  paragraphs: string[];
}

async function extractPptxSlides(file: File): Promise<SlideText[]> {
  if (!zipSupported()) {
    throw new Error(
      "Reading .pptx needs ZIP support (CompressionStream) — please use a current version of Chrome, Firefox, Safari, or Edge.",
    );
  }
  const entries = await readZip(await file.arrayBuffer());
  const parser = new DOMParser();

  const allSlideNames = [...entries.keys()].filter((n) =>
    /^ppt\/slides\/slide\d+\.xml$/.test(n),
  );
  if (!allSlideNames.length)
    throw new Error("No slides found — this file may not be a valid .pptx");

  // Presentation order is NOT guaranteed to match the slideN.xml filename
  // numbers — PowerPoint assigns those at slide *creation* time and does
  // not rename files when slides are later reordered, duplicated, or
  // deleted. The authoritative order lives in ppt/presentation.xml's
  // <p:sldIdLst>, resolved through ppt/_rels/presentation.xml.rels to the
  // actual slide part for each relationship id.
  const slideNames =
    resolvePptxSlideOrder(entries, parser) ??
    allSlideNames.sort((a, b) => {
      // Fallback only: used if presentation.xml/rels are missing or
      // unparseable (a slightly malformed but still readable file).
      const na = +(a.match(/slide(\d+)\.xml$/)?.[1] ?? 0);
      const nb = +(b.match(/slide(\d+)\.xml$/)?.[1] ?? 0);
      return na - nb;
    });

  const slides: SlideText[] = [];

  for (let i = 0; i < slideNames.length; i++) {
    const xml = new TextDecoder("utf-8").decode(entries.get(slideNames[i])!);
    const doc = parser.parseFromString(xml, "application/xml");
    // DrawingML paragraphs (<a:p>) each hold one or more text runs (<a:t>).
    // Prefer namespace-aware lookup; fall back to the literal "a:p"/"a:t"
    // tag names, since real PowerPoint output consistently uses the "a:"
    // prefix even though XML technically doesn't require it.
    const ns = "http://schemas.openxmlformats.org/drawingml/2006/main";
    let paraNodes = Array.from(doc.getElementsByTagNameNS(ns, "p"));
    if (!paraNodes.length)
      paraNodes = Array.from(doc.getElementsByTagName("a:p"));

    const paragraphs: string[] = [];
    for (const p of paraNodes) {
      let tNodes = Array.from(p.getElementsByTagNameNS(ns, "t"));
      if (!tNodes.length) tNodes = Array.from(p.getElementsByTagName("a:t"));
      const line = tNodes
        .map((t) => t.textContent ?? "")
        .join("")
        .trim();
      if (line) paragraphs.push(line);
    }
    slides.push({ index: i + 1, paragraphs });
  }
  return slides;
}

/** Resolve the true presentation-order list of `ppt/slides/slideN.xml`
 * paths by walking presentation.xml's <p:sldIdLst> (visual order) through
 * presentation.xml.rels (r:id → target part). Returns null if either part
 * is missing or doesn't parse, so the caller can fall back to filename
 * order rather than throwing on a slightly nonstandard file. */
function resolvePptxSlideOrder(
  entries: Map<string, Uint8Array>,
  parser: DOMParser,
): string[] | null {
  try {
    const presXmlBytes = entries.get("ppt/presentation.xml");
    const relsBytes = entries.get("ppt/_rels/presentation.xml.rels");
    if (!presXmlBytes || !relsBytes) return null;

    const presDoc = parser.parseFromString(
      new TextDecoder("utf-8").decode(presXmlBytes),
      "application/xml",
    );
    const relsDoc = parser.parseFromString(
      new TextDecoder("utf-8").decode(relsBytes),
      "application/xml",
    );

    const relNS =
      "http://schemas.openxmlformats.org/package/2006/relationships";
    const rIdToTarget = new Map<string, string>();
    let relNodes = Array.from(
      relsDoc.getElementsByTagNameNS(relNS, "Relationship"),
    );
    if (!relNodes.length)
      relNodes = Array.from(relsDoc.getElementsByTagName("Relationship"));
    for (const rel of relNodes) {
      const id = rel.getAttribute("Id");
      const target = rel.getAttribute("Target");
      if (id && target) rIdToTarget.set(id, target.replace(/^\.?\//, ""));
    }

    const relIdNS =
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    let sldIds = Array.from(presDoc.getElementsByTagName("p:sldId"));
    if (!sldIds.length)
      sldIds = Array.from(
        presDoc.getElementsByTagNameNS(
          "http://schemas.openxmlformats.org/presentationml/2006/main",
          "sldId",
        ),
      );

    const ordered: string[] = [];
    for (const sldId of sldIds) {
      const rId =
        sldId.getAttributeNS(relIdNS, "id") || sldId.getAttribute("r:id");
      if (!rId) continue;
      const target = rIdToTarget.get(rId);
      if (!target) continue;
      // Targets in the rels file are relative to ppt/ (e.g. "slides/slide3.xml").
      const normalized = target.startsWith("ppt/") ? target : `ppt/${target}`;
      if (entries.has(normalized)) ordered.push(normalized);
    }

    // Only trust this resolved order if EVERY <p:sldId> entry resolved to
    // an actual slide part. A partial match (e.g. one relationship id
    // missing from the .rels file, or pointing at a target that isn't in
    // the archive) used to be returned as-is, which silently dropped that
    // slide from the output entirely even though its XML is present in the
    // zip. Falling back to the filename-sorted list in that case is worse
    // ordering in rare edge cases, but it never loses a slide — and if
    // there were no <p:sldId> entries at all, fall back too.
    if (!sldIds.length || ordered.length !== sldIds.length) return null;
    return ordered;
  } catch {
    return null;
  }
}

export async function pptxToText(file: File): Promise<string> {
  const slides = await extractPptxSlides(file);
  return slides
    .map(
      (s) =>
        `--- Slide ${s.index} ---\n${s.paragraphs.join("\n") || "(no text content)"}`,
    )
    .join("\n\n");
}

export async function pptxToPdf(
  file: File,
  progressOrOpts?: ((pct: number) => void) | VectorPdfOptions,
): Promise<Blob> {
  return convertPptxToVectorPdf(file, progressOrOpts);
}

// ── Shared: sanitise untrusted HTML before it touches the live DOM ──
//
// The HTML here comes from a user-supplied .html file or from mammoth's DOCX
// output. It must never be injected into the app's own document: `<img
// onerror>` and `<iframe srcdoc>` execute in the app origin, and `useCORS:
// true` would let a remote `<img>` fetch from the user's machine. The
// DOMParser below renders the markup in an inert document (no script
// execution, no resource loads), and the allowlist keeps only presentational
// tags and attributes that cannot carry behaviour.
const ALLOWED_TAGS = new Set([
  "a", "b", "blockquote", "br", "caption", "code", "col", "colgroup",
  "dd", "div", "dl", "dt", "em", "figcaption", "figure", "h1", "h2", "h3",
  "h4", "h5", "h6", "hr", "i", "img", "li", "mark", "ol", "p", "pre", "s",
  "small", "span", "strike", "strong", "sub", "sup", "table", "tbody", "td",
  "tfoot", "th", "thead", "tr", "u", "ul",
]);

// Layout attributes worth keeping; everything else (class, id, data-*,
// style, on*) is dropped so no attribute can smuggle behaviour.
const ALLOWED_ATTRS = new Set([
  "align", "colspan", "height", "rowspan", "valign", "width",
]);

// Tags removed together with their content: they are either executable,
// remote-fetching, or able to restyle the whole render.
const DROP_WITH_CONTENT =
  "script,style,iframe,frame,frameset,object,embed,applet,link,meta,base,form,input,button,select,textarea,noscript,template,svg,math,audio,video,source,track";

export function isSafeLinkTarget(value: string): boolean {
  const url = value.trim();
  return (
    /^https?:\/\/[^\s]+/i.test(url) ||
    /^mailto:[^\s@]+@[^\s@]+/i.test(url) ||
    /^\/(?!\/)/.test(url) ||
    /^#/.test(url)
  );
}

export function isSafeImageSource(value: string): boolean {
  // Data images only: a remote <img> would (a) leak the user's IP to a third
  // party and (b) taint the canvas so the PDF could not be written.
  return /^data:image\/(?:png|jpe?g|gif|webp|bmp);base64,/i.test(value.trim());
}

const UNSAFE_ELEMENT_IDS = new Set([
  "__proto__", "constructor", "prototype", "top", "parent", "self", "frames",
  "window", "document", "location", "navigator", "history", "opener",
  "localstorage", "sessionstorage", "cookie", "domain", "eval", "function",
  "alert", "fetch",
]);

export function isSafeElementId(value: string): boolean {
  if (!value || value.length > 128) return false;
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/.test(value)) return false;
  return !UNSAFE_ELEMENT_IDS.has(value.toLowerCase());
}

let _inertHtmlPolicy: TrustedTypesPolicyLike | null | undefined;
const _frameHtmlPolicies = new WeakMap<Window, TrustedTypesPolicyLike | null>();

function getInertHtmlPolicy(): TrustedTypesPolicyLike | null {
  if (_inertHtmlPolicy !== undefined) return _inertHtmlPolicy;
  _inertHtmlPolicy = null;
  if (typeof window !== "undefined") {
    const tt = (window as unknown as { trustedTypes?: TrustedTypesFactoryLike }).trustedTypes;
    if (tt) {
      try {
        _inertHtmlPolicy = tt.createPolicy("compressz-html-sanitize", {
          createHTML: (s: string) => s,
        });
      } catch {
        _inertHtmlPolicy = null;
      }
    }
  }
  return _inertHtmlPolicy;
}

function getFrameWritePolicy(frameWin: Window | null): TrustedTypesPolicyLike | null {
  if (!frameWin) return null;
  if (_frameHtmlPolicies.has(frameWin)) {
    return _frameHtmlPolicies.get(frameWin) ?? null;
  }
  let policy: TrustedTypesPolicyLike | null = null;
  const tt = (frameWin as unknown as { trustedTypes?: TrustedTypesFactoryLike }).trustedTypes;
  if (tt) {
    try {
      policy = tt.createPolicy("compressz-iframe-sanitized", {
        createHTML: (s: string) => s,
      });
    } catch {
      policy = null;
    }
  }
  _frameHtmlPolicies.set(frameWin, policy);
  return policy;
}

export function sanitizeHtmlForRender(
  html: string,
  options?: { allowIds?: boolean },
): string {
  if (typeof DOMParser === "undefined") {
    // This is a browser-only path; failing loudly beats emitting a blank PDF.
    throw new Error("sanitizeHtmlForRender() requires a DOM (DOMParser)");
  }
  // Parse via a dedicated inert-document policy so untrusted `<script>`/`on*=`
  // markup can be inspected and stripped under `require-trusted-types-for 'script'`
  // instead of being rejected before sanitization runs.
  const policy = getInertHtmlPolicy();
  const parserInput = (policy ? policy.createHTML(html) : html) as string;
  const doc = new DOMParser().parseFromString(parserInput, "text/html");

  doc.body.querySelectorAll(DROP_WITH_CONTENT).forEach((el) => el.remove());

  for (const el of Array.from(doc.body.querySelectorAll("*"))) {
    const tag = el.tagName.toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) {
      // Keep the text, lose the element (e.g. <font>, <o:p>).
      el.replaceWith(...Array.from(el.childNodes));
      continue;
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name === "href") {
        if (!isSafeLinkTarget(attr.value)) el.removeAttribute(attr.name);
        continue;
      }
      if (name === "src") {
        if (!isSafeImageSource(attr.value)) el.removeAttribute(attr.name);
        continue;
      }
      if (name === "id") {
        if (!options?.allowIds || !isSafeElementId(attr.value)) {
          el.removeAttribute(attr.name);
        }
        continue;
      }
      if (!ALLOWED_ATTRS.has(name)) el.removeAttribute(attr.name);
    }
  }

  return doc.body.innerHTML;
}

function renderDocumentForHtml(html: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;background:#fff}
    body{font-family:Georgia,'Times New Roman',serif;color:#111;font-size:15px;line-height:1.55;
      padding:56px 60px;box-sizing:border-box;}
    img{max-width:100%;height:auto}
    table{border-collapse:collapse;width:100%}
    td,th{border:1px solid #ccc;padding:4px 8px}
    h1,h2,h3{color:#111;margin-top:1.2em}
  </style></head><body>${html}</body></html>`;
}

function waitForImages(doc: Document): Promise<void> {
  const pending = Array.from(doc.images)
    .filter((img) => !img.complete)
    .map(
      (img) =>
        new Promise<void>((resolve) => {
          img.addEventListener("load", () => resolve(), { once: true });
          img.addEventListener("error", () => resolve(), { once: true });
        }),
    );
  return Promise.all(pending).then(() => undefined);
}

// ── Shared: HTML → PDF via html2canvas + pdf-lib ────────────────
export async function htmlToPdf(
  html: string,
  onProgress?: (pct: number) => void,
  startPct = 0,
): Promise<Blob> {
  const html2canvas = await loadHtml2Canvas();
  const { PDFDocument } = (await import(/* @vite-ignore */ PDFLIB_ESM)) as any;
  onProgress?.(startPct + 10);

  // A4 at 96dpi ≈ 794×1123 CSS px — render off-screen at that width so the
  // page-slicing math below lines up with real A4 proportions.
  const PAGE_W_PX = 794,
    PAGE_H_PX = 1123;

  // Render inside a sandboxed iframe: `allow-same-origin` lets html2canvas read
  // the document, while the absent `allow-scripts` guarantees that no script,
  // event handler or `javascript:` URL in the markup can execute even if the
  // allowlist above ever misses a vector.
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-same-origin");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  frame.style.cssText = `position:fixed;left:-99999px;top:0;width:${PAGE_W_PX}px;height:10px;border:0;`;
  document.body.appendChild(frame);

  let canvas: HTMLCanvasElement;
  try {
    const frameDoc = frame.contentDocument;
    if (!frameDoc) throw new Error("Sandboxed render frame is unavailable");
    const safeDocHtml = renderDocumentForHtml(sanitizeHtmlForRender(html));
    const framePolicy = getFrameWritePolicy(frame.contentWindow);
    const frameInput = (framePolicy ? framePolicy.createHTML(safeDocHtml) : safeDocHtml) as string;
    frameDoc.open();
    frameDoc.write(frameInput);
    frameDoc.close();
    await waitForImages(frameDoc);

    canvas = await html2canvas(frameDoc.body, {
      scale: 2,
      backgroundColor: "#ffffff",
      useCORS: false,
      logging: false,
    });
  } finally {
    frame.remove();
  }
  onProgress?.(startPct + 40);

  const pdfDoc = await PDFDocument.create();
  const scale = canvas.width / PAGE_W_PX;
  const pageHpx = PAGE_H_PX * scale;
  const totalPages = Math.max(1, Math.ceil(canvas.height / pageHpx));
  const pagePtW = 595.28,
    pagePtH = 841.89; // A4 in PDF points

  for (let i = 0; i < totalPages; i++) {
    const sliceCanvas = document.createElement("canvas");
    sliceCanvas.width = canvas.width;
    sliceCanvas.height = Math.min(pageHpx, canvas.height - i * pageHpx);
    const ctx = sliceCanvas.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, sliceCanvas.width, sliceCanvas.height);
    ctx.drawImage(canvas, 0, -i * pageHpx);

    const blob = await new Promise<Blob>((res, rej) =>
      sliceCanvas.toBlob(
        (b) => (b ? res(b) : rej(new Error("toBlob returned null"))),
        "image/jpeg",
        0.9,
      ),
    );
    const jpg = await pdfDoc.embedJpg(new Uint8Array(await blob.arrayBuffer()));

    const page = pdfDoc.addPage([pagePtW, pagePtH]);
    const drawH = (sliceCanvas.height / canvas.width) * pagePtW;
    page.drawImage(jpg, {
      x: 0,
      y: pagePtH - drawH,
      width: pagePtW,
      height: drawH,
    });

    sliceCanvas.width = 0;
    sliceCanvas.height = 0;
    onProgress?.(startPct + 40 + Math.round(((i + 1) / totalPages) * 50));
  }
  canvas.width = 0;
  canvas.height = 0;

  const bytes = await pdfDoc.save();
  onProgress?.(100);
  return new Blob([bytes], { type: "application/pdf" });
}
