# Docker & Podman hosting plan + self-hosted tool assets

Status: **plan only — no code changes yet** (last updated 2026-12-19)
Scope: container hosting for CompressZ on private servers (Docker and Podman), plus an
optional self-hosted asset mirror so engines, OCR data, fonts and AI models are served
from the operator's own server with no runtime traffic to third parties.

---

## 1. Summary

CompressZ is a static SPA (`dist/`, ~27 MB: 2.4 MB JS/CSS + 24.9 MB self-hosted
Rust/WASM from `public/wasm/`). The only server-side code in the repo is one Cloudflare
Pages Function that relays static engine assets (`functions/cf-cdn/[[path]].ts`). Nothing
accepts uploads or processes file bytes server-side; that invariant stays.

Cloudflare Pages hosting is unchanged. This plan adds:

1. **Container images** that reproduce Cloudflare Pages parity: `full` (Node 26 +
   `/cf-cdn/` proxy) and `lite` (nginx static). Both work with Docker and Podman
   (rootless + Quadlet).
2. **Self-hosted tool assets**: an operator can populate a persistent asset mirror
   volume (at first start or on demand) from third-party CDNs or from the project's
   GitHub repository (the WASM binaries), then have the browser app load every engine,
   OCR traineddata file, font and AI model from that local server.
3. **Offline mode**: once the needed assets are present, all external egress can be
   disabled (`CZ_OFFLINE=1`, no upstream fallback, optionally `--network none`).
4. **Browser-cache-only mode** remains available for operators who do not want a
   server-side store: engines are fetched on demand and cached in the browser's
   `CacheStorage` as today.

---

## 2. Verified codebase facts

### 2.1 External sources fetched at runtime

| Host | What | Where |
| --- | --- | --- |
| `cdn.jsdelivr.net` | pinned files: mammoth, html2canvas, tesseract.js runtime/worker/cores, 7zz.wasm/js, qpdf.wasm, pdf.worker.mjs, zxing wasm, pdf-lib `+esm`, fontkit `+esm`, Noto Sans TTF, `@ffmpeg/core(-mt)` ESM | `src/lib/cdnIntegrity.ts`, `pdfLibs.ts`, `ocrEngines.ts`, `convertOffice.ts`, `sevenZipWorker.ts`, `qpdfWasm.ts`, `qpdfWorker.ts`, `barcodes.ts`, `ffmpeg.ts` |
| `esm.sh` | FFmpeg wrapper/util, Mediabunny, heic2any, jSquash JPEG/WebP/AVIF/JXL/OxiPNG, TIFF, UPNG | `ffmpeg.ts`, `webcodecsVideo.ts`, `imageDecode.ts`, `canvasEncode.ts`, `codecs/*`, `avifWorker.ts`, `jxlWorker.ts` |
| `tessdata.projectnaptha.com/4.0.0` | Tesseract language `.traineddata.gz` | `ocrEngines.ts` (`TESS_LANGS`) |
| `huggingface.co` + 5 LFS/redirect hosts | AI/OCR model weights, 13 manifest entries (4 MB to 330 MB) | `src/lib/ai/modelManifest.ts`, `verifiedModelFetch.ts` |
| `fonts.googleapis.com` / `fonts.gstatic.com` | Inter, Plus Jakarta Sans, DM Mono | `index.html`, `src/init.ts` |
| own origin `/wasm/*` | 15 Rust/WASM binaries (24.9 MB), already self-hosted | `public/wasm/` |

### 2.2 Integrity and routing constraints

- `CDN_ASSET_PINS` (10 entries) and SRI lookup are keyed by the **exact upstream URL**.
- AI model manifest keys off `https://huggingface.co/<repo>/resolve/<sha40>/<path>` and
  verifies SHA-256 + byte ceilings; redirect host allowlist lives in
  `verifiedModelFetch.ts`.
- Self-hosted WASM is verified against `src/lib/wasm/wasmChecksums.ts` (raw + gzip maps)
  by `verifiedWasm.ts`, regardless of where the bytes came from.
- Trusted Types script URL policy (`src/init.ts`) allows only `cdn.jsdelivr.net`,
  `esm.sh`, same-origin, `blob:`.
- CSP (`public/_headers`, mirrored in `vite.config.ts`, pinned equal by
  `tests/securityCsp.test.ts`) allowlists those hosts in
  `script-src`/`connect-src`/`worker-src`/`style-src`/`font-src`.
