/**
 * gpu.ts — Shared GPU-acceleration helpers, single source of truth for
 * canvas creation across every canvas-based engine (Images, PDF, OCR,
 * Convert's PDF⇄Images, Images→PDF). Previously each of those files
 * declared its own local `makeCanvas`/`getCtx` pair — centralised here so
 * there's one implementation to audit and one place the GPU setting hooks
 * into.
 *
 * Browsers don't expose a way to run FFmpeg.wasm's video/audio codecs on
 * the GPU (the wasm build is CPU-only — there is no browser API that hands
 * a WASM module a hardware encoder), so "GPU acceleration" here means two
 * concrete, real things, both feature-detected and both gated by the
 * user's Settings → GPU Acceleration toggle (per engine):
 *
 *   1. `desynchronized: true` on the 2D context — a standard Canvas2D
 *      context attribute that lets the browser hand the canvas's backing
 *      store straight to the compositor instead of round-tripping through
 *      the main-thread paint pipeline. Real, measurable win on any page
 *      that draws to canvas repeatedly (multi-page PDF rasterisation,
 *      OCR page-by-page rendering, per-frame video preview).
 *   2. A WebGL2 texture-draw resize pass for the Image engine (and the
 *      Images→PDF tool, which shares the same downscale step) — the
 *      actual bilinear filtering for large-image downscaling runs on the
 *      GPU instead of the CPU-bound Canvas2D drawImage() scaler.
 *
 * Engines that never touch a canvas (Audio, GIF — both pure FFmpeg.wasm
 * pipelines) have a settings entry for consistency but it's a documented
 * no-op; see settings.ts's GPU_CAPABLE list.
 */
import { getSettings, resolveExecutionProfile, type GpuSettings } from "./settings";
import { hasWebGL2 } from "./webgl";

export { hasWebGL2 };

export function hasOffscreenCanvas(): boolean {
  return typeof OffscreenCanvas !== "undefined";
}

/**
 * True only when a real GPU acceleration path exists (WebGL2). OffscreenCanvas
 * is deliberately NOT counted here: it is an off-main-thread canvas API, not
 * proof of hardware acceleration, and reporting it as "GPU available" was
 * overstating device capability.
 */
export function gpuAvailable(): boolean {
  return hasWebGL2();
}

/**
 * True when at least one canvas path exists. The PDF/OCR/video toggles use a
 * `desynchronized` 2D-context hint, which works without WebGL2; only the
 * image resize path actually needs WebGL2.
 */
export function canvasPathAvailable(): boolean {
  return hasWebGL2() || hasOffscreenCanvas();
}

let _needsWillReadFrequently2D: boolean | null = null;

/**
 * Detect browsers (such as hosted macOS VM Safari) where a default 2D canvas
 * cannot yield pixels back via getImageData/toDataURL while a 2D context
 * created with `{ willReadFrequently: true }` on an HTMLCanvasElement succeeds.
 * Cached once per runtime session.
 */
export function needsWillReadFrequently2D(): boolean {
  if (_needsWillReadFrequently2D !== null) return _needsWillReadFrequently2D;
  if (typeof document === "undefined") {
    _needsWillReadFrequently2D = false;
    return false;
  }
  try {
    const c = document.createElement("canvas");
    c.width = 2;
    c.height = 2;
    const ctx = c.getContext("2d");
    let defaultOk = false;
    if (ctx) {
      ctx.fillStyle = "#0b6e4f";
      ctx.fillRect(0, 0, 2, 2);
      try {
        const px = ctx.getImageData(0, 0, 1, 1).data;
        defaultOk = px[1] > 50 && px[3] === 255;
      } catch {
        defaultOk = false;
      }
    }
    c.width = 0;
    c.height = 0;
    if (defaultOk) {
      _needsWillReadFrequently2D = false;
      return false;
    }
    const wc = document.createElement("canvas");
    wc.width = 2;
    wc.height = 2;
    const wctx = wc.getContext("2d", { willReadFrequently: true });
    let willReadOk = false;
    if (wctx) {
      wctx.fillStyle = "#0b6e4f";
      wctx.fillRect(0, 0, 2, 2);
      try {
        const px = wctx.getImageData(0, 0, 1, 1).data;
        willReadOk = px[1] > 50 && px[3] === 255;
      } catch {
        willReadOk = false;
      }
    }
    wc.width = 0;
    wc.height = 0;
    _needsWillReadFrequently2D = willReadOk;
  } catch {
    _needsWillReadFrequently2D = false;
  }
  return _needsWillReadFrequently2D;
}

