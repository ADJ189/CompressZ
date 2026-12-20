<script lang="ts">
  import {
    detectFileTypeAndActions,
    filterFilesForRouteAction,
    readFileHeaderBytes,
    type DetectionResult,
    type FileAction,
    type ConversionTarget,
  } from "../lib/fileRouter";
  import { formatBytes } from "../lib/types";
  import { resolveExecutionProfile, getSettings } from "../lib/settings";
  import { hasWebGL2 } from "../lib/webgl";
  import { stagedUniversalFile } from "../store";
  import { navigate } from "../router";
  import { toast } from "../toast";
  import MacIcon from "./MacIcon.svelte";

  interface Props {
    file: File | null;
    files?: File[];
    open: boolean;
    onClose: () => void;
    onActionSelected?: (action: FileAction) => void;
  }

  let { file, files, open, onClose, onActionSelected }: Props = $props();

  const activeFiles = $derived(
    files && files.length > 0 ? files : file ? [file] : [],
  );
  const primaryFile = $derived(activeFiles[0] ?? null);
  const totalBytes = $derived(activeFiles.reduce((sum, item) => sum + item.size, 0));

  let detection = $state<DetectionResult | null>(null);
  let isLoading = $state(false);

  const profile = $derived(resolveExecutionProfile(getSettings()));
  const accelSummary = $derived.by(() => {
    const hasGpuEnabled = Object.values(profile.gpu).some(Boolean);
    const hasGl2 = hasWebGL2();
    const hasWebCodecs =
      typeof VideoEncoder !== "undefined" &&
      typeof VideoDecoder !== "undefined";

    const ready: string[] = [];
    if (hasWebCodecs) ready.push("WebCodecs");
    if (hasGl2) ready.push("WebGL2");

    if (hasGl2 && profile.gpu.images) {
      const accelBits = ["WebGL2 Resize", ...(hasWebCodecs ? ["WebCodecs"] : [])];
      return `${accelBits.join(" & ")} Ready (${profile.maxConcurrentImages} Workers)`;
    }
    if (hasWebCodecs) {
      return `WebCodecs & WASM SIMD Ready (${profile.maxConcurrentImages} Workers)`;
    }
    return `WASM SIMD Multi-Threaded Profile (${profile.maxConcurrentImages} Workers)`;
  });

  $effect(() => {
    if (primaryFile && open) {
      const currentFile = primaryFile;
      let cancelled = false;
      isLoading = true;
      readFileHeaderBytes(currentFile)
        .then((headerBytes) => {
          if (!cancelled && primaryFile === currentFile && open) {
            detection = detectFileTypeAndActions(currentFile, headerBytes);
          }
        })
        .catch(() => {
          if (!cancelled && primaryFile === currentFile && open) {
            detection = detectFileTypeAndActions(currentFile);
          }
        })
        .finally(() => {
          if (!cancelled && primaryFile === currentFile && open) {
            isLoading = false;
          }
        });
      return () => {
        cancelled = true;
      };
    } else {
      detection = null;
      isLoading = false;
    }
  });

  function normalizeTargetRouteForConsumer(route: string): string {
    const clean = route.replace(/^\/+/, "");
    const [pathPart, queryPart] = clean.split("?");
    let consumerPath = pathPart;
    if (
      pathPart === "pdf" ||
      pathPart.startsWith("pdf/") ||
      pathPart === "pdf-suite" ||
      pathPart.startsWith("pdf-suite/")
    ) {
      consumerPath = "pdf";
    } else if (pathPart === "archives") {
      consumerPath = "tools/archives";
    } else if (pathPart === "vault") {
      consumerPath = "tools/vault";
    }
    return queryPart ? `${consumerPath}?${queryPart}` : consumerPath;
  }

  function stageFilteredSelection(route: string, actionId: string, hub: FileAction["hub"]): File[] | null {
    const { accepted, reason } = filterFilesForRouteAction(activeFiles, route, actionId);
    if (accepted.length === 0) {
      toast(reason || "Selected files are incompatible with this tool", "error");
      return null;
    }
    if (reason) {
      toast(reason, "warn");
    }
    stagedUniversalFile.set({
      file: accepted[0],
      files: accepted,
      actionId,
      sourceHub: hub,
      targetRoute: normalizeTargetRouteForConsumer(route),
    });
    return accepted;
  }

  function handleSelectAction(action: FileAction) {
    if (!primaryFile) return;
    const accepted = stageFilteredSelection(action.route, action.id, action.hub);
    if (!accepted) return;
    onActionSelected?.(action);
    onClose();
    navigate(action.route);
    toast(
      accepted.length > 1
        ? `Routing ${accepted.length} files to ${action.name}`
        : `Routing to ${action.name}`,
      "info",
    );
  }

  function handleSelectTarget(target: ConversionTarget) {
    if (!primaryFile) return;
    const accepted = stageFilteredSelection(target.route, target.id, target.hub);
    if (!accepted) return;
    onActionSelected?.({
      id: target.id,
      name: target.name,
      icon: "convert",
      desc: target.desc || target.name,
      route: target.route,
      hub: target.hub,
    });
    onClose();
    navigate(target.route);
    toast(
      accepted.length > 1
        ? `Routing ${accepted.length} files to ${target.format}`
        : `Routing to convert ${accepted[0].name} to ${target.format}`,
      "info",
    );
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === "Escape" && open) {
      onClose();
    }
  }

  function getActionIcon(actionId: string, hub: string): string {
    const MAP: Record<string, string> = {
      "edit-sign": "studio",
      "fill-forms": "forms",
      "compress-pdf": "pdf",
      "pdf-to-word": "word",
      "pdf-to-excel": "excel",
      "pdf-to-ppt": "ppt",
      "pdf-to-images": "image",
      "split-pdf": "split",
      "remove-pages": "remove-pages",
      "organize-pdf": "organize",
      "watermark-pdf": "watermark",
      "crop-pdf": "crop",
      "redact-pdf": "redact",
      "protect-pdf": "security",
      "ocr-pdf": "ocr",
      "pdf-markdown": "markdown",
      "repair-pdf": "repair",
      "docx-to-pdf": "pdf",
      "docx-to-odt": "word",
      "docx-to-rtf": "docs",
      "docx-to-epub": "docs",
      "docx-to-txt": "docs",
      "pptx-to-pdf": "pdf",
      "pptx-to-odp": "ppt",
      "pptx-to-txt": "docs",
      "xlsx-to-pdf": "pdf",
      "xlsx-to-ods": "excel",
      "xlsx-to-csv": "excel",
      "odt-to-pdf": "pdf",
      "odt-to-docx": "word",
      "odt-to-rtf": "docs",
      "odt-to-epub": "docs",
      "odt-to-md": "markdown",
      "odt-to-txt": "docs",
      "ods-to-pdf": "pdf",
      "ods-to-xlsx": "excel",
      "ods-to-csv": "excel",
      "odp-to-pdf": "pdf",
      "odp-to-pptx": "ppt",
      "odp-to-txt": "docs",
      "rtf-to-pdf": "pdf",
      "rtf-to-docx": "word",
      "rtf-to-odt": "word",
      "rtf-to-txt": "docs",
      "epub-to-pdf": "pdf",
      "epub-to-md": "markdown",
      "epub-to-txt": "docs",
      "pdf-to-odt": "word",
      "pdf-to-ods": "excel",
      "pdf-to-odp": "ppt",
      "pdf-to-rtf": "docs",
      "pdf-to-epub": "docs",
      "compress-image": "image",
      "images-to-pdf": "images-to-pdf",
      "convert-image": "convert",
      "ocr-image": "ocr",
      "compress-video": "video",
      "convert-video": "convert",
      "video-to-gif": "gif",
      "compress-audio": "audio",
      "convert-audio": "convert",
      "repair-video": "repair",
      "optimize-svg": "svg",
      "convert-svg-raster": "image",
      "extract-archive": "archive",
      "pack-archive": "archive",
      "encrypt-vault": "vault",
      "decrypt-vault": "vault",
      "repair-general": "repair",
      "convert-general": "convert",
    };
    if (MAP[actionId]) return MAP[actionId];
    if (hub === "pdf") return "pdf";
    if (hub === "compress") return "compress";
    if (hub === "convert") return "convert";
    if (hub === "ai") return "ocr";
    if (hub === "archive") return "archive";
    return "tools";
  }

  function portal(node: HTMLElement) {
    document.body.appendChild(node);
    return {
      destroy() {
        if (node.parentNode) {
          node.parentNode.removeChild(node);
        }
      },
    };
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open && primaryFile}
  <div class="cz-palette-portal" use:portal>
    <div class="cz-palette-backdrop" onclick={onClose} role="presentation"></div>
    <div
      class="cz-palette-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cz-palette-title"
    >
      <div class="cz-palette-header">
        <div class="cz-palette-file-info">
          <span class="cz-palette-icon" aria-hidden="true">
            <MacIcon name="upload" size={18} strokeWidth={2.4} />
          </span>
          <div>
            <h2 id="cz-palette-title" class="cz-palette-filename" title={primaryFile.name}>
              {#if activeFiles.length > 1}
                {primaryFile.name} (+{activeFiles.length - 1} more)
              {:else}
                {primaryFile.name}
              {/if}
            </h2>
            <div class="cz-palette-meta">
              <span class="cz-badge">
                {#if activeFiles.length > 1}
                  {activeFiles.length} files · {formatBytes(totalBytes)}
                {:else}
                  {formatBytes(primaryFile.size)}
                {/if}
              </span>
              {#if detection}
                <span class="cz-badge is-highlight">{detection.label}</span>
              {/if}
            </div>
          </div>
        </div>
        <button
          type="button"
          class="cz-btn cz-btn-ghost cz-btn-sm"
          aria-label="Close dialog"
          onclick={onClose}
        >
          <MacIcon name="close" size={13} strokeWidth={2.4} />
        </button>
      </div>

      <div class="cz-palette-body">
        {#if isLoading}
          <div class="cz-palette-loading">
            <div class="cz-spinner"></div>
            <span>Inspecting file structure...</span>
          </div>
        {:else if detection}
          <!-- Hardware Acceleration / Device Profile Banner -->
          <div class="cz-palette-accel">
            <div class="cz-palette-accel-left">
              <span class="cz-accel-icon" aria-hidden="true"><MacIcon name="zap" size={13} /></span>
              <span class="cz-accel-text">{accelSummary}</span>
            </div>
            <span class="cz-accel-tier">{profile.mode.toUpperCase()} TIER</span>
          </div>

          <!-- CloudConvert Style "Convert to..." Format Matrix -->
          {#if detection.conversionGroups && detection.conversionGroups.length > 0}
            <div class="cz-palette-section-head">
              <span class="cz-palette-prompt">Convert to:</span>
              <span class="cz-palette-sub">Select target format or tool</span>
            </div>

            <div class="cz-convert-matrix">
              {#each detection.conversionGroups as group}
                <div class="cz-matrix-group">
                  <div class="cz-matrix-group-title">{group.category}</div>
                  <div class="cz-matrix-pills">
                    {#each group.targets as target}
                      <button
                        type="button"
                        class="cz-matrix-pill"
                        onclick={() => handleSelectTarget(target)}
                      >
                        <span class="cz-pill-fmt">{target.format}</span>
                        <span class="cz-pill-name">{target.name}</span>
                        {#if target.badge}
                          <span class="cz-pill-badge">{target.badge}</span>
                        {/if}
                      </button>
                    {/each}
                  </div>
                </div>
              {/each}
            </div>
          {/if}

          <!-- Quick Direct Actions -->
          <div class="cz-palette-section-head" style="margin-top: 0.35rem;">
            <span class="cz-palette-prompt">Quick Direct Actions:</span>
          </div>
          <div class="cz-palette-grid">
            {#each detection.actions as action}
              <button
                type="button"
                class="cz-palette-card"
                onclick={() => handleSelectAction(action)}
              >
                <div class="cz-palette-card-top">
                  <span class="cz-palette-card-icon" aria-hidden="true">
                    <MacIcon name={getActionIcon(action.id, action.hub)} variant="squircle" squircleSize={32} />
                  </span>
                  <span class="cz-palette-card-hub">{action.hub.toUpperCase()}</span>
                </div>
                <div class="cz-palette-card-name">{action.name}</div>
                <div class="cz-palette-card-desc">{action.desc}</div>
              </button>
            {/each}
          </div>
        {/if}
      </div>

      <div class="cz-palette-footer">
        <span class="cz-privacy-note">
          <MacIcon name="shield" size={12} />
          100% Client-Side · Processed in your browser memory · Zero file uploads
        </span>
      </div>
    </div>
  </div>
{/if}

<style>
  .cz-palette-portal {
    display: contents;
  }
  .cz-palette-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.55);
    backdrop-filter: blur(6px);
    -webkit-backdrop-filter: blur(6px);
    z-index: 1200;
  }
  .cz-palette-dialog {
    position: fixed;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    width: 92vw;
    max-width: 720px;
    max-height: 85vh;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--r-xl);
    z-index: 1201;
    display: flex;
    flex-direction: column;
    box-shadow: var(--shadow-xl);
    overflow: hidden;
  }
  .cz-palette-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 1rem 1.4rem;
    border-bottom: 1px solid var(--border);
    background: var(--surface2);
  }
  .cz-palette-file-info {
    display: flex;
    align-items: center;
    gap: 0.85rem;
    min-width: 0;
  }
  .cz-palette-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 36px;
    height: 36px;
    border-radius: var(--r-sm);
    background: var(--brand-glow);
    color: var(--brand);
    font-size: 1.15rem;
    flex-shrink: 0;
  }
  .cz-palette-filename {
    font-size: 1rem;
    font-weight: 600;
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 380px;
    margin: 0;
  }
  .cz-palette-meta {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-top: 0.2rem;
  }
  .cz-palette-body {
    padding: 1.25rem 1.4rem;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
  }
  .cz-palette-accel {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 0.55rem 0.85rem;
    background: var(--surface2);
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    font-size: 0.78rem;
    gap: 0.5rem;
  }
  .cz-palette-accel-left {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    min-width: 0;
  }
  .cz-accel-icon {
    font-size: 0.95rem;
  }
  .cz-accel-text {
    color: var(--text-2);
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cz-accel-tier {
    font-family: var(--mono);
    font-size: 0.65rem;
    font-weight: 700;
    color: var(--brand);
    background: var(--brand-glow);
    border: 1px solid var(--border);
    padding: 0.15rem 0.45rem;
    border-radius: var(--r-sm);
    flex-shrink: 0;
  }
  .cz-palette-section-head {
    display: flex;
    align-items: baseline;
    gap: 0.5rem;
  }
  .cz-palette-prompt {
    font-size: 0.85rem;
    color: var(--text);
    font-weight: 600;
  }
  .cz-palette-sub {
    font-size: 0.75rem;
    color: var(--text-3);
  }
  .cz-convert-matrix {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .cz-matrix-group {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }
  .cz-matrix-group-title {
    font-size: 0.72rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-3);
  }
  .cz-matrix-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 0.45rem;
  }
  .cz-matrix-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.35rem 0.65rem;
    background: var(--surface2);
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    cursor: pointer;
    text-align: left;
    transition: transform var(--t), border-color var(--t), background var(--t), box-shadow var(--t);
  }
  @media (hover: hover) and (pointer: fine) {
    .cz-matrix-pill:hover {
      border-color: var(--brand);
      background: var(--surface3, var(--surface2));
      transform: translateY(-1px);
      box-shadow: var(--shadow-sm);
    }
  }
  .cz-pill-fmt {
    font-family: var(--mono);
    font-size: 0.76rem;
    font-weight: 700;
    color: var(--brand);
  }
  .cz-pill-name {
    font-size: 0.74rem;
    font-weight: 500;
    color: var(--text);
  }
  .cz-pill-badge {
    font-size: 0.62rem;
    font-weight: 600;
    padding: 0.1rem 0.35rem;
    border-radius: 4px;
    background: var(--bg2);
    border: 1px solid var(--border);
    color: var(--text-3);
  }
  .cz-palette-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 180px), 1fr));
    gap: 0.75rem;
  }
  .cz-palette-card {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    padding: 0.85rem;
    border-radius: var(--r-sm);
    background: var(--surface2);
    border: 1px solid var(--border);
    cursor: pointer;
    text-align: left;
    transition: transform var(--t), border-color var(--t), background var(--t), box-shadow var(--t);
  }
  @media (hover: hover) and (pointer: fine) {
    .cz-palette-card:hover {
      border-color: var(--brand);
      background: var(--surface3, var(--surface2));
      transform: translateY(-2px);
      box-shadow: var(--shadow-md);
    }
  }
  .cz-palette-card-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    width: 100%;
    margin-bottom: 0.4rem;
  }
  .cz-palette-card-icon {
    font-size: 1.35rem;
  }
  .cz-palette-card-hub {
    font-size: 0.65rem;
    font-weight: 700;
    color: var(--brand);
    background: var(--brand-glow);
    padding: 2px 6px;
    border-radius: 4px;
    letter-spacing: 0.5px;
  }
  .cz-palette-card-name {
    font-size: 0.86rem;
    font-weight: 600;
    color: var(--text);
    margin-bottom: 0.2rem;
  }
  .cz-palette-card-desc {
    font-size: 0.74rem;
    color: var(--text-3);
    line-height: 1.3;
  }
  .cz-palette-loading {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    padding: 2.5rem 0;
    color: var(--text-2);
    font-size: 0.9rem;
  }
  .cz-palette-footer {
    padding: 0.7rem 1.4rem;
    border-top: 1px solid var(--border);
    background: var(--surface2);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .cz-privacy-note {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.74rem;
    color: var(--text-3);
    font-weight: 500;
  }
  @media (max-width: 640px) {
    .cz-palette-dialog {
      top: auto;
      bottom: 0;
      left: 0;
      right: 0;
      transform: none;
      width: 100%;
      max-width: 100%;
      max-height: 92dvh;
      border-radius: 20px 20px 0 0;
      border-bottom: none;
    }
    .cz-palette-header {
      padding: 0.85rem 1rem;
    }
    .cz-palette-filename {
      max-width: 64vw;
      font-size: 0.94rem;
    }
    .cz-palette-body {
      padding: 1rem;
    }
    .cz-palette-accel {
      flex-wrap: wrap;
    }
    .cz-accel-text {
      white-space: normal;
      line-height: 1.3;
    }
    .cz-palette-footer {
      padding: 0.7rem 1rem calc(0.8rem + env(safe-area-inset-bottom, 0px));
      text-align: center;
    }
  }
</style>