- esm.sh / jsDelivr `+esm` modules pull **transitive imports** that cannot be SRI-pinned
  today (`cdnIntegrity.ts` LIMITS, `AUDIT_REPORT.md` H-1).
- `/cf-cdn/<host>/<path>` already exists with an allowlist, JS import rewriting,
  `x-cz-cdn-proxy: 1` detection and `x-cz-upstream-url` reporting.
- Secure context required: `crypto.subtle` is fail-closed (`cdnIntegrity.ts`), used by
  PDF.js worker, qpdf, 7z, zxing, Tesseract core, mammoth, html2canvas, Vault and model
  verification. **HTTPS or `localhost` only**.
- `tests/securityCsp.test.ts` asserts exactly two CSP copies; generated container
  headers become a third consumer and must be covered by tests.

### 2.3 Container-era docs checked

- Podman current release v6.2.1. `podman compose` is a thin wrapper delegating to
  `docker-compose` or `podman-compose`; Quadlet units (`.container`, `.network`,
  `.volume`; systemd user services; `loginctl enable-linger`) are the rootless
  production path. Podman 5+ supports `Notify=healthy` and `AutoUpdate=registry`.
- Rootless Podman: publishing ports below 1024 may need
  `net.ipv4.ip_unprivileged_port_start=80` or high ports behind a proxy; SELinux hosts
  need `:Z` on bind mounts (named volumes avoid this); images should be fully qualified
  (`docker.io/library/...`).
- Official Caddy image: `caddy:2-alpine` (2.11.x), needs `/data` and `/config` volumes,
  ports 80, 443 TCP and 443 UDP.

---

## 3. Hosting modes

| Mode | How | TLS | Asset source |
| --- | --- | --- | --- |
| Cloudflare Pages (existing) | unchanged | Cloudflare | direct CDN or `/cf-cdn/` proxy |
| Local `localhost` | `compose.local.yaml` or `podman run -p 127.0.0.1:8080:8080` | none needed (secure context) | CDN, proxy, or local mirror |
| Private server (Docker) | `compose.yaml`: `full`/`lite` + Caddy | Let's Encrypt or `tls internal` | CDN, proxy, or local mirror |
| Private server (Podman rootless) | same compose via `podman compose`, or Quadlet | same Caddy | same |
| Air-gapped / zero egress | `full` or `lite` + populated mirror volume, `CZ_OFFLINE=1` | own cert / internal CA | local mirror only |

---

## 4. Container architecture

### 4.1 Image targets (`Dockerfile`, multi-stage)

- **`builder`**: `docker.io/library/node:26-alpine`; `npm ci --ignore-scripts`;
  `npm run build`; `--build-arg CZ_TELEMETRY=off|on` (default `off` →
  `VITE_SENTRY_DISABLED=1`); optional `--build-arg CZ_BUNDLE_WASM=0|1` (default `1`;
  `0` omits `dist/wasm` to slim the image, expecting first-run WASM bootstrap).
- **`full`**: `docker.io/library/node:26-alpine`, non-root, runtime contents:
  - `dist/` (or without wasm when `CZ_BUNDLE_WASM=0`)
  - `server.mjs` (static SPA + headers + `/cf-cdn/` route + mirror serving + config
    generation)
  - bundled `cf-cdn.mjs` (esbuild bundle of `functions/cf-cdn/[[path]].ts`; needed because
    `src/lib/*` uses extensionless imports Node ESM cannot resolve)
  - bundled asset bootstrap CLI (`assets` subcommand: download, add, verify, list)
  - zero npm runtime dependencies
- **`lite`**: `docker.io/library/nginx:1.27-alpine`, `docker/nginx.conf` with generated
  headers, MIME/cache rules and SPA fallback. Serves a prebuilt mirror only (no
  runtime proxy/rewrite); bootstrap runs from the `full` image or a build stage.
- **`assets`**: alias/target for running the bootstrap CLI as a one-shot job.

### 4.2 Routing in `full`

1. `/cf-cdn/<host>/<path>`
   - mirror mode: serve local file from mirror dir; if absent and upstream fallback
     enabled (not offline), proxy to upstream; else 404.
   - responses carry `x-cz-cdn-proxy: 1`, canonical `x-cz-upstream-url`, correct MIME,
     `Cache-Control: immutable` for pinned paths, and `Access-Control-Allow-Origin: *`
     only where parity requires it.