export function makeCanvas(
  w: number,
  h: number,
): HTMLCanvasElement | OffscreenCanvas {
  const allowOffscreen =
    typeof document === "undefined" ||
    (resolveExecutionProfile().browserProfile.canvas.useOffscreenCanvas &&
      !needsWillReadFrequently2D());
  if (allowOffscreen && hasOffscreenCanvas()) return new OffscreenCanvas(w, h);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

/**
 * getContext('2d', ...) with the GPU compositing hint applied when the
 * given engine's toggle is on in Settings and the active browser profile
 * benefits from `desynchronized: true`. `engine` must be a key of
 * GpuSettings — pass the tool this canvas belongs to ('images', 'pdf',
 * 'ocr', 'video'); the two WASM-only engines ('audio', 'gif') never call
 * this because they never create a canvas.
 */
export function get2D(
  c: HTMLCanvasElement | OffscreenCanvas,
  engine: keyof GpuSettings,
  opts: Record<string, unknown> = {},
): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D {
  const gpuOn = getSettings().gpu[engine];
  const useDesync =
    gpuOn &&
    resolveExecutionProfile().browserProfile.canvas.prefer2DDesynchronized &&
    !needsWillReadFrequently2D();
  const baseOpts: Record<string, unknown> = needsWillReadFrequently2D()
    ? { willReadFrequently: true, ...opts }
    : useDesync
      ? { desynchronized: true, ...opts }
      : opts;
  const ctx = (c as any).getContext("2d", baseOpts);
  if (!ctx) throw new Error("Canvas 2D unavailable");
  return ctx;
}

/**
 * GPU-accelerated resize: draws `bitmap` into a WebGL2 texture and renders
 * it to (w × h) with hardware bilinear filtering, then blits the result
 * into a plain 2D canvas so callers can keep using drawImage/toBlob/
 * toDataURL as normal without knowing WebGL was involved.
 *
 * Returns null (never throws) when WebGL2 is unavailable, the setting is
 * off, or the GPU draw fails for any reason — callers always need a
 * Canvas2D fallback ready for that case.
 */
interface CachedWebGLResizer {
  canvas: HTMLCanvasElement | OffscreenCanvas;
  gl: WebGL2RenderingContext;
  prog: WebGLProgram;
  buf: WebGLBuffer;
  tex: WebGLTexture;
  maxTex: number;
}

let _cachedResizer: CachedWebGLResizer | null = null;

function disposeCachedResizer(): void {
  if (!_cachedResizer) return;
  const { canvas, gl, prog, buf, tex } = _cachedResizer;
  _cachedResizer = null;
  try {
    gl.deleteTexture(tex);
    gl.deleteBuffer(buf);
    gl.deleteProgram(prog);
  } catch {
    /* ignore GL cleanup errors */
  }
  canvas.width = 0;
  canvas.height = 0;
}

function compileResizerProgram(gl: WebGL2RenderingContext): {
  prog: WebGLProgram;
  buf: WebGLBuffer;
  tex: WebGLTexture;
} {
  const vs = `#version 300 es
    in vec2 pos; out vec2 uv;
    void main() { uv = pos * 0.5 + 0.5; gl_Position = vec4(pos * vec2(1.0, -1.0), 0.0, 1.0); }`;
  const fs = `#version 300 es
    precision mediump float;
    in vec2 uv; uniform sampler2D tex; out vec4 o;
    void main() { o = texture(tex, uv); }`;

  const shaders: WebGLShader[] = [];
  const prog = gl.createProgram();
  if (!prog) throw new Error("Failed to create WebGL2 program");
  try {
    for (const [type, src] of [
      [gl.VERTEX_SHADER, vs],
      [gl.FRAGMENT_SHADER, fs],
    ] as const) {
      const sh = gl.createShader(type);
      if (!sh) throw new Error("Failed to create WebGL2 shader");
      shaders.push(sh);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(sh) ?? "shader compile failed");
      }
      gl.attachShader(prog, sh);
    }
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(prog) ?? "program link failed");
    }
  } finally {
    for (const sh of shaders) gl.deleteShader(sh);
  }

  const buf = gl.createBuffer();
  const tex = gl.createTexture();
  if (!buf || !tex) {
    if (buf) gl.deleteBuffer(buf);
    if (tex) gl.deleteTexture(tex);
    gl.deleteProgram(prog);
    throw new Error("Failed to allocate WebGL2 buffers");
  }

  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    gl.STATIC_DRAW,
  );
  const loc = gl.getAttribLocation(prog, "pos");
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  return { prog, buf, tex };
}

