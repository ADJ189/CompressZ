import {
  applyFilterChainRgba,
  evaluateCurveLut,
  type CubeLut,
  type FilterChainOptions,
  type FilterKind,
  type ToneCurves,
} from "./filterCatalog.ts";
import { hasWebGL2 } from "../gpu.ts";
import {
  applyCubeLutAndHistogramViaWebGpu,
  gaussianBlurViaWebGpu,
  sobelEdgeViaWebGpu,
} from "../gpu/computeKernels.ts";
import { getImagingWasm } from "../wasm/imagingWasm.ts";

export interface CustomShaderSpec {
  fragmentSource: string;
  intensity?: number;
  time?: number;
}

export interface ShaderCompileResult {
  ok: boolean;
  error?: string;
}

export const DEFAULT_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform sampler2D u_tex;
uniform vec2 u_resolution;
uniform float u_intensity;
uniform float u_time;
in vec2 v_uv;
out vec4 fragColor;

void main() {
  vec4 src = texture(u_tex, v_uv);
  float wave = sin(v_uv.y * 40.0 + u_time * 2.0) * 0.004 * u_intensity;
  vec3 shifted = vec3(
    texture(u_tex, v_uv + vec2(wave, 0.0)).r,
    src.g,
    texture(u_tex, v_uv - vec2(wave, 0.0)).b
  );
  fragColor = vec4(mix(src.rgb, shifted, u_intensity), src.a);
}
`;

export const SHADER_PRESETS: ReadonlyArray<{ id: string; name: string; fragmentSource: string }> = [
  {
    id: "chromatic-wave",
    name: "Chromatic Wave",
    fragmentSource: DEFAULT_FRAGMENT_SHADER,
  },
  {
    id: "crt-phosphor",
    name: "CRT Phosphor",
    fragmentSource: `#version 300 es
precision highp float;
uniform sampler2D u_tex;
uniform vec2 u_resolution;
uniform float u_intensity;
uniform float u_time;
in vec2 v_uv;
out vec4 fragColor;
void main() {
  vec4 c = texture(u_tex, v_uv);
  float scan = 0.72 + 0.28 * sin(v_uv.y * u_resolution.y * 3.14159);
  vec3 res = mix(c.rgb, c.rgb * scan, u_intensity);
  fragColor = vec4(res, c.a);
}`,
  },
  {
    id: "thermal-vision",
    name: "Thermal Map",
    fragmentSource: `#version 300 es
precision highp float;
uniform sampler2D u_tex;
uniform vec2 u_resolution;
uniform float u_intensity;
uniform float u_time;
in vec2 v_uv;
out vec4 fragColor;
void main() {
  vec4 c = texture(u_tex, v_uv);
  float l = dot(c.rgb, vec3(0.299, 0.587, 0.114));
  vec3 heat = vec3(
    smoothstep(0.2, 0.75, l),
    smoothstep(0.45, 0.95, l) * (1.0 - 0.35 * smoothstep(0.85, 1.0, l)),
    0.75 * (1.0 - smoothstep(0.15, 0.65, l))
  );
  fragColor = vec4(mix(c.rgb, heat, u_intensity), c.a);
}`,
  },
];

const VERTEX_SHADER_SRC = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const CURVE_LUT_GRADE_SHADER = `#version 300 es
precision highp float;
precision highp sampler3D;
uniform sampler2D u_tex;
uniform sampler2D u_curveTex;
uniform sampler3D u_lutTex;
uniform int u_hasCurve;
uniform int u_hasLut;
uniform float u_lutSize;
uniform float u_lutStrength;
in vec2 v_uv;
out vec4 fragColor;