2. `/cz-config.js` — generated from environment; sets `window.__CZ_CONFIG__`.
3. `/wasm/*` — served from `dist/wasm` if bundled, else from mirror `project/wasm`.
4. Static files with headers derived from `public/_headers`.
5. SPA fallback to `index.html` for every other path, explicitly **not** under
   `/cf-cdn/`, `/assets/`, `/wasm/`, `/cz-config.js`.
6. `/healthz` returning 200.

### 4.3 Compose and Podman files

```
Dockerfile
.dockerignore
docker/
  compose.yaml                 # app (full) + caddy + assets job; named volumes
  compose.lite.yaml            # swap app for nginx target
  compose.local.yaml           # 127.0.0.1:8080, no Caddy
  compose.podman.yaml          # overlay: :Z bind mounts, userns_mode keep-id if needed
  Caddyfile
  nginx.conf
  server.mjs                   # implementation source (copied/owned by image build)
  assets.mjs                   # bootstrap CLI source
  quadlet/
    compressz.container        # rootless systemd user service
    caddy.container
    compressz.network
    assets.volume              # or reuse named volumes
  README.md
```

Hardening: non-root, `read_only: true` + tmpfs, `cap_drop: ALL`,
`no-new-privileges`, healthchecks present in-image (`node -e fetch` for `full`, busybox
`wget --spider` for `lite`), no query-string logging, named volumes for mirror/cache and
Caddy `/data`,`/config`.

### 4.4 Podman notes

- Fully qualified base images so short-name resolution never prompts.
- `podman build` works with the same `Dockerfile`; multi-arch via
  `podman build --manifest` or buildx in CI.
- `podman compose up` (Podman 5/6 wrapper) documented alongside `docker compose`.
  Compose files stick to basic keys so both `docker-compose` and `podman-compose` accept
  them.
- SELinux: prefer named volumes; bind mounts use `:Z` via `compose.podman.yaml` or docs.
- Rootless ports: Caddy 80/443; fallback instructions for high ports or
  `net.ipv4.ip_unprivileged_port_start=80`.
- Quadlet: install units in `~/.config/containers/systemd/`,
  `systemctl --user daemon-reload && systemctl --user enable --now compressz`,
  `loginctl enable-linger`, optional `AutoUpdate=registry` + `Notify=healthy`.
- Podman Machine (Windows/macOS) localhost forwarding documented.

---

## 5. Self-hosted tool assets (mirror)

### 5.1 Runtime configuration

A same-origin classic script `/cz-config.js` (same loading slot as `earlyTheme.js`, runs
before module scripts, allowed by `script-src 'self'` and Trusted Types) sets:

```js
window.__CZ_CONFIG__ = {
  assetMode: "cdn" | "proxy" | "mirror",
  mirrorBase: "/cf-cdn",           // or a separate asset origin
  offline: true | false,
  telemetry: true | false
};
```

- Default when absent: current behavior (CDN with existing proxy fallback).
- `full` generates the file from env at startup; `lite` serves an operator-provided file
  (or templates one at container start).

### 5.2 Canonical URLs and the resolver

- New `src/lib/assetOrigin.ts`: loaders request canonical URLs; the resolver maps them to
  the active transport (`mirrorBase + "/" + host + "/" + path` in mirror mode).
- **Pins, manifests and caches stay keyed by canonical URL** so SHA-256 verification
  (`CDN_ASSET_PINS`, `AI_MODEL_MANIFEST`, `wasmChecksums.ts`) and CacheStorage keys
  (`compressz-engines-v1`, `cz-ai-models-v1`) work unchanged against a mirror.
- In `mirror`/`offline` modes:
  - `importCdnModule` and `fetchViaPagesOrCdn` never fall back to direct CDNs.
  - Missing asset → `EngineError` + `EngineWarning` banner naming the missing file/group.
  - Trusted Types `createScriptURL` and CSP are generated per mode; mirror mode drops all
    external hosts from `script-src`/`connect-src`/`worker-src`/`style-src`/`font-src`,
    and Sentry hosts when telemetry is off.
  - Fonts load from a local pack (`assets/fonts/` + local CSS); static Google Fonts links
    are moved out of `index.html` (including the `<noscript>` link) into config-aware
    loading.
  - `TESS_LANGS` resolves through the mirror base; missing language file reports the
    missing `*.traineddata.gz` clearly.