export function resizeViaWebGL(
  bitmap: ImageBitmap,
  w: number,
  h: number,
  engine: keyof GpuSettings = "images",
  bg?: string,
): OffscreenCanvas | HTMLCanvasElement | null {
  if (!getSettings().gpu[engine] || !hasWebGL2()) return null;

  const releaseAfter =
    resolveExecutionProfile().browserProfile.canvas.releaseWebGLContextAfterResize;

  let out: HTMLCanvasElement | OffscreenCanvas | null = null;
  let ephemeralCanvas: HTMLCanvasElement | OffscreenCanvas | null = null;
  let ephemeralGl: WebGL2RenderingContext | null = null;
  let ephemeralResources: { prog: WebGLProgram; buf: WebGLBuffer; tex: WebGLTexture } | null = null;

  try {
    let glCanvas: HTMLCanvasElement | OffscreenCanvas;
    let gl: WebGL2RenderingContext;
    let prog: WebGLProgram;
    let tex: WebGLTexture;
    let maxTex: number;

    if (!releaseAfter) {
      if (_cachedResizer && _cachedResizer.gl.isContextLost()) {
        disposeCachedResizer();
      }
      if (!_cachedResizer) {
        const canvas = makeCanvas(w, h);
        const ctx = (canvas as any).getContext("webgl2", {
          antialias: false,
          premultipliedAlpha: false,
        }) as WebGL2RenderingContext | null;
        if (!ctx) {
          canvas.width = 0;
          canvas.height = 0;
          return null;
        }
        if (typeof (canvas as HTMLCanvasElement).addEventListener === "function") {
          (canvas as HTMLCanvasElement).addEventListener(
            "webglcontextlost",
            () => disposeCachedResizer(),
            { once: true },
          );
        }
        const compiled = compileResizerProgram(ctx);
        const limit = Number(ctx.getParameter(ctx.MAX_TEXTURE_SIZE)) || 0;
        _cachedResizer = { canvas, gl: ctx, ...compiled, maxTex: limit };
      }
      glCanvas = _cachedResizer.canvas;
      gl = _cachedResizer.gl;
      prog = _cachedResizer.prog;
      tex = _cachedResizer.tex;
      maxTex = _cachedResizer.maxTex;
      if (
        maxTex > 0 &&
        (bitmap.width > maxTex || bitmap.height > maxTex || w > maxTex || h > maxTex)
      ) {
        return null;
      }
      if (glCanvas.width !== w) glCanvas.width = w;
      if (glCanvas.height !== h) glCanvas.height = h;
    } else {
      ephemeralCanvas = makeCanvas(w, h);
      ephemeralGl = (ephemeralCanvas as any).getContext("webgl2", {
        antialias: false,
        premultipliedAlpha: false,
      });
      if (!ephemeralGl) return null;
      maxTex = Number(ephemeralGl.getParameter(ephemeralGl.MAX_TEXTURE_SIZE)) || 0;
      if (
        maxTex > 0 &&
        (bitmap.width > maxTex || bitmap.height > maxTex || w > maxTex || h > maxTex)
      ) {
        return null;
      }
      ephemeralResources = compileResizerProgram(ephemeralGl);
      glCanvas = ephemeralCanvas;
      gl = ephemeralGl;
      prog = ephemeralResources.prog;
      tex = ephemeralResources.tex;
    }

    gl.useProgram(prog);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      bitmap as any,
    );

    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    out = makeCanvas(w, h);
    const ctx2d = (out as any).getContext(
      "2d",
      needsWillReadFrequently2D() ? { willReadFrequently: true } : undefined,
    ) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!ctx2d) {
      out.width = 0;
      out.height = 0;
      out = null;
      return null;
    }
    if (bg) {
      ctx2d.fillStyle = bg;
      ctx2d.fillRect(0, 0, w, h);
    }
    ctx2d.drawImage(glCanvas as any, 0, 0);
    const result = out;
    out = null;
    return result;
  } catch (e) {
    if (!releaseAfter) disposeCachedResizer();
    console.warn("[gpu] WebGL2 resize failed, falling back to Canvas2D:", e);
    return null;
  } finally {
    if (out) {
      out.width = 0;
      out.height = 0;
    }
    if (ephemeralGl) {
      if (ephemeralResources) {
        ephemeralGl.deleteTexture(ephemeralResources.tex);
        ephemeralGl.deleteBuffer(ephemeralResources.buf);
        ephemeralGl.deleteProgram(ephemeralResources.prog);
      }
      try {
        ephemeralGl.getExtension("WEBGL_lose_context")?.loseContext();
      } catch {
        /* best-effort context release */
      }
    }
    if (ephemeralCanvas) {
      ephemeralCanvas.width = 0;
      ephemeralCanvas.height = 0;
    }
  }
}
