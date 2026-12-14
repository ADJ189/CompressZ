/**
 * Modular pure Safari test suites executed via W3C WebDriver (safaridriver &
 * Appium XCUITest). Covers all browser routes and flows from e2e/*.spec.ts plus
 * Apple/Safari-specific runtime verification, optimized for single-session reuse.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { extractPdfPageTexts, extractPdfStreamText } from "./pdf-inspect.mjs";
import { sanitizeCapabilities } from "./sanitize.mjs";

const CDN_TIMEOUT = 120_000;
const FFMPEG_TIMEOUT = 180_000;

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(fn, timeoutMs = 15_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(150);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${label}${lastErr ? `: ${lastErr.message}` : ""}`,
  );
}

async function waitForAttached(wd, selector, timeoutMs = 15_000) {
  return waitUntil(
    () => wd.execute((sel) => Boolean(document.querySelector(sel)), selector),
    timeoutMs,
    `attached selector "${selector}"`,
  );
}

async function waitForSelector(wd, selector, timeoutMs = 15_000) {
  return waitUntil(
    () =>
      wd.execute((sel) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        const style = getComputedStyle(el);
        return style.display !== "none" && style.visibility !== "hidden";
      }, selector),
    timeoutMs,
    `visible selector "${selector}"`,
  );
}

async function waitForCount(wd, selector, expectedCount, timeoutMs = 15_000) {
  return waitUntil(
    () => wd.execute((sel, n) => document.querySelectorAll(sel).length === n, selector, expectedCount),
    timeoutMs,
    `count(${selector}) === ${expectedCount}`,
  );
}

async function waitForText(wd, selector, patternStr, timeoutMs = 20_000) {
  return waitUntil(
    () =>
      wd.execute(
        (sel, pat) => {
          const el = document.querySelector(sel);
          if (!el) return false;
          return new RegExp(pat, "i").test(el.textContent || "");
        },
        selector,
        patternStr,
      ),
    timeoutMs,
    `${selector} matching /${patternStr}/i`,
  );
}

async function clickSelector(wd, selector, timeoutMs = 15_000) {
  await waitForSelector(wd, selector, timeoutMs);
  await wd.execute((sel) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error(`Missing element: ${sel}`);
    el.scrollIntoView({ block: "center", inline: "center" });
    el.click();
  }, selector);
}

async function clickButton(wd, textPattern, { exact = false, rootSelector = null, timeoutMs = 20_000 } = {}) {
  const pat = textPattern instanceof RegExp ? textPattern.source : textPattern;
  const flags = textPattern instanceof RegExp ? textPattern.flags : exact ? "" : "i";
  try {
    await waitUntil(
      () =>
        wd.execute(
          (pattern, flagStr, ex, rootSel) => {
            const root = rootSel ? document.querySelector(rootSel) : document;
            if (!root) return false;
            const els = Array.from(root.querySelectorAll('button, [role="button"], [role="tab"]'));
            const rx = ex ? null : new RegExp(pattern, flagStr);
            for (const el of els) {
              const st = getComputedStyle(el);
              if (st.display === "none" || st.visibility === "hidden" || el.disabled) continue;
              const rect = el.getBoundingClientRect();
              if (rect.width === 0 && rect.height === 0) continue;
              const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
              const aria = (el.getAttribute("aria-label") || "").trim();
              const matched = ex ? txt === pattern || aria === pattern : rx.test(txt) || rx.test(aria);
              if (matched) {
                el.scrollIntoView({ block: "center", inline: "center" });
                el.click();
                return true;
              }
            }
            return false;
          },
          pat,
          flags,
          exact,
          rootSelector,
        ),
      timeoutMs,
      `button "${pat}"`,
    );
  } catch (err) {
    let diag = "";
    try {
      const diagTimeoutMs = 3_000;
      const diagFn = (pattern, flagStr, ex, rootSel) => {
        const root = rootSel ? document.querySelector(rootSel) : document;
        const rx = ex ? null : new RegExp(pattern, flagStr);
        const matches = [];
        if (root) {
          for (const el of root.querySelectorAll('button, [role="button"], [role="tab"]')) {
            const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
            const aria = (el.getAttribute("aria-label") || "").trim();
            if (ex ? txt === pattern || aria === pattern : rx.test(txt) || rx.test(aria)) {
              const st = getComputedStyle(el);
              const r = el.getBoundingClientRect();
              matches.push({
                txt,
                disabled: Boolean(el.disabled),
                display: st.display,
                visibility: st.visibility,
                w: Math.round(r.width),
                h: Math.round(r.height),
              });
            }
          }
        }
        const pagesEl = document.querySelector(".cz-file-pages");
        return {
          url: location.pathname + location.search,
          pagesText: pagesEl ? (pagesEl.textContent || "").trim() : null,
          matches,
          errors: Array.isArray(window.__czErrors) ? window.__czErrors.slice(-5) : [],
        };
      };
      const info = await (typeof wd.executeWithTimeout === "function"
        ? wd.executeWithTimeout(diagTimeoutMs, diagFn, pat, flags, exact, rootSelector)
        : wd.execute(diagFn, pat, flags, exact, rootSelector));
      diag = ` [diag=${JSON.stringify(info)}]`;
    } catch {
      /* ignore diagnostic probe errors */
    }
    throw new Error(`${err instanceof Error ? err.message : String(err)}${diag}`, { cause: err });
  }
}

async function fillInput(wd, selector, value, { dispatchChange = false } = {}) {
  await waitForSelector(wd, selector, 15_000);
  await wd.execute(
    (sel, val, doChange) => {
      const el = document.querySelector(sel);
      if (!el) throw new Error(`Missing input ${sel}`);
      el.focus();
      const proto =
        el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLSelectElement.prototype.isPrototypeOf(el)
            ? HTMLSelectElement.prototype
            : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, "value");
      if (desc && desc.set) desc.set.call(el, val);
      else el.value = val;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      if (doChange || el.tagName === "SELECT") {
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
    },
    selector,
    value,
    dispatchChange,
  );
}