- Cross-origin mirror (`CZ_MIRROR_BASE` on a separate server) is supported but requires
  CORS on the asset server and that origin in CSP; same-origin via the CompressZ server is
  the recommended path.

### 5.3 Asset sources and priority

For every asset group, the bootstrap resolves bytes in this order (configurable):

1. **Local volume** (already mirrored).
2. **Bundled in image** (`dist/assets`, `dist/wasm`) — already same-origin.
3. **Project GitHub repo** for project-owned WASM binaries:
   `https://raw.githubusercontent.com/ADJ189/compressz/<ref>/public/wasm/<file>` (or a
   GitHub Release asset), pinned by `CZ_PROJECT_REF`; verified against
   `wasmChecksums.ts` SHA-256 maps.
4. **Third-party upstreams** (pinned URLs only): `cdn.jsdelivr.net`, `esm.sh`,
   `tessdata.projectnaptha.com`, `huggingface.co` (commit-pinned), Google Fonts (fixed
   UA fetch for woff2).

Every downloaded byte is verified before being written to the mirror when a pin/digest
exists (WASM, jsDelivr pins, HF manifests). Unpinned ESM modules are recorded with their
observed digest in `manifest.json`; the mirror operator is the trust anchor for those
(existing limit carried over).

### 5.4 First-start bootstrap and storage

- Persistent volume layout (default `CZ_MIRROR_DIR=/var/lib/compressz`):

```
/var/lib/compressz/
  assets/
    cdn.jsdelivr.net/...
    esm.sh/...
    tessdata.projectnaptha.com/4.0.0/...
    huggingface.co/...
    fonts/...
  project/wasm/*.wasm(.gz)      # when CZ_BUNDLE_WASM=0 or explicitly requested
  manifest.json                 # canonical URL -> file, sha256, bytes, group, source
  state.json                    # bootstrap runs, image version, options
```

- Bootstrap behaviour (`CZ_BOOTSTRAP`):
  - `auto` (default for `full` when volume is empty): on first start download the
    selected `CZ_ASSET_GROUPS` into the volume, verify, write manifest, then serve.
  - `only`: run the one-shot download/verify job and exit (compose `assets` service or
    `docker compose run --rm assets`; Podman equivalent).
  - `off`: no downloads; serve bundled files and (unless mirror/offline) proxy/upstream as
    configured.
- All writes are atomic (`tmp` + rename), resumable, and idempotent; re-running skips
  assets whose digest already matches. Image upgrades compare the inventory hash and fetch
  only missing/changed assets (`CZ_MIRROR_UPDATE=auto|off`).
- `lite`: bootstrap runs via the `assets` container sharing the same volume; `lite` itself
  stays static.
- Operator commands (compose/podman examples in `docker/README.md`):

```
assets add core engines
assets add ocr:eng,equ
assets add ai-small
assets add ai-big:vision-depth,vision-rmbg   # opt-in, large
assets verify
assets list-missing
```

### 5.5 Modes after initial startup

| Operator choice | Config | Server store | Browser behaviour | External network |
| --- | --- | --- | --- | --- |
| Browser-cache only (current behaviour) | `CZ_ASSET_MODE=cdn` or `proxy`, `CZ_BOOTSTRAP=off` | none | engines cached in `CacheStorage` per browser | needed on first use |
| Server mirror, selected groups | `CZ_ASSET_MODE=mirror`, `CZ_ASSET_GROUPS=...` | persistent volume | served same-origin, cached as usual | only for assets not yet mirrored (if fallback on) |
| Strict mirror / offline | `CZ_ASSET_MODE=mirror`, `CZ_OFFLINE=1`, `CZ_UPSTREAM_FALLBACK=0` | persistent volume | everything from mirror | none; container can run with network disabled (`--network none`, internal network) |

`CZ_OFFLINE=1` implies `assetMode=mirror`, no upstream fallback, and telemetry off unless
explicitly re-enabled; the generated CSP contains no external hosts.

### 5.6 Environment reference (proposed)

