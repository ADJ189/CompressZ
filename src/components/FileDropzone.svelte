<script lang="ts">
  import MacIcon from "./MacIcon.svelte";
  import { isMacIconName } from "../lib/iconRegistry";

  interface Props {
    accept: string;
    icon?: string;
    title: string;
    subtitle: string;
    multiple?: boolean;
    hasFiles?: boolean;
    hintChips?: string[];
    compactLabel?: string;
    onFiles: (files: File[]) => void;
  }

  let {
    accept,
    icon = "pdf",
    title,
    subtitle,
    multiple = true,
    hasFiles = false,
    hintChips = [],
    compactLabel = "Add more files",
    onFiles,
  }: Props = $props();

  let useMacIcon = $derived(isMacIconName(icon));

  let isDragActive = $state(false);
  let fileInput: HTMLInputElement;

  let derivedChips = $derived.by(() => {
    if (hintChips.length > 0) return hintChips.slice(0, 5);
    const parts = accept
      .split(",")
      .map((s) => s.trim().replace(/^\./, "").replace(/^image\//, "").replace(/^video\//, "").replace(/^audio\//, "").replace(/^application\//, "").toUpperCase())
      .filter((s) => s && s !== "*" && !s.includes("*"));
    return Array.from(new Set(parts)).slice(0, 4);
  });

  function handleFileSelect(e: Event) {
    const input = e.target as HTMLInputElement;
    const files = Array.from(input.files ?? []).filter((f) => f.size > 0);
    if (files.length > 0) {
      onFiles(files);
    }
  }

  function handleDragOver(e: DragEvent) {
    e.preventDefault();
    isDragActive = true;
  }

  function handleDragLeave() {
    isDragActive = false;
  }

  function handleDrop(e: DragEvent) {
    e.preventDefault();
    isDragActive = false;
    const files = Array.from(e.dataTransfer?.files ?? []).filter((f) => f.size > 0);
    if (files.length > 0) {
      onFiles(files);
    }
  }

  const EXT_MIME_MAP: Record<string, string> = {
    ".pdf": "application/pdf",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".gif": "image/gif",
    ".heic": "image/heic",
    ".heif": "image/heif",
    ".jxl": "image/jxl",
    ".qoi": "image/qoi",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".bmp": "image/bmp",
    ".ico": "image/x-icon",
    ".json": "application/json",
    ".csv": "text/csv",
    ".xml": "application/xml",
    ".yaml": "text/yaml",
    ".yml": "text/yaml",
    ".txt": "text/plain",
    ".odt": "application/vnd.oasis.opendocument.text",
    ".ods": "application/vnd.oasis.opendocument.spreadsheet",
    ".odp": "application/vnd.oasis.opendocument.presentation",
    ".rtf": "application/rtf",
    ".epub": "application/epub+zip",
  };

  function isMimeCompatibleWithAccept(mime: string, acceptStr: string): boolean {
    const m = mime.split(";")[0].trim().toLowerCase();
    if (!m) return false;
    const tokens = acceptStr
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (tokens.length === 0 || tokens.includes("*/*")) {
      return true;
    }
    for (const tok of tokens) {
      if (tok === m) return true;
      if (tok.endsWith("/*") && m.startsWith(tok.slice(0, -1))) return true;
      if (tok.startsWith(".") && EXT_MIME_MAP[tok] === m) return true;
      if (tok === ".xml" && m === "text/xml") return true;
      if ((tok === ".yaml" || tok === ".yml") && m === "application/yaml") return true;
    }
    return false;
  }

  async function handlePasteClick(e: MouseEvent) {
    e.stopPropagation();
    try {
      const clip = navigator.clipboard as Clipboard & {
        read?: () => Promise<Array<{ types: readonly string[]; getType: (t: string) => Promise<Blob> }>>;
      };
      if (!clip?.read) {
        triggerBrowse();
        return;
      }
      const items = await clip.read();
      const collected: File[] = [];
      let idx = 0;
      for (const item of items) {
        const mime = item.types.find((t) => isMimeCompatibleWithAccept(t, accept));
        if (!mime) continue;
        const blob = await item.getType(mime);
        if (blob.size > 0) {
          const ext = mime.split("/")[1]?.split(";")[0] ?? "bin";
          collected.push(new File([blob], `pasted-${++idx}.${ext}`, { type: mime }));
        }
      }
      if (collected.length > 0) {
        onFiles(multiple ? collected : [collected[0]]);
      } else {
        triggerBrowse();
      }
    } catch {
      triggerBrowse();
    }
  }

  function triggerBrowse() {
    if (fileInput) {
      try {
        fileInput.value = "";
      } catch {
        // ignore
      }
      fileInput.click();
    }
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
  id="dz-mount"
  class="cz-dropzone {isDragActive ? 'is-drag-active' : ''} {hasFiles ? 'is-compact' : ''}"
  ondragover={handleDragOver}
  ondragleave={handleDragLeave}
  ondrop={handleDrop}
  onclick={triggerBrowse}
  role="region"
  aria-label="File upload area"
>
  <input
    bind:this={fileInput}
    type="file"
    {accept}
    {multiple}
    onchange={handleFileSelect}
    style="display: none"
  />

  {#if !hasFiles}
    <div class="cz-dz-content">
      {#if useMacIcon}
        <MacIcon name={icon} variant="squircle" squircleSize={54} strokeWidth={2.05} />
      {:else}
        <div class="cz-dz-squircle" aria-hidden="true">
          <span class="cz-dz-squircle-icon">{icon}</span>
        </div>
      {/if}
      <div class="cz-dz-headings">
        <h3 class="cz-dz-title">{title}</h3>
        <p class="cz-dz-sub">{subtitle}</p>
      </div>
      {#if derivedChips.length > 0}
        <div class="cz-dz-chips" aria-label="Supported formats">
          {#each derivedChips as chip (chip)}
            <span class="cz-dz-chip">{chip}</span>
          {/each}
        </div>
      {/if}
      <div class="cz-dz-actions">
        <button
          type="button"
          class="cz-btn cz-btn-primary cz-btn-pill"
          onclick={(e) => { e.stopPropagation(); triggerBrowse(); }}
        >
          <MacIcon name="upload" size={14} />
          Choose Files
        </button>
        <button
          type="button"
          class="cz-btn cz-btn-secondary cz-btn-pill cz-dz-paste-btn"
          title="Paste an image or file from clipboard"
          onclick={handlePasteClick}
        >
          <MacIcon name="clipboard" size={14} />
          Paste
        </button>
      </div>
    </div>
  {:else}
    <div class="cz-dz-compact">
      <span class="cz-dz-compact-icon" aria-hidden="true">
        <MacIcon name="plus" size={16} strokeWidth={2.2} />
      </span>
      <span class="cz-dz-compact-text">{compactLabel}</span>
      <button
        type="button"
        class="cz-btn cz-btn-secondary cz-btn-sm cz-btn-pill"
        onclick={(e) => { e.stopPropagation(); triggerBrowse(); }}
      >
        Browse
      </button>
    </div>
  {/if}
</div>

<style>
  .cz-dropzone {
    position: relative;
    border: 1.5px dashed var(--border-mid);
    border-radius: var(--r-xl);
    background: var(--material-chrome, var(--surface2));
    -webkit-backdrop-filter: blur(var(--chrome-blur, 18px)) saturate(1.3);
    backdrop-filter: blur(var(--chrome-blur, 18px)) saturate(1.3);
    box-shadow: var(--hairline, none), var(--shadow-sm);
    padding: 2rem 1.5rem;
    text-align: center;
    cursor: pointer;
    transition: border-color var(--t), background var(--t), box-shadow var(--t), transform var(--t);
  }
  @media (hover: hover) and (pointer: fine) {
    .cz-dropzone:hover {
      border-color: var(--highlight-border, var(--accent));
      background: var(--highlight-bg, var(--accent-soft));
      box-shadow: var(--hairline, none), var(--shadow-md);
    }
  }
  @media (max-width: 640px) {
    .cz-dropzone {
      padding: 1.35rem 1rem;
      border-radius: var(--r-lg);
    }
    .cz-dropzone.is-compact {
      padding: 0.72rem 0.9rem;
    }
    .cz-btn-pill {
      min-height: 42px;
    }
  }
  .cz-dropzone.is-drag-active {
    border-style: solid;
    border-color: var(--accent);
    background: var(--highlight-bg, var(--accent-soft));
    box-shadow: 0 0 0 3px var(--accent-glow), var(--shadow-md);
    transform: scale(1.005);
  }
  .cz-dropzone.is-compact {
    padding: 0.8rem 1.15rem;
    border-radius: var(--r);
  }
  .cz-dz-content {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.7rem;
    max-width: 490px;
    margin: 0 auto;
  }
  .cz-dz-squircle {
    width: 54px;
    height: 54px;
    border-radius: 15px;
    background: linear-gradient(155deg, var(--surface) 0%, var(--surface3, var(--bg2)) 100%);
    border: 1px solid var(--border-mid);
    box-shadow: var(--shadow-sm), inset 0 1px 0 rgba(255, 255, 255, 0.35);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .cz-dz-squircle-icon {
    font-size: 1.45rem;
    line-height: 1;
  }
  .cz-dz-title {
    font-family: var(--display);
    font-size: 1.06rem;
    font-weight: 700;
    letter-spacing: -0.015em;
    color: var(--text);
  }
  .cz-dz-sub {
    font-size: 0.82rem;
    color: var(--text-3);
    margin-top: 0.22rem;
    line-height: 1.45;
  }
  .cz-dz-chips {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 0.35rem;
  }
  .cz-dz-chip {
    font-family: var(--mono);
    font-size: 0.68rem;
    font-weight: 600;
    padding: 0.14rem 0.48rem;
    border-radius: 9999px;
    background: var(--surface);
    border: 1px solid var(--border);
    color: var(--text-3);
  }
  .cz-dz-actions {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-top: 0.15rem;
  }
  .cz-btn-pill {
    border-radius: 9999px;
    padding: 0.46rem 1.2rem;
  }
  .cz-dz-paste-btn {
    padding: 0.46rem 0.95rem;
  }
  .cz-dz-compact {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.7rem;
    flex-wrap: wrap;
  }
  .cz-dz-compact-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--accent-ink, var(--accent));
  }
  .cz-dz-compact-text {
    font-size: 0.85rem;
    font-weight: 500;
    color: var(--text-2);
  }
</style>