void main() {
  vec4 c = texture(u_tex, v_uv);
  vec3 rgb = clamp(c.rgb, 0.0, 1.0);
  if (u_hasCurve == 1) {
    rgb = vec3(
      texture(u_curveTex, vec2(rgb.r, 0.5)).r,
      texture(u_curveTex, vec2(rgb.g, 0.5)).g,
      texture(u_curveTex, vec2(rgb.b, 0.5)).b
    );
  }
  if (u_hasLut == 1 && u_lutSize > 1.0) {
    float scale = (u_lutSize - 1.0) / u_lutSize;
    float offset = 0.5 / u_lutSize;
    vec3 coord = rgb * scale + offset;
    vec3 graded = texture(u_lutTex, coord).rgb;
    rgb = mix(rgb, graded, clamp(u_lutStrength, 0.0, 1.0));
  }
  fragColor = vec4(clamp(rgb, 0.0, 1.0), c.a);
}`;

const FRAG_FILTER_SUPPORTED = new Set<FilterKind>([
  "brightness",
  "contrast",
  "saturation",
  "exposure",
  "gamma",
  "temperature",
  "invert",
  "grayscale",
  "sepia",
  "vignette",
  "crtScanlines",
  "chromaticAberration",
]);

/** CPU filter kinds in `filterCatalog.ts` that invoke Rust/WASM imaging kernels. */
const CPU_WASM_FILTERS = new Set<FilterKind>([
  "gaussianBlur",
  "boxBlur",
  "sharpen",
  "clarity",
  "bloom",
  "sobelEdge",
  "laplacianEdge",
  "emboss",
  "kuwahara",
  "oilPaint",
]);

function filterToGlslBody(kind: FilterKind): string {
  switch (kind) {
    case "brightness":
      return `c.rgb += u_intensity;`;
    case "contrast":
      return `c.rgb = (c.rgb - 0.5) * (1.0 + u_intensity) + 0.5;`;
    case "saturation":
      return `float l = dot(c.rgb, vec3(0.299,0.587,0.114)); c.rgb = mix(vec3(l), c.rgb, 1.0 + u_intensity);`;
    case "exposure":
      return `c.rgb *= exp2(u_intensity);`;
    case "gamma":
      return `c.rgb = pow(clamp(c.rgb, 0.0, 1.0), vec3(1.0 / max(0.1, u_intensity)));`;
    case "temperature":
      return `c.r += u_intensity * 0.16; c.b -= u_intensity * 0.16;`;
    case "invert":
      return `c.rgb = mix(c.rgb, 1.0 - c.rgb, clamp(u_intensity, 0.0, 1.0));`;
    case "grayscale":
      return `float l = dot(c.rgb, vec3(0.299,0.587,0.114)); c.rgb = mix(c.rgb, vec3(l), clamp(u_intensity, 0.0, 1.0));`;
    case "sepia":
      return `vec3 s = vec3(dot(c.rgb, vec3(0.393,0.769,0.189)), dot(c.rgb, vec3(0.349,0.686,0.168)), dot(c.rgb, vec3(0.272,0.534,0.131))); c.rgb = mix(c.rgb, s, clamp(u_intensity, 0.0, 1.0));`;
    case "vignette":
      return `float d = length((v_uv - 0.5) * 2.0); float v = 1.0 - clamp((d - 0.45) * 0.9, 0.0, 1.0) * clamp(u_intensity, 0.0, 1.0); c.rgb *= v;`;
    case "crtScanlines":
      return `float m = mod(floor(v_uv.y * u_resolution.y), 2.0) < 0.5 ? 1.0 : (1.0 - clamp(u_intensity, 0.0, 1.0) * 0.55); c.rgb *= m;`;
    case "chromaticAberration":
      return `vec2 off = vec2(u_intensity / max(1.0, u_resolution.x), 0.0); c.r = texture(u_tex, v_uv - off).r; c.b = texture(u_tex, v_uv + off).b;`;
    default:
      return ``;
  }
}

function buildCurveRgbaBytes(curves?: ToneCurves): Uint8Array | null {
  if (!curves) return null;
  const mLut = curves.master ? evaluateCurveLut(curves.master) : null;
  const rLut = curves.red ? evaluateCurveLut(curves.red) : null;
  const gLut = curves.green ? evaluateCurveLut(curves.green) : null;
  const bLut = curves.blue ? evaluateCurveLut(curves.blue) : null;
  if (!mLut && !rLut && !gLut && !bLut) return null;

  const rgba = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const r = rLut ? rLut[i] : i;
    const g = gLut ? gLut[i] : i;
    const b = bLut ? bLut[i] : i;
    rgba[i * 4] = mLut ? mLut[r] : r;
    rgba[i * 4 + 1] = mLut ? mLut[g] : g;
    rgba[i * 4 + 2] = mLut ? mLut[b] : b;
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

/**
 * Single-context WebGL2 ping-pong FBO pipeline with hardware `sampler3D` .cube LUT
 * and 1D Tone Curve texture grading, falling back to CPU when WebGL2 is unavailable.
 */
const IMAGING_WASM_INIT_TIMEOUT_MS = 2_000;

async function waitForImagingWasm(timeoutMs = IMAGING_WASM_INIT_TIMEOUT_MS): Promise<void> {
  const initPromise = getImagingWasm();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      initPromise.catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class ShaderPipeline {
  private canvas: HTMLCanvasElement | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private quadBuf: WebGLBuffer | null = null;
  private vs: WebGLShader | null = null;
  private programCache = new Map<string, WebGLProgram>();
  private fbos: [WebGLFramebuffer | null, WebGLFramebuffer | null] = [null, null];
  private fboTex: [WebGLTexture | null, WebGLTexture | null] = [null, null];
  private srcTex: WebGLTexture | null = null;
  private curveTex: WebGLTexture | null = null;
  private lutTex: WebGLTexture | null = null;
  private lastLutRef: CubeLut | null = null;
  private texW = 0;
  private texH = 0;

  isGpuSupported(): boolean {
    return typeof document !== "undefined" && hasWebGL2();
  }

  private ensureContext(): WebGL2RenderingContext | null {
    if (this.gl && !this.gl.isContextLost()) return this.gl;
    if (typeof document === "undefined" || !hasWebGL2()) return null;

    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2", {
      alpha: true,
      antialias: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: true,
    });
    if (!gl) return null;

    const vs = gl.createShader(gl.VERTEX_SHADER);
    if (!vs) return null;
    gl.shaderSource(vs, VERTEX_SHADER_SRC);
    gl.compileShader(vs);
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
      gl.deleteShader(vs);
      return null;
    }

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    const curveTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, curveTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const lutTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, lutTex);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);

    this.canvas = canvas;
    this.gl = gl;
    this.vs = vs;
    this.quadBuf = buf;
    this.curveTex = curveTex;
    this.lutTex = lutTex;
    return gl;
  }

  compileShader(fragmentSource: string): ShaderCompileResult {
    const gl = this.ensureContext();
    if (!gl || !this.vs) return { ok: false, error: "WebGL2 unavailable in this environment" };
    const cached = this.programCache.get(fragmentSource);
    if (cached) return { ok: true };

    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    if (!fs) return { ok: false, error: "Could not allocate shader" };
    gl.shaderSource(fs, fragmentSource);
    gl.compileShader(fs);
    if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(fs) || "Fragment shader syntax error";
      gl.deleteShader(fs);
      return { ok: false, error: log.trim() };
    }

    const prog = gl.createProgram();
    if (!prog) {
      gl.deleteShader(fs);
      return { ok: false, error: "Could not create program" };
    }
    gl.attachShader(prog, this.vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(prog) || "Program link error";
      gl.deleteProgram(prog);
      return { ok: false, error: log.trim() };
    }
    this.programCache.set(fragmentSource, prog);
    return { ok: true };
  }

  private ensureTargets(gl: WebGL2RenderingContext, w: number, h: number): void {
    const maxTex = (gl.getParameter(gl.MAX_TEXTURE_SIZE) as number) || 4096;
    const tw = Math.min(w, maxTex);
    const th = Math.min(h, maxTex);
    if (this.texW === tw && this.texH === th && this.srcTex && this.fboTex[0] && this.fboTex[1]) {
      return;
    }
    this.texW = tw;
    this.texH = th;
    if (this.canvas) {
      this.canvas.width = tw;
      this.canvas.height = th;
    }

    const createTex = () => {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, tw, th, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      return tex;
    };

    if (this.srcTex) gl.deleteTexture(this.srcTex);
    this.srcTex = createTex();

    for (let i = 0; i < 2; i++) {
      if (this.fboTex[i]) gl.deleteTexture(this.fboTex[i]);
      if (this.fbos[i]) gl.deleteFramebuffer(this.fbos[i]);
      const tex = createTex();
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      this.fboTex[i] = tex;
      this.fbos[i] = fbo;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  private uploadCubeLut3D(gl: WebGL2RenderingContext, lut: CubeLut): void {
    if (this.lastLutRef === lut) return;
    const s = lut.size;
    const count = s * s * s;
    const bytes = new Uint8Array(count * 4);
    for (let i = 0; i < count; i++) {
      const t = i * 3;
      const o = i * 4;
      bytes[o] = Math.max(0, Math.min(255, Math.round(lut.table[t] * 255)));
      bytes[o + 1] = Math.max(0, Math.min(255, Math.round(lut.table[t + 1] * 255)));
      bytes[o + 2] = Math.max(0, Math.min(255, Math.round(lut.table[t + 2] * 255)));
      bytes[o + 3] = 255;
    }
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA, s, s, s, 0, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
    this.lastLutRef = lut;
  }

  /**
   * Process an RGBA buffer through filters, ToneCurves (GPU 256x1 LUT), .cube LUT (GPU 3D texture),
   * and optional custom GLSL fragment shader.
   */
  processRgba(
    src: Uint8ClampedArray,
    width: number,
    height: number,
    options: FilterChainOptions,
    customShader?: CustomShaderSpec | null,
  ): { rgba: Uint8ClampedArray; usedWebGL2: boolean; shaderError?: string } {
    const activeFilters = (options.filters ?? []).filter((f) => f.enabled !== false);
    const hasCustom = Boolean(customShader?.fragmentSource?.trim());
    const curveBytes = buildCurveRgbaBytes(options.curves);
    const hasGrade = Boolean(curveBytes || options.cubeLut);
    const allGpuFilters = activeFilters.every((f) => FRAG_FILTER_SUPPORTED.has(f.kind));

    const gl = this.ensureContext();
    const maxTex = gl ? ((gl.getParameter(gl.MAX_TEXTURE_SIZE) as number) || 4096) : 0;
    if (
      !gl ||
      width > maxTex ||
      height > maxTex ||
      (!hasCustom && !hasGrade && (!allGpuFilters || activeFilters.length === 0))
    ) {
      const cpu = applyFilterChainRgba(src, width, height, options);
      return { rgba: cpu, usedWebGL2: false };
    }

    // If non-GPU filters (e.g. blur/edge/halftone) exist, run CPU filters only before GPU curve/LUT/shader passes
    const baseInput = allGpuFilters
      ? src
      : applyFilterChainRgba(src, width, height, { filters: activeFilters });

    this.ensureTargets(gl, width, height);
    const w = this.texW;
    const h = this.texH;
    gl.viewport(0, 0, w, h);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      w,
      h,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array(baseInput.buffer, baseInput.byteOffset, w * h * 4),
    );
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);

    interface GpuPass {
      fragmentSource: string;
      intensity: number;
      time: number;
      isGrade?: boolean;
    }
    const passes: GpuPass[] = [];
    if (allGpuFilters) {
      for (const f of activeFilters) {
        const body = filterToGlslBody(f.kind);
        const frag = `#version 300 es