| Variable | Values / default | Meaning |
| --- | --- | --- |
| `CZ_ASSET_MODE` | `cdn` \| `proxy` \| `mirror` (default `proxy` for `full`, `cdn` for `lite`) | asset transport |
| `CZ_MIRROR_BASE` | default `/cf-cdn` (or absolute origin) | where mirrored assets are served |
| `CZ_MIRROR_DIR` | default `/var/lib/compressz` | persistent asset volume |
| `CZ_BOOTSTRAP` | `auto` \| `only` \| `off` (default `auto` on empty volume) | download behaviour |
| `CZ_ASSET_GROUPS` | comma list, default `core,engines,ocr,ai-small` | groups to fetch |
| `CZ_MIRROR_OCR_LANGS` | default `eng` | tessdata language files |
| `CZ_MIRROR_UPSTREAM_FALLBACK` | `0` \| `1` (default `0` in mirror mode) | proxy on mirror miss |
| `CZ_OFFLINE` | `0` \| `1` (default `0`) | strict local-only mode |
| `CZ_BUNDLE_WASM` | build arg `1` \| `0` (default `1`) | bundle `dist/wasm` in image |
| `CZ_PROJECT_REF` | tag or commit SHA | GitHub ref for WASM download |
| `CZ_TELEMETRY` | `off` \| `on` (build default `off`) | Sentry diagnostics |
| `CZ_MIRROR_UPDATE` | `auto` \| `off` (default `auto`) | refresh on image upgrade |
| `CZ_DOMAIN` / `CZ_TLS` | domain / `auto` \| `internal` | Caddy TLS |

### 5.7 Mirror tooling

- `scripts/mirror-assets.mjs` (zero new dependencies; Node built-ins) and/or the `assets`
  CLI bundled into the image. Reads the canonical inventory:
  `CDN_ASSET_PINS`, loader URL constants, `AI_MODEL_MANIFEST`, font pack, OCR language
  list.
- Groups:
  - `core` — pinned jsDelivr files + local fonts
  - `engines` — esm.sh and jsDelivr `+esm` modules via **mirror-time import-graph crawl**
  - `ocr` — `tessdata.projectnaptha.com/4.0.0/<lang>.traineddata.gz` for
    `CZ_MIRROR_OCR_LANGS`
  - `ai-small` (default) — `classify-efficient` (~4 MB) + PaddleOCR sets (~17 MB)
  - `ai-big` (opt-in) — handwriting, ViT `classify-powerful`, depth, upscale, SAM,
    privacy/DETR, RMBG (~hundreds of MB)
  - `all`
- ESM graph crawl: fetch entry, parse import specifiers recursively, rewrite with the
  same rules as `functions/cf-cdn/[[path]].ts`, save rewritten files with original
  digests recorded. The allowlist + rewrite logic is extracted into a shared pure module
  consumed by both the Pages Function and the crawler (bundled for Node).
- Completeness test: mirror-mode loads each `engines` entry with external requests
  intercepted; any request escaping to a non-mirror origin fails the test.
- Static test asserting every external URL literal in `src/` is in the canonical
  inventory, so a newly hardcoded CDN URL cannot bypass mirror mode.

---

## 6. Privacy and telemetry

- New build switch `VITE_SENTRY_DISABLED=1`; container builds default **off**.
  Cloudflare Pages behavior unchanged (on by default, opt-out in Settings).
  `VITE_SENTRY_DSN=""` alone remains a fallback to the default DSN and is not treated as
  off.
- `PRIVACY.md` + `src/routes/Privacy.svelte` (and `tests/privacy-parity.test.ts`) updated:
  self-hosted mirror mode sends nothing to third parties at runtime; asset downloads happen
  once on the operator's server; operator-controlled server logs; container telemetry
  default off.
- No upload endpoints; the server only serves static files and relays/mirrors allowlisted
  static assets. `SECURITY.md` non-goal stays intact.

---

## 7. Tests and CI

- `tests/securityCsp.test.ts` extended: generated container headers (nginx/Node) must
  equal `public/_headers` for CDN/proxy mode, and equal the tightened CSP in mirror/offline
  mode.
- `tests/dockerConfig.test.ts`: proxy allowlist matches `functions/cf-cdn/`; SPA fallback
  exclusions; no upload routes in `server.mjs`; telemetry flag default; inventory test.
- `tests/assetOrigin.test.ts`: canonical→mirror mapping, cache keys remain canonical,
  strict no-fallback behavior.
- `tests/cfCdn.test.ts` updates for localhost proxy detection and mirror-first routing;
  `tests/telemetry.test.ts` for disabled flag; `tests/cdnIntegrity.test.ts` and model fetch
  tests for mirrored URLs.