async function stageFiles(wd, selector, fileSpecs) {
  await waitForAttached(wd, selector, 15_000);

  const payload = fileSpecs.map((f) => ({
    name: f.name,
    type: f.type,
    base64: Buffer.isBuffer(f.data) ? f.data.toString("base64") : Buffer.from(f.data).toString("base64"),
  }));

  await wd.execute((sel, items) => {
    const input = document.querySelector(sel);
    if (!input) throw new Error(`File input disappeared: ${sel}`);
    const dt = new DataTransfer();
    for (const item of items) {
      const bin = atob(item.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new File([bytes], item.name, { type: item.type }));
    }
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, selector, payload);
}

async function waitForCardsDone(wd, count, timeoutMs = CDN_TIMEOUT) {
  await waitForCount(wd, "#file-list .file-card", count, 20_000);
  await waitUntil(
    () =>
      wd.execute((expected) => {
        const errEl = document.querySelector("#file-list .cz-card-error-msg");
        if (errEl && errEl.textContent?.trim()) {
          throw new Error(`Card error: ${errEl.textContent.trim()}`);
        }
        return document.querySelectorAll("#file-list .file-card.is-done").length === expected;
      }, count),
    timeoutMs,
    `${count} finished card(s)`,
  );
}

async function triggerAndReadDownload(wd, clickFn, timeoutMs = 45_000) {
  await wd.clearDownloads();
  await clickFn();
  return wd.readLastDownload(timeoutMs);
}

async function generateBrowserImageFixtures(wd, fallbackPng, fallbackJpg, target) {
  const probe = await wd.executeAsync(async () => {
    const diag = {
      ctxOk: false,
      toBlobType: null,
      toDataUrlPrefix: null,
      offscreenBlobType: null,
      error: null,
    };
    const blobToBase64 = async (blob) => {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      return btoa(bin);
    };
    const paint = (ctx) => {
      const grad = ctx.createLinearGradient(0, 0, 160, 120);
      grad.addColorStop(0, "#0b6e4f");
      grad.addColorStop(1, "#e0b100");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 160, 120);
      ctx.fillStyle = "#111";
      ctx.font = "bold 20px sans-serif";
      ctx.fillText("CompressZ", 12, 36);
    };
    const c = document.createElement("canvas");
    c.width = 160;
    c.height = 120;
    c.style.cssText = "position:fixed;left:-9999px;top:0;pointer-events:none;";
    document.body?.appendChild(c);
    try {
      const ctx = c.getContext("2d");
      diag.ctxOk = Boolean(ctx);
      if (ctx) {
        paint(ctx);
        await new Promise((r) => requestAnimationFrame(() => r()));
        const blob = await new Promise((resolve) => {
          try {
            c.toBlob((b) => resolve(b), "image/jpeg", 0.9);
          } catch {
            resolve(null);
          }
        });
        if (blob) {
          diag.toBlobType = blob.type;
          if (blob.type === "image/jpeg" && blob.size > 0) {
            return { base64: await blobToBase64(blob), method: "canvas.toBlob", diag };
          }
        }
        const url = c.toDataURL("image/jpeg", 0.9);
        diag.toDataUrlPrefix = typeof url === "string" ? url.slice(0, 32) : String(url);
        if (typeof url === "string" && url.startsWith("data:image/jpeg;base64,")) {
          return { base64: url.slice("data:image/jpeg;base64,".length), method: "canvas.toDataURL", diag };
        }
      }
      if (typeof OffscreenCanvas !== "undefined") {
        const oc = new OffscreenCanvas(160, 120);
        const octx = oc.getContext("2d");
        if (octx) {
          paint(octx);
          const ob = await oc.convertToBlob({ type: "image/jpeg", quality: 0.9 });
          diag.offscreenBlobType = ob?.type ?? null;
          if (ob && ob.type === "image/jpeg" && ob.size > 0) {
            return { base64: await blobToBase64(ob), method: "OffscreenCanvas.convertToBlob", diag };
          }
        }
      }
      return { base64: null, method: null, diag };
    } catch (err) {
      diag.error = err && err.message ? err.message : String(err);
      return { base64: null, method: null, diag };
    } finally {
      c.remove();
    }
  });

  if (probe?.base64) {
    const jpg = Buffer.from(probe.base64, "base64");
    if (jpg[0] === 0xff && jpg[1] === 0xd8) {
      console.log(`[safari:${target}] Browser JPEG fixture exported via ${probe.method} (${jpg.length}B)`);
      return { png: fallbackPng, jpg };
    }
  }
  console.warn(
    `[safari:${target}] Browser JPEG fixture export failed (${JSON.stringify(probe?.diag ?? probe)}); using pure-Node baseline JPEG (${fallbackJpg.length}B)`,
  );
  return {
    png: fallbackPng,
    jpg: fallbackJpg,
  };
}

function assertZeroErrors(errors, contextLabel) {
  if (errors.length > 0) {
    throw new Error(`Uncaught page errors during ${contextLabel}: ${errors.join(" | ")}`);
  }
}