precision highp float;
uniform sampler2D u_tex;
uniform vec2 u_resolution;
uniform float u_intensity;
uniform float u_time;
in vec2 v_uv;
out vec4 fragColor;
void main() {
  vec4 c = texture(u_tex, v_uv);
  ${body}
  fragColor = clamp(c, 0.0, 1.0);
}`;
        passes.push({ fragmentSource: frag, intensity: f.intensity, time: 0 });
      }
    }

    if (hasGrade) {
      passes.push({
        fragmentSource: CURVE_LUT_GRADE_SHADER,
        intensity: options.lutStrength ?? 1,
        time: 0,
        isGrade: true,
      });
    }

    if (hasCustom && customShader) {
      const res = this.compileShader(customShader.fragmentSource);
      if (!res.ok) {
        return { rgba: new Uint8ClampedArray(baseInput), usedWebGL2: false, shaderError: res.error };
      }
      passes.push({
        fragmentSource: customShader.fragmentSource,
        intensity: customShader.intensity ?? 1,
        time: customShader.time ?? 0,
      });
    }

    if (passes.length === 0) {
      return { rgba: new Uint8ClampedArray(baseInput), usedWebGL2: false };
    }

    if (curveBytes) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.curveTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, curveBytes);
    }
    if (options.cubeLut) {
      gl.activeTexture(gl.TEXTURE2);
      this.uploadCubeLut3D(gl, options.cubeLut);
    }

    let readTex = this.srcTex;
    let writeIdx = 0;
    for (let p = 0; p < passes.length; p++) {
      const pass = passes[p];
      const compiled = this.compileShader(pass.fragmentSource);
      if (!compiled.ok) {
        return { rgba: new Uint8ClampedArray(baseInput), usedWebGL2: false, shaderError: compiled.error };
      }
      const prog = this.programCache.get(pass.fragmentSource)!;
      gl.useProgram(prog);
      const isLast = p === passes.length - 1;
      gl.bindFramebuffer(gl.FRAMEBUFFER, isLast ? null : this.fbos[writeIdx]);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, readTex);
      gl.uniform1i(gl.getUniformLocation(prog, "u_tex"), 0);

      if (pass.isGrade) {
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.curveTex);
        gl.uniform1i(gl.getUniformLocation(prog, "u_curveTex"), 1);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
        gl.uniform1i(gl.getUniformLocation(prog, "u_lutTex"), 2);
        gl.uniform1i(gl.getUniformLocation(prog, "u_hasCurve"), curveBytes ? 1 : 0);
        gl.uniform1i(gl.getUniformLocation(prog, "u_hasLut"), options.cubeLut ? 1 : 0);
        gl.uniform1f(gl.getUniformLocation(prog, "u_lutSize"), options.cubeLut?.size ?? 0);
        gl.uniform1f(gl.getUniformLocation(prog, "u_lutStrength"), options.lutStrength ?? 1);
      } else {
        gl.uniform2f(gl.getUniformLocation(prog, "u_resolution"), w, h);
        gl.uniform1f(gl.getUniformLocation(prog, "u_intensity"), pass.intensity);
        gl.uniform1f(gl.getUniformLocation(prog, "u_time"), pass.time);
      }

      const loc = gl.getAttribLocation(prog, "a_pos");
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      if (!isLast) {
        readTex = this.fboTex[writeIdx];
        writeIdx = 1 - writeIdx;
      }
    }

    const outBytes = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, outBytes);
    const flipped = new Uint8ClampedArray(w * h * 4);
    const rowBytes = w * 4;
    for (let y = 0; y < h; y++) {
      flipped.set(outBytes.subarray((h - 1 - y) * rowBytes, (h - y) * rowBytes), y * rowBytes);
    }
    return { rgba: flipped, usedWebGL2: true };
  }

  /**
   * Async WebGPU-first processing pipeline for Studio exports & heavy filters:
   *   WebGPU WGSL compute (blur / edge / 3D LUT + histogram) → WebGL2 FBO → CPU TS.
   */
  async processRgbaAsync(
    src: Uint8ClampedArray,
    width: number,
    height: number,
    options: FilterChainOptions,
    customShader?: CustomShaderSpec | null,
    useWebGpu = true,
  ): Promise<{
    rgba: Uint8ClampedArray;
    usedWebGL2: boolean;
    usedWebGpu: boolean;
    histogram?: Uint32Array;
    shaderError?: string;
  }> {
    if (useWebGpu && !customShader?.fragmentSource?.trim()) {
      const activeFilters = (options.filters ?? []).filter((f) => f.enabled !== false);
      if (activeFilters.length === 0 && options.cubeLut && !options.curves) {
        const { domainMin, domainMax } = options.cubeLut;
        const hasDefaultDomain =
          domainMin[0] === 0 &&
          domainMin[1] === 0 &&
          domainMin[2] === 0 &&
          domainMax[0] === 1 &&
          domainMax[1] === 1 &&
          domainMax[2] === 1;
        if (hasDefaultDomain) {
          const res = await applyCubeLutAndHistogramViaWebGpu(
            src,
            width,
            height,
            options.cubeLut.table,
            options.cubeLut.size,
            options.lutStrength ?? 1,
          );
          if (res) {
            return {
              rgba: res.rgba,
              histogram: res.histogram,
              usedWebGL2: false,
              usedWebGpu: true,
            };
          }
        }
      } else if (activeFilters.length === 1 && !options.cubeLut && !options.curves) {
        const only = activeFilters[0];
        if (only.kind === "gaussianBlur") {
          const rawIntensity = only.intensity ?? 2;
          if (rawIntensity <= 0) {
            return { rgba: new Uint8ClampedArray(src), usedWebGL2: false, usedWebGpu: false };
          }
          const out = await gaussianBlurViaWebGpu(src, width, height, Math.max(1, Math.round(rawIntensity)));
          if (out) return { rgba: out, usedWebGL2: false, usedWebGpu: true };
        }
        if (only.kind === "sobelEdge") {
          const rawIntensity = only.intensity ?? 1;
          const out = await sobelEdgeViaWebGpu(src, width, height, rawIntensity);
          if (out) return { rgba: out, usedWebGL2: false, usedWebGpu: true };
        }
      }
    }
    // Load Rust/WASM imaging kernels only when the fallback path will actually use them.
    const activeFilters = (options.filters ?? []).filter((f) => f.enabled !== false);
    const needsFilterWasm = activeFilters.some((f) => CPU_WASM_FILTERS.has(f.kind));
    const needsLutWasm = Boolean(options.cubeLut) && !this.ensureContext();
    if (needsFilterWasm || needsLutWasm) {
      await waitForImagingWasm();
    }
    const sync = this.processRgba(src, width, height, options, customShader);
    return { ...sync, usedWebGpu: false };
  }

  dispose(): void {
    const gl = this.gl;
    if (gl) {
      for (const prog of this.programCache.values()) gl.deleteProgram(prog);
      if (this.vs) gl.deleteShader(this.vs);
      if (this.quadBuf) gl.deleteBuffer(this.quadBuf);
      if (this.srcTex) gl.deleteTexture(this.srcTex);
      if (this.curveTex) gl.deleteTexture(this.curveTex);
      if (this.lutTex) gl.deleteTexture(this.lutTex);
      for (let i = 0; i < 2; i++) {
        if (this.fboTex[i]) gl.deleteTexture(this.fboTex[i]);
        if (this.fbos[i]) gl.deleteFramebuffer(this.fbos[i]);
      }
    }
    this.programCache.clear();
    this.vs = null;
    this.quadBuf = null;
    this.srcTex = null;
    this.curveTex = null;
    this.lutTex = null;
    this.fboTex = [null, null];
    this.fbos = [null, null];
    this.texW = 0;
    this.texH = 0;
    this.lastLutRef = null;
    this.gl = null;
    this.canvas = null;
  }
}