- Quadlet/compose sanity test: fully qualified images, healthchecks, no Docker-only keys
  in shared compose.
- `.github/workflows/docker.yml`: build both targets (buildx); smoke test both containers
  for headers, deep link, `/cf-cdn/` probe (`x-cz-cdn-proxy: 1`), non-root, mirror fixture
  in strict mode, absence of Sentry when telemetry off. Podman smoke check on Linux runner
  if available (`podman build`, `podman run`, optional `podman compose`), otherwise manual
  checklist.
- Optional: Playwright `chromium-desktop` against the container via
  `BASE_URL=http://127.0.0.1:8080 PW_NO_SERVER=1`.
- Note from `AGENTS.md`: if any dependency is ever added, resync lockfiles by removing
  `bun.lock` first and running
  `bun install --lockfile-only --save-text-lockfile --offline`. This plan adds no npm
  dependencies.

---

## 8. Docs to update

- `docker/README.md`: Docker + Podman sections; three TLS/local recipes; bootstrap,
  mirror groups and sizes; offline mode and how to verify zero egress; rootless/SELinux
  notes; Quadlet install.
- `README.md`: "Self-hosting with Docker / Podman" + "Host the static files yourself"
  (header table, SPA fallback, direct-CDN caveat).
- `PRIVACY.md`, `src/routes/Privacy.svelte`.
- `AGENTS.md` (repo map, deployment, verification checklist), `STANDARDS.md` (CF 25 MiB
  ceiling becomes Pages-specific), `CONTRIBUTING.md`.
- `CHANGELOG.md` `[Unreleased]`, `CREDITS.md` (Caddy Apache-2.0, Alpine/nginx licenses;
  Podman is tooling only).

---

## 9. Phases and exit criteria

| Phase | Work | Exit criteria |
| --- | --- | --- |
| 1 | Telemetry switch; localhost proxy detection (`isLocalDevHost` gating in `src/lib/cfCdn.ts`); shared generated header/CSP source | `npm test`, `typecheck`, `lint` clean |
| 2 | `Dockerfile` (`full`, `lite`, `assets`); `server.mjs`; `nginx.conf`; compose files; `Caddyfile`; hardening and healthchecks | localhost + Caddy recipes work; headers match `_headers` |
| 3 | Podman: fully qualified bases, `compose.podman.yaml`, Quadlet units, rootless/SELinux docs | `podman build`, `podman compose`, Quadlet smoke checks |
| 4 | Asset-origin layer, `/cz-config.js`, strict mirror/offline modes, font pack, per-mode CSP/Trusted Types, inventory test | mirror mode blocks all direct CDN fallback; missing assets warn |
| 5 | Asset bootstrap CLI + mirror `core`, `ocr`, `ai-small`; volume layout; compose `assets` job; project-WASM GitHub source with checksum verification | zero-egress check passes for jsDelivr/fonts/tessdata/small AI models; `lite` serves from populated volume |
| 6 | `engines` group: shared rewrite module extraction + ESM import-graph crawler + interception test | FFmpeg, Mediabunny, heic2any, jSquash, pdf-lib load with external network blocked |
| 7 | Optional `ai-big` group; final docs, privacy parity, changelog, CI | release-ready |

Phases 1–3 are container hosting (~3–4 days). Phases 4–6 are self-hosted assets
(~1–2 weeks; phase 6 is the main risk). Phase 7 is optional and large due to model sizes.

---

## 10. Risks and non-goals

- **Inventory completeness**: missed hardcoded URLs leak or break strict mode; guarded by
  the static inventory test and interception test.
- **ESM transitive graph** completeness is the largest technical risk; crawl bounded and
  verified before marking `engines` complete.
- **Unpinned ESM modules** remain a trust boundary; pinned jsDelivr assets, project WASM
  and HF weights stay SHA-256-verified client-side against a mirror.
- **Model sizes**: `ai-big` can be hundreds of MB per entry; always opt-in, never in the
  default bootstrap.
- **Tesseract languages**: mirror only configured `CZ_MIRROR_OCR_LANGS`; missing
  language reports clearly.
- **Podman/SELinux/rootless port quirks** vary by distro; named volumes + Quadlet is the
  supported low-friction path.
- **Cloudflare unchanged**: header generation must stay pinned to `_headers` or vice
  versa.
- **No backend, no uploads, no file bytes to the server** — always.