async function assertNoHorizontalOverflow(wd, baseUrl, path, readySel, label) {
  await wd.goto(`${baseUrl}${path}`);
  await waitForSelector(wd, readySel, 15_000);
  const overflow = await wd.execute(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert(overflow <= 1, `${label} overflow on ${path}: ${overflow}px`);
}

async function compressAndDownload(
  wd,
  baseUrl,
  route,
  files,
  { beforeStage = null, timeoutMs = CDN_TIMEOUT, downloadSelector = 'button[aria-label="Download"]' } = {},
) {
  await wd.goto(`${baseUrl}${route}`);
  if (beforeStage) await beforeStage();
  await stageFiles(wd, "#dz-mount input[type='file']", files);
  await clickButton(wd, "Compress all", { exact: true });
  await waitForCardsDone(wd, files.length, timeoutMs);
  return triggerAndReadDownload(wd, () => clickSelector(wd, downloadSelector));
}

async function convertAndDownload(wd, baseUrl, categoryPattern, files, { subFormatLabel = null } = {}) {
  await wd.goto(`${baseUrl}/convert`);
  await clickButton(wd, categoryPattern, { rootSelector: ".cz-cat-segmented" });
  if (subFormatLabel) {
    await clickButton(wd, subFormatLabel, {
      exact: true,
      rootSelector: '#convert-workspace-target [aria-label="Target format"]',
    });
  }
  await stageFiles(wd, "#dz-mount input[type='file']", files);
  await clickButton(wd, "Convert All", { exact: true });
  return triggerAndReadDownload(
    wd,
    () => clickSelector(wd, 'button[title="Download converted file"]', CDN_TIMEOUT),
    CDN_TIMEOUT,
  );
}

async function runSafariPlatformAudit(ctx) {
  const { wd, baseUrl, target, screenshotDir } = ctx;
  await wd.goto(`${baseUrl}/`);
  await waitForSelector(wd, "#page-view .cz-workbench");

  const caps = await wd.executeAsync(async () => {
    const html = document.documentElement;
    let webgl2 = false;
    let webgl2ReadPixelsOk = false;
    let renderer = null;
    try {
      const c = document.createElement("canvas");
      c.width = 4;
      c.height = 4;
      const gl = c.getContext("webgl2");
      if (gl) {
        webgl2 = true;
        const ext = gl.getExtension("WEBGL_debug_renderer_info");
        renderer = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : null;
        try {
          gl.clearColor(0.04, 0.43, 0.31, 1.0);
          gl.clear(gl.COLOR_BUFFER_BIT);
          const px = new Uint8Array(4);
          gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
          webgl2ReadPixelsOk = px[1] > 50 && px[3] === 255;
        } catch {
          webgl2ReadPixelsOk = false;
        }
        gl.getExtension("WEBGL_lose_context")?.loseContext();
      }
    } catch {
      webgl2 = false;
    }

    let canvas2d = false;
    let getImageDataOk = false;
    let getImageDataError = null;
    let pngDataUrlOk = false;
    let webpCanvasEncode = false;
    let jpegDataUrlPrefix = null;
    let jpegToBlobOk = false;
    let toBlobError = null;
    let offscreenJpegBlobOk = false;
    let offscreenError = null;
    let willReadFrequentlyOk = false;
    let attachedDomOk = false;
    try {
      const c = document.createElement("canvas");
      c.width = 16;
      c.height = 16;
      const ctx = c.getContext("2d");
      canvas2d = Boolean(ctx);
      if (ctx) {
        ctx.fillStyle = "#0b6e4f";
        ctx.fillRect(0, 0, 16, 16);
        try {
          const px = ctx.getImageData(0, 0, 4, 4).data;
          getImageDataOk = px[1] > 50 && px[3] === 255;
        } catch (err) {
          getImageDataOk = false;
          getImageDataError = err && err.message ? err.message : String(err);
        }
      }
      pngDataUrlOk = c.toDataURL("image/png").startsWith("data:image/png");
      webpCanvasEncode = c.toDataURL("image/webp").startsWith("data:image/webp");
      jpegDataUrlPrefix = c.toDataURL("image/jpeg", 0.9).slice(0, 32);
      const jBlob = await new Promise((r) => {
        try {
          c.toBlob((b) => r(b), "image/jpeg", 0.9);
        } catch (err) {
          toBlobError = err && err.message ? err.message : String(err);
          r(null);
        }
      });
      jpegToBlobOk = Boolean(jBlob && jBlob.type === "image/jpeg" && jBlob.size > 0);
    } catch (err) {
      webpCanvasEncode = false;
      if (!toBlobError) toBlobError = err && err.message ? err.message : String(err);
    }
    try {
      const wc = document.createElement("canvas");
      wc.width = 16;
      wc.height = 16;
      const wctx = wc.getContext("2d", { willReadFrequently: true });
      if (wctx) {
        wctx.fillStyle = "#0b6e4f";
        wctx.fillRect(0, 0, 16, 16);
        const wpx = wctx.getImageData(0, 0, 4, 4).data;
        const wBlob = await new Promise((r) => wc.toBlob((b) => r(b), "image/jpeg", 0.9));
        willReadFrequentlyOk = wpx[1] > 50 && wpx[3] === 255 && Boolean(wBlob && wBlob.size > 0);
      }
    } catch {
      willReadFrequentlyOk = false;
    }
    try {
      const ac = document.createElement("canvas");
      ac.width = 16;
      ac.height = 16;
      ac.style.cssText = "position:fixed;left:-9999px;top:0;pointer-events:none;";
      document.body?.appendChild(ac);
      try {
        const actx = ac.getContext("2d");
        if (actx) {
          actx.fillStyle = "#0b6e4f";
          actx.fillRect(0, 0, 16, 16);
          await new Promise((r) => requestAnimationFrame(() => r()));
          const apx = actx.getImageData(0, 0, 4, 4).data;
          const aBlob = await new Promise((r) => ac.toBlob((b) => r(b), "image/jpeg", 0.9));
          attachedDomOk = apx[1] > 50 && apx[3] === 255 && Boolean(aBlob && aBlob.size > 0);
        }
      } finally {
        ac.remove();
      }
    } catch {
      attachedDomOk = false;
    }
    try {
      if (typeof OffscreenCanvas !== "undefined") {
        const oc = new OffscreenCanvas(16, 16);
        const octx = oc.getContext("2d");
        if (octx) {
          octx.fillStyle = "#0b6e4f";
          octx.fillRect(0, 0, 16, 16);
          const ob = await oc.convertToBlob({ type: "image/jpeg", quality: 0.9 });
          offscreenJpegBlobOk = Boolean(ob && ob.type === "image/jpeg" && ob.size > 0);
        }
      }
    } catch (err) {
      offscreenJpegBlobOk = false;
      offscreenError = err && err.message ? err.message : String(err);
    }

    let wasmSimd = false;
    try {
      const simd = new Uint8Array([
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
        0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
        0x03, 0x02, 0x01, 0x00, 0x0a, 0x16, 0x01, 0x14, 0x00, 0xfd, 0x0c,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x0b,
      ]);
      wasmSimd = WebAssembly.validate(simd);
    } catch {
      wasmSimd = false;
    }

    return {
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      maxTouchPoints: navigator.maxTouchPoints,
      cores: navigator.hardwareConcurrency || 0,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio,
      browserProfile: html.dataset.browserProfile,
      browserEngine: html.dataset.browserEngine,
      deviceForm: html.dataset.deviceForm,
      crossOriginIsolated: Boolean(window.crossOriginIsolated),
      canvas2d,
      getImageDataOk,
      getImageDataError,
      pngDataUrlOk,
      jpegDataUrlPrefix,
      jpegToBlobOk,
      toBlobError,
      offscreenJpegBlobOk,
      offscreenError,
      willReadFrequentlyOk,
      attachedDomOk,
      webgl2,
      webgl2ReadPixelsOk,
      gpuRenderer: renderer,
      webgpu: "gpu" in navigator,
      offscreenCanvas: typeof OffscreenCanvas !== "undefined",
      webCodecs: typeof VideoEncoder !== "undefined" && typeof VideoDecoder !== "undefined",
      webpCanvasEncode,
      wasmSimd,
      mediaRecorderMp4:
        typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported("video/mp4"),
      mediaRecorderWebm:
        typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported("video/webm"),
    };
  });

  const safeCaps = sanitizeCapabilities(caps);
  writeFileSync(join(screenshotDir, `capabilities-${target}.json`), JSON.stringify(safeCaps, null, 2));
  console.log(
    `[safari:${target}] profile=${caps.browserProfile} engine=${caps.browserEngine} form=${caps.deviceForm} viewport=${caps.innerWidth}x${caps.innerHeight} canvas2d=${caps.canvas2d} imgData=${caps.getImageDataOk} png=${caps.pngDataUrlOk} jpegBlob=${caps.jpegToBlobOk} offscreenJpeg=${caps.offscreenJpegBlobOk} willRead=${caps.willReadFrequentlyOk} attached=${caps.attachedDomOk} webp=${caps.webpCanvasEncode} webgl2=${caps.webgl2}(read=${caps.webgl2ReadPixelsOk}) gpu=${caps.gpuRenderer} webcodecs=${caps.webCodecs} simd=${caps.wasmSimd}`,
  );

  const expectedProfile = target === "desktop" ? "webkit-desktop" : "webkit-mobile";
  const expectedForm = target === "desktop" ? "desktop" : "mobile";
  assert(caps.browserProfile === expectedProfile, `expected profile ${expectedProfile}, got ${caps.browserProfile}`);
  assert(caps.browserEngine === "webkit", `expected engine webkit, got ${caps.browserEngine}`);
  assert(caps.deviceForm === expectedForm, `expected deviceForm ${expectedForm}, got ${caps.deviceForm}`);

  // Capture the failure artifact before the preflight can abort the run.
  await wd.screenshot(join(screenshotDir, `home-${target}.png`));

  // Canvas preflight. Every canvas-based tool in the app needs 2D pixel
  // readback (the SSIM guard's getImageData + PNG export). Separate that from
  // JPEG toBlob support so readback-dependent checks (like PNG / AVIF WASM)
  // still run when getImageData + PNG work, while JPEG-encoding checks skip
  // or fail specifically when jpegToBlobOk is false.
  const readbackBroken = !caps.canvas2d || !caps.getImageDataOk || !caps.pngDataUrlOk;
  const jpegEncodeBroken = !caps.jpegToBlobOk;

  if (readbackBroken || jpegEncodeBroken) {
    const diagSummary =
      `Environment canvas capability deficit: ` +
      `canvas2d=${caps.canvas2d} getImageData=${caps.getImageDataOk} ` +
      `pngToDataURL=${caps.pngDataUrlOk} jpegToBlob=${caps.jpegToBlobOk} ` +
      `offscreenJpeg=${caps.offscreenJpegBlobOk} willReadFrequently=${caps.willReadFrequentlyOk} ` +
      `attachedDom=${caps.attachedDomOk} webgl2ReadPixels=${caps.webgl2ReadPixelsOk}. ` +
      `Full dump: capabilities-${target}.json`;

    if (readbackBroken) {
      if (ctx.allowVmCanvasSkip && target === "desktop" && caps.canvas2d) {
        const msg =
          `${diagSummary} Skipping 2D-canvas-readback checks on hosted desktop VM ` +
          `and continuing non-canvas desktop suites.`;
        console.warn(`[safari:${target}] WARNING: ${msg}`);
        if (process.env.GITHUB_ACTIONS === "true") {
          console.log(`::warning title=Hosted macOS VM Safari 2D Canvas Defect::${msg}`);
        }
        return { checks: 1, caps, canvasReadbackBroken: true, jpegEncodeBroken };
      }
      throw new Error(
        `${diagSummary} A plain detached 16x16 canvas cannot yield pixels in this browser session, ` +
          `so canvas readback would fail; this is a runtime/browser defect, not a CompressZ regression.`,
      );
    }

    if (ctx.allowVmCanvasSkip && target === "desktop") {
      const msg =
        `${diagSummary} Skipping JPEG toBlob checks on hosted desktop VM while keeping readback-dependent checks active.`;
      console.warn(`[safari:${target}] WARNING: ${msg}`);
      if (process.env.GITHUB_ACTIONS === "true") {
        console.log(`::warning title=Hosted macOS VM Safari JPEG toBlob Defect::${msg}`);
      }
    }
    return { checks: 1, caps, canvasReadbackBroken: false, jpegEncodeBroken: true };
  }

  return { checks: 1, caps, canvasReadbackBroken: false, jpegEncodeBroken: false };
}

async function selectSettingsSection(wd, label) {
  const backVisible = await wd.execute(() => {
    const btn = document.querySelector("#settings-back-btn");
    if (!btn) return false;
    const st = getComputedStyle(btn);
    return st.display !== "none" && st.visibility !== "hidden";
  });
  if (backVisible) {
    await clickSelector(wd, "#settings-back-btn");
    await waitForSelector(wd, "#settings-nav");
  }
  await clickButton(wd, label, { exact: true, rootSelector: "#settings-nav" });
}

async function runSmokeSuite(ctx) {
  const { wd, baseUrl, target, suite, screenshotDir } = ctx;
  let checks = 0;

  const desktopRoutes = [
    ["/", "#page-view .cz-workbench"],
    ["/compress/images", "#page-view .tool-wrap"],
    ["/compress/pdf", "#page-view .tool-wrap"],
    ["/compress/merge-pdf", "#page-view .tool-wrap"],
    ["/compress/images-to-pdf", "#page-view .tool-wrap"],
    ["/compress/video", "#page-view .tool-wrap"],
    ["/compress/audio", "#page-view .tool-wrap"],
    ["/compress/gif", "#page-view .tool-wrap"],
    ["/compress/ocr", "#page-view .tool-wrap"],
    ["/convert", "#page-view .tool-wrap"],
    ["/convert/pdf-markdown", "#page-view .tool-wrap"],
    ["/tools/archives", "#page-view .tool-wrap"],
    ["/tools/vault", "#page-view .tool-wrap"],
    ["/pdf/split", "#page-view .cz-pdf-suite-page"],
    ["/pdf/remove-pages", "#page-view .cz-pdf-suite-page"],
    ["/pdf/page-numbers", "#page-view .cz-pdf-suite-page"],
    ["/pdf/nup", "#page-view .cz-pdf-suite-page"],
    ["/pdf/metadata", "#page-view .cz-pdf-suite-page"],
    ["/about", "#page-view .page-enter"],
    ["/docs", "#page-view .page-enter"],
    ["/privacy", "#page-view .page-enter"],
  ];

  const compactRoutes = [
    ["/", "#page-view .cz-workbench"],
    ["/compress/images", "#page-view .tool-wrap"],
    ["/compress/pdf", "#page-view .tool-wrap"],
    ["/convert", "#page-view .tool-wrap"],
    ["/pdf/split", "#page-view .cz-pdf-suite-page"],
    ["/tools/archives", "#page-view .tool-wrap"],
    ["/tools/vault", "#page-view .tool-wrap"],
    ["/privacy", "#page-view .page-enter"],
  ];

  const routesToVisit = suite === "full" && target === "desktop" ? desktopRoutes : compactRoutes;
  for (const [path, readySel] of routesToVisit) {
    await assertNoHorizontalOverflow(wd, baseUrl, path, readySel, `Horizontal (${target})`);
    assertZeroErrors(await wd.collectPageErrors(), `route ${path}`);
    checks++;
  }

  // Theme toggle & reload persistence
  await wd.goto(`${baseUrl}/`);
  await waitForSelector(wd, "#theme-btn");
  const themeBefore = await wd.execute(() => document.documentElement.getAttribute("data-theme"));
  await clickSelector(wd, "#theme-btn");
  const themeAfter = await wd.execute(() => document.documentElement.getAttribute("data-theme"));
  assert(themeAfter !== themeBefore, "Theme toggle did not change data-theme");
  await wd.reload();
  await waitForSelector(wd, "#page-view .cz-workbench");
  assert(
    (await wd.execute(() => document.documentElement.getAttribute("data-theme"))) === themeAfter,
    "Theme preference did not persist across reload",
  );
  checks++;

  // Home search + navigation + tabbar state
  await fillInput(wd, "#wb-search", "ocr");
  await waitForCount(wd, "#wb-all .cz-wb-all__card:not([hidden])", 1, 5_000);
  await wd.execute(() => {
    const input = document.querySelector("#wb-search");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await waitUntil(() => wd.execute(() => location.pathname === "/compress/ocr"), 10_000, "/compress/ocr nav");
  checks++;

  // Settings sections + Diagnostics + Destructive reset
  await clickSelector(wd, "#settings-btn");
  await waitForSelector(wd, "#settings-dialog");
  await selectSettingsSection(wd, "Diagnostics");
  await waitForText(wd, "#settings-panel", "Image path");
  await selectSettingsSection(wd, "General");
  await clickButton(wd, "Reset all settings", { exact: true, rootSelector: "#settings-panel" });
  await clickButton(wd, "Confirm reset — click again", { exact: true, rootSelector: "#settings-panel" });
  await waitForText(wd, "#toast", "All settings reset to defaults");
  await wd.execute(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  checks++;

  // Responsive check: Desktop Safari also verifies tablet window resize (834x1194)
  if (target === "desktop") {
    await wd.setWindowRect(834, 1194);
    for (const path of ["/", "/compress/images", "/compress/pdf", "/pdf/studio", "/convert"]) {
      await assertNoHorizontalOverflow(wd, baseUrl, path, "#page-view > *", "Tablet-resized Safari");
    }
    await wd.screenshot(join(screenshotDir, "tablet-window-safari.png"));
    await wd.setWindowRect(1280, 820);
    checks++;
  }

  // Mobile / Tablet specific header navigation + quick grid layout
  if (target === "mobile") {
    await wd.goto(`${baseUrl}/`);
    await waitForCount(wd, ".cz-mobile-dock", 0);
    await waitForSelector(wd, "#tools-btn");
    await waitForSelector(wd, "#settings-btn");
    await waitForSelector(wd, "#tabbar");
    await waitForSelector(wd, "#page-view .cz-wb-quick");
    const cols = await wd.execute(
      () => getComputedStyle(document.querySelector("#page-view .cz-wb-quick")).gridTemplateColumns.split(" ").length,
    );
    assert(cols === 2, `Expected 2-column quick grid on mobile, got ${cols}`);
    checks++;
  }

  return checks;
}

function skipCanvasCheck(ctx, label) {
  ctx.skippedCanvasChecks.push(label);
  console.log(`[safari:${ctx.target}] Skipping "${label}" (2D canvas readback unavailable in VM)`);
}

async function runCoreToolsSuite(ctx) {
  const { wd, baseUrl, fixtures, suite } = ctx;
  let checks = 0;

  if (ctx.canvasReadbackBroken) {
    skipCanvasCheck(ctx, "Images WebP/JPEG compression");
    skipCanvasCheck(ctx, "Images batch ZIP (4 files)");
  } else {
    // 1. Images: WebP compression (or honest JPEG fallback if runner lacks WebP canvas encode) + byte verification
    const needsJpegFallback = ctx.capabilities?.webpCanvasEncode === false;
    let wasmJpegAvailable = true;
    if (needsJpegFallback && ctx.jpegEncodeBroken) {
      wasmJpegAvailable = await wd.executeAsync(async () => {
        try {
          const mod = await import("https://esm.sh/@jsquash/jpeg@1.6.0");
          return typeof mod?.encode === "function";
        } catch {
          return false;
        }
      });
    }

    if (needsJpegFallback && ctx.jpegEncodeBroken && !wasmJpegAvailable) {
      if (ctx.allowVmCanvasSkip && ctx.target === "desktop") {
        skipCanvasCheck(ctx, "Images JPEG fallback compression (jpegToBlob=false, WASM JPEG unavailable)");
      } else {
        throw new Error(
          "Safari lacks WebP canvas encode, JPEG toBlob (jpegToBlob=false), and WASM JPEG fallback; image compression cannot produce a fallback file in this session",
        );
      }
    } else {
      const webpDl = await compressAndDownload(wd, baseUrl, "/compress/images", [
        { name: "photo-a.png", type: "image/png", data: fixtures.pngPhoto },
        { name: "photo-b.jpg", type: "image/jpeg", data: fixtures.jpgPhoto },
      ]);
      if (!needsJpegFallback) {
        assert(webpDl.filename.endsWith("-compressed.webp"), `Unexpected filename: ${webpDl.filename}`);
        assert(webpDl.bytes.subarray(0, 4).toString("latin1") === "RIFF", "Expected RIFF header");
        assert(webpDl.bytes.subarray(8, 12).toString("latin1") === "WEBP", "Expected WEBP header");
      } else {
        assert(webpDl.filename.endsWith("-compressed.jpg"), `Unexpected fallback filename: ${webpDl.filename}`);
        assert(webpDl.bytes[0] === 0xff && webpDl.bytes[1] === 0xd8, "Expected JPEG SOI header");
      }
      checks++;
    }

    // 2. Batch ZIP (4 images) + toast throttling
    if (needsJpegFallback && ctx.jpegEncodeBroken && !wasmJpegAvailable) {
      if (ctx.allowVmCanvasSkip && ctx.target === "desktop") {
        skipCanvasCheck(ctx, "Images batch ZIP (4 files, jpegToBlob=false, WASM JPEG unavailable)");
      }
    } else {
      await wd.goto(`${baseUrl}/compress/images`);
      await stageFiles(wd, "#dz-mount input[type='file']", [
        { name: "photo.png", type: "image/png", data: fixtures.pngPhoto },
        { name: "photo.jpg", type: "image/jpeg", data: fixtures.jpgPhoto },
        { name: "clip-1.png", type: "image/png", data: fixtures.pngPhoto },
        { name: "clip-2.jpg", type: "image/jpeg", data: fixtures.jpgPhoto },
      ]);
      await clickButton(wd, "Compress all", { exact: true });
      await waitForText(wd, ".cz-queue-done", "4 ready", CDN_TIMEOUT);
      const toastCount = await wd.execute(() => document.querySelectorAll("#toast .toast-item").length);
      assert(toastCount <= 3, `Toast flooded viewport: ${toastCount} toasts`);
      const zipDl = await triggerAndReadDownload(wd, () => clickSelector(wd, ".cz-queue-toolbar .cz-btn-download-all"));
      assert(zipDl.filename === "images-compressed.zip", `Expected images-compressed.zip, got ${zipDl.filename}`);
      assert(zipDl.bytes.subarray(0, 4).toString("latin1") === "PK\x03\x04", "Expected ZIP magic header");
      checks++;
    }
  }

  // 3. Archives: ZIP creation
  await wd.goto(`${baseUrl}/tools/archives`);
  await stageFiles(wd, "#dz-mount input[type='file']", [
    { name: "hello.txt", type: "text/plain", data: "Hello from Safari Archive test" },
    { name: "notes.md", type: "text/markdown", data: "# CompressZ\nSafari ZIP" },
  ]);
  await clickButton(wd, /Create \.zip Archive/i);
  const archDl = await triggerAndReadDownload(wd, () => clickButton(wd, /Download archive\.zip/i));
  assert(archDl.bytes.subarray(0, 4).toString("latin1") === "PK\x03\x04", "Archive output is not a valid ZIP");
  checks++;

  // 4. Vault: CZ26 Argon2id + AES-256-GCM encrypt & decrypt round-trip
  await wd.goto(`${baseUrl}/tools/vault`);
  await fillInput(wd, "#vault-pw", "correct-horse-battery-staple");
  await fillInput(wd, "#vault-pw2", "correct-horse-battery-staple");
  await stageFiles(wd, "#dz-mount input[type='file']", [
    { name: "secret.txt", type: "text/plain", data: "Top secret local bytes" },
  ]);
  await clickButton(wd, /^Encrypt File$/i);
  const encDl = await triggerAndReadDownload(wd, () => clickButton(wd, /Download secret\.txt\.cz26/i));
  assert(encDl.bytes.length > 84, "Encrypted vault payload too small");

  await clickButton(wd, "Decrypt", { rootSelector: ".cz-vault-mode-bar" });
  await fillInput(wd, "#vault-pw", "correct-horse-battery-staple");
  await stageFiles(wd, "#dz-mount input[type='file']", [
    { name: encDl.filename || "secret.txt.cz26", type: "application/octet-stream", data: encDl.bytes },
  ]);
  await clickButton(wd, /^Decrypt File$/i);
  const decDl = await triggerAndReadDownload(wd, () => clickButton(wd, /^Download secret\.txt$/i));
  assert(decDl.bytes.toString("utf8") === "Top secret local bytes", "Vault decrypt plaintext mismatch");
  checks++;

  // 5. Images: real AVIF WASM encode (full suite)
  if (suite === "full") {
    if (ctx.canvasReadbackBroken) {
      skipCanvasCheck(ctx, "Images AVIF WASM encode");
    } else {
      const avifDl = await compressAndDownload(
        wd,
        baseUrl,
        "/compress/images",
        [{ name: "avif-test.png", type: "image/png", data: fixtures.pngPhoto }],
        { beforeStage: () => fillInput(wd, "#fmt-sel", "image/avif", { dispatchChange: true }) },
      );
      assert(avifDl.filename.endsWith("-compressed.avif"), `Expected AVIF filename, got ${avifDl.filename}`);
      assert(avifDl.bytes.subarray(4, 12).toString("latin1") === "ftypavif", "Expected ftypavif signature");
      checks++;
    }
  }

  return checks;
}

async function runPdfSuite(ctx) {
  const { wd, baseUrl, fixtures, target, suite } = ctx;
  let checks = 0;

  // 1. Compress PDF
  const pdfDl = await compressAndDownload(wd, baseUrl, "/compress/pdf", [
    { name: "sample.pdf", type: "application/pdf", data: fixtures.pdf },
  ]);
  assert(pdfDl.bytes.subarray(0, 4).toString("latin1") === "%PDF", "Compressed PDF missing %PDF header");
  checks++;

  // 2. Merge PDF
  await wd.goto(`${baseUrl}/compress/merge-pdf`);
  await stageFiles(wd, "#dz-mount input[type='file']", [
    { name: "a.pdf", type: "application/pdf", data: fixtures.pdf },
    { name: "b.pdf", type: "application/pdf", data: fixtures.pdfB },
  ]);
  await clickButton(wd, "Merge documents", { exact: true });
  const mergeDl = await triggerAndReadDownload(
    wd,
    () => clickButton(wd, "Download Merged PDF", { exact: true, timeoutMs: CDN_TIMEOUT }),
    CDN_TIMEOUT,
  );
  assert(mergeDl.filename === "merged-document.pdf", `Expected merged-document.pdf, got ${mergeDl.filename}`);
  assert(mergeDl.bytes.subarray(0, 4).toString("latin1") === "%PDF", "Merged PDF invalid");
  checks++;

  // 3. Images -> PDF
  if (ctx.canvasReadbackBroken) {
    skipCanvasCheck(ctx, "Images -> PDF");
  } else {
    await wd.goto(`${baseUrl}/compress/images-to-pdf`);
    await stageFiles(wd, "#dz-mount input[type='file']", [
      { name: "p1.png", type: "image/png", data: fixtures.pngPhoto },
      { name: "p2.jpg", type: "image/jpeg", data: fixtures.jpgPhoto },
    ]);
    await clickButton(wd, "Create PDF", { exact: true });
    const itpDl = await triggerAndReadDownload(
      wd,
      () => clickButton(wd, "Download PDF", { exact: true, timeoutMs: CDN_TIMEOUT }),
      CDN_TIMEOUT,
    );
    assert(itpDl.filename === "compiled-document.pdf", `Expected compiled-document.pdf, got ${itpDl.filename}`);
    assert(itpDl.bytes.subarray(0, 4).toString("latin1") === "%PDF", "Images->PDF output invalid");
    checks++;
  }

  if (suite !== "full") return checks;

  // 4. PDF Suite tools (Split, Watermark, Repair, Page Numbers, N-Up, Metadata)
  const suiteJobs = [
    ["/pdf/split", fixtures.pdf, "Execute PDF Split", /(\.pdf|\.zip)$/],
    ["/pdf/watermark", fixtures.pdf, "Apply Watermark", /-watermarked\.pdf$/],
    ["/pdf/repair", fixtures.truncatedPdf, "Execute Deep Repair", /^repaired-.*\.pdf$/],
    ["/pdf/page-numbers", fixtures.pdf, "Add Page Numbers & Download", /-numbered\.pdf$/],
    ["/pdf/nup", fixtures.twoPagePdf, "Generate 2-Up PDF & Download", /-2up\.pdf$/],
    ["/pdf/metadata", fixtures.pdfWithAuthor, "Strip Document Metadata & Dates (Privacy Mode)", /-sanitized\.pdf$/],
  ];

  // Run full 6-tool matrix on desktop, focused split+repair on simulators to save minutes
  const jobs = target === "desktop" ? suiteJobs : [suiteJobs[0], suiteJobs[2]];
  for (const [route, pdfData, btnLabel, nameRx] of jobs) {
    await wd.goto(`${baseUrl}${route}`);
    await stageFiles(wd, "#dz-mount input[type='file']", [
      { name: "doc.pdf", type: "application/pdf", data: pdfData },
    ]);
    await waitForSelector(wd, ".cz-suite-file-bar", CDN_TIMEOUT);
    const dl = await triggerAndReadDownload(
      wd,
      () => clickButton(wd, btnLabel, { exact: true, timeoutMs: CDN_TIMEOUT }),
      CDN_TIMEOUT,
    );
    assert(nameRx.test(dl.filename), `${route}: unexpected filename "${dl.filename}"`);
    assert(dl.bytes.length > 100, `${route}: empty output`);
    if (route === "/pdf/metadata") {
      assert(!dl.bytes.toString("latin1").includes("ConfidentialAuthorXYZ"), "Metadata author was not stripped");
    }
    checks++;
  }

  // 5. Remove Pages (28-page lazy scroll on desktop; 3-page removal everywhere)
  await wd.goto(`${baseUrl}/pdf/remove-pages`);
  await stageFiles(wd, "#dz-mount input[type='file']", [
    { name: "three.pdf", type: "application/pdf", data: fixtures.threePagePdf },
  ]);
  await waitForCount(wd, ".cz-remove-card", 3, CDN_TIMEOUT);
  await wd.execute(() => document.querySelectorAll(".cz-remove-card")[1].click());
  const remDl = await triggerAndReadDownload(
    wd,
    () => clickButton(wd, "Remove 1 Page & Download PDF", { exact: true, timeoutMs: CDN_TIMEOUT }),
    CDN_TIMEOUT,
  );
  assert(remDl.bytes.subarray(0, 4).toString("latin1") === "%PDF", "Remove pages PDF invalid");
  assert(/-pages-removed\.pdf$/.test(remDl.filename), `Unexpected Remove Pages filename: ${remDl.filename}`);
  const remPdfText = extractPdfStreamText(remDl.bytes);
  assert(
    /\/Count\s+2\b/.test(remPdfText) && !/\/Count\s+3\b/.test(remPdfText),
    "Remove pages PDF must contain exactly 2 pages",
  );
  const remPageTexts = extractPdfPageTexts(remDl.bytes);
  assert(
    remPageTexts.length === 2,
    `Remove pages PDF page tree must have 2 pages, got ${remPageTexts.length}`,
  );
  assert(remPageTexts[0].includes("Keep Alpha Page 1"), "Remove pages output page 1 missing 'Keep Alpha Page 1'");
  assert(remPageTexts[1].includes("Keep Omega Page 3"), "Remove pages output page 2 missing 'Keep Omega Page 3'");
  assert(!remPdfText.includes("Delete Secret Page 2"), "Remove pages PDF still contains removed page 2");
  checks++;

  // 6. PDF Studio page render + pending text annotation clear
  await wd.goto(`${baseUrl}/pdf/studio`);
  await stageFiles(wd, "#dz-mount input[type='file']", [
    { name: "two.pdf", type: "application/pdf", data: fixtures.twoPagePdf },
  ]);
  await waitForSelector(wd, '.cz-overlay-ann-canvas[data-rendered-page="1"]', CDN_TIMEOUT);
  checks++;

  return checks;
}

async function runConversionsAndOcrSuite(ctx) {
  const { wd, baseUrl, fixtures, target, suite } = ctx;
  let checks = 0;

  // 1. Convert: Image -> WebP + unsupported file guard + profile reload
  if (ctx.canvasReadbackBroken) {
    skipCanvasCheck(ctx, "Convert Image -> WebP/JPEG");
  } else {
    const imgDl = await convertAndDownload(wd, baseUrl, /\bImage\b/, [
      { name: "photo.png", type: "image/png", data: fixtures.pngPhoto },
    ]);
    const expectedExt = ctx.capabilities?.webpCanvasEncode !== false ? ".webp" : ".jpg";
    assert(imgDl.filename.endsWith(expectedExt), `Expected ${expectedExt}, got ${imgDl.filename}`);
    checks++;
  }

  // Unsupported format warning
  await wd.goto(`${baseUrl}/convert`);
  await stageFiles(wd, "#dz-mount input[type='file']", [
    { name: "bad.unsupportedext", type: "application/octet-stream", data: "arbitrary raw text" },
  ]);
  await waitForText(wd, "#toast", "Unsupported conversion file format");
  checks++;

  if (suite === "full") {
    // DOCX -> TXT
    const docxDl = await convertAndDownload(
      wd,
      baseUrl,
      /\bDOCX\b/,
      [
        {
          name: "sample.docx",
          type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          data: fixtures.docx,
        },
      ],
      { subFormatLabel: "Plain Text" },
    );
    assert(docxDl.bytes.toString("utf8").includes("CompressZ document text"), "DOCX->TXT missing body text");
    checks++;

    // PDF -> PNG (desktop + tablet)
    if (target !== "mobile") {
      if (ctx.canvasReadbackBroken) {
        skipCanvasCheck(ctx, "Convert PDF -> PNG");
      } else {
        const pngDl = await convertAndDownload(wd, baseUrl, /\bPDF to Images\b/, [
          { name: "sample.pdf", type: "application/pdf", data: fixtures.pdf },
        ]);
        assert(pngDl.bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a", "PDF->PNG invalid PNG header");
        checks++;
      }
    }
  }

  // 2. PDF -> Markdown
  await wd.goto(`${baseUrl}/convert/pdf-markdown`);
  await stageFiles(wd, "#dz-mount input[type='file']", [
    { name: "extract.pdf", type: "application/pdf", data: fixtures.markdownPdf },
  ]);
  await clickButton(wd, "Extract Markdown", { exact: true, timeoutMs: CDN_TIMEOUT });
  const mdDl = await triggerAndReadDownload(
    wd,
    () => clickButton(wd, /Download \.md/i, { timeoutMs: CDN_TIMEOUT }),
    CDN_TIMEOUT,
  );
  assert(mdDl.filename.endsWith(".md"), `Expected .md filename, got ${mdDl.filename}`);
  assert(mdDl.bytes.toString("utf8").length > 10, "Extracted Markdown empty");
  checks++;

  // 3. OCR UI staging & handwriting reset
  await wd.goto(`${baseUrl}/compress/ocr?profile=handwriting`);
  await waitUntil(
    () => wd.execute(() => document.querySelector("#ocr-prof")?.value === "handwriting"),
    10_000,
    "OCR handwriting profile",
  );
  await wd.goto(`${baseUrl}/compress/ocr`);
  await stageFiles(wd, "#dz-mount input[type='file']", [
    { name: "scan.png", type: "image/png", data: fixtures.png1x1 },
  ]);
  await waitForSelector(wd, "#ocr-output", 15_000);
  await waitForSelector(wd, "#file-list .file-card", 15_000);
  checks++;

  return checks;
}

async function runMediaSuite(ctx) {
  const { wd, baseUrl, fixtures } = ctx;
  let checks = 0;

  // Audio WAV -> MP3 via FFmpeg.wasm
  const mp3Dl = await compressAndDownload(
    wd,
    baseUrl,
    "/compress/audio",
    [{ name: "tone.wav", type: "audio/wav", data: fixtures.wav }],
    { timeoutMs: FFMPEG_TIMEOUT },
  );
  assert(mp3Dl.filename.endsWith("-compressed.mp3"), `Expected MP3 filename, got ${mp3Dl.filename}`);
  checks++;

  // GIF re-optimize
  const gifDl = await compressAndDownload(
    wd,
    baseUrl,
    "/compress/gif",
    [{ name: "pixel.gif", type: "image/gif", data: fixtures.gif }],
    { timeoutMs: FFMPEG_TIMEOUT },
  );
  assert(gifDl.bytes.subarray(0, 4).toString("latin1") === "GIF8", "Expected GIF8 header");
  checks++;

  return checks;
}

export async function runAllSafariSuites({
  wd,
  baseUrl,
  target,
  suite,
  includeMedia,
  allowVmCanvasSkip = false,
  fixtures,
  screenshotDir,
}) {
  const ctx = {
    wd,
    baseUrl,
    target,
    suite,
    includeMedia,
    allowVmCanvasSkip,
    fixtures,
    screenshotDir,
    capabilities: null,
    canvasReadbackBroken: false,
    jpegEncodeBroken: false,
    skippedCanvasChecks: [],
  };

  let passed = 0;
  const audit = await runSafariPlatformAudit(ctx);
  passed += audit.checks;
  ctx.capabilities = audit.caps;
  ctx.canvasReadbackBroken = Boolean(audit.canvasReadbackBroken);
  ctx.jpegEncodeBroken = Boolean(audit.jpegEncodeBroken);

  const browserImgs = ctx.canvasReadbackBroken
    ? { png: fixtures.pngPhoto, jpg: fixtures.jpgPhoto }
    : await generateBrowserImageFixtures(wd, fixtures.pngPhoto, fixtures.jpgPhoto, target);
  ctx.fixtures = { ...fixtures, pngPhoto: browserImgs.png, jpgPhoto: browserImgs.jpg };

  passed += await runSmokeSuite(ctx);
  passed += await runCoreToolsSuite(ctx);
  passed += await runPdfSuite(ctx);
  passed += await runConversionsAndOcrSuite(ctx);
  if (includeMedia) {
    passed += await runMediaSuite(ctx);
  }

  assertZeroErrors(await wd.collectPageErrors(), `final ${target} check`);
  await wd.screenshot(join(screenshotDir, `final-${target}.png`));
  return {
    passed,
    canvasReadbackBroken: ctx.canvasReadbackBroken,
    skippedCanvasChecks: ctx.skippedCanvasChecks,
  };
}
