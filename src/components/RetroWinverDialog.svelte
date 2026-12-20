<script lang="ts">
  import { supportsWasmSimd, supportsWebpCanvasEncode } from "../lib/browserProfile";
  import { resolveExecutionProfile } from "../lib/settings";
  import BrandMark from "./BrandMark.svelte";

  interface Props {
    open: boolean;
    onClose: () => void;
  }

  let { open, onClose }: Props = $props();
  const appVersion = typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "1.16.5";
  const profile = $derived(resolveExecutionProfile().browserProfile);
  const hasSimd = $derived(supportsWasmSimd());
  const hasWebp = $derived(supportsWebpCanvasEncode());
  const hasWebCodecs = $derived(typeof VideoEncoder !== "undefined");
  const hasWebGpu = $derived(typeof navigator !== "undefined" && "gpu" in navigator);
  const isIsolated = $derived(typeof crossOriginIsolated !== "undefined" && crossOriginIsolated);

  function handleKeydown(e: KeyboardEvent) {
    if (open && e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open}
  <div class="cz-winver-backdrop" role="presentation" onclick={onClose}>
    <div
      class="cz-winver-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="winver-title"
      tabindex="-1"
      onclick={(e) => e.stopPropagation()}
      onkeydown={handleKeydown}
    >
      <div class="cz-winver-titlebar">
        <span id="winver-title">About CompressZ — winver.exe</span>
        <button type="button" class="cz-winver-x" aria-label="Close winver dialog" onclick={onClose}>
          ✕
        </button>
      </div>
      <div class="cz-winver-body">
        <div class="cz-winver-banner">
          <BrandMark size={40} scheme="retro" effects={true} decorative />
          <div>
            <div class="cz-winver-name">CompressZ Workstation</div>
            <div class="cz-winver-ver">Version {appVersion} (Client-Side Build)</div>
          </div>
        </div>
        <hr class="cz-winver-rule" />
        <dl class="cz-winver-dl">
          <dt>Profile</dt>
          <dd>{profile.label}</dd>
          <dt>WASM SIMD</dt>
          <dd>{hasSimd ? "ENABLED" : "BASELINE"}</dd>
          <dt>WebCodecs</dt>
          <dd>{hasWebCodecs ? "DETECTED" : "FALLBACK"}</dd>
          <dt>WebGPU / WebP</dt>
          <dd>{hasWebGpu ? "GPU OK" : "CPU"} / {hasWebp ? "WebP OK" : "JPEG"}</dd>
          <dt>COOP/COEP</dt>
          <dd>{isIsolated ? "ISOLATED (MT)" : "SINGLE-THREAD"}</dd>
          <dt>Uploads</dt>
          <dd>0 BYTES (100% LOCAL)</dd>
        </dl>
        <div class="cz-winver-actions">
          <button type="button" class="cz-winver-ok" onclick={onClose}>OK</button>
        </div>
      </div>
    </div>
  </div>
{/if}

<style>
  .cz-winver-backdrop {
    position: fixed;
    inset: 0;
    z-index: 1200;
    background: rgba(0, 0, 0, 0.45);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1rem;
  }
  .cz-winver-dialog {
    width: min(410px, 94vw);
    font-family: var(--mono);
    background: var(--surface);
    color: var(--text);
    border: 2px solid var(--border-strong);
    box-shadow: var(--shadow-xl);
    padding: 3px;
  }
  .cz-winver-titlebar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 5px 8px;
    background: var(--accent);
    color: var(--accent-fg);
    font-size: 0.78rem;
    font-weight: 700;
  }
  .cz-winver-x {
    width: 22px;
    height: 22px;
    border: 1px solid var(--border-strong);
    background: var(--surface2);
    color: var(--text);
    cursor: pointer;
    font-size: 0.72rem;
    font-weight: 700;
    line-height: 1;
  }
  .cz-winver-body {
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .cz-winver-banner {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .cz-winver-name {
    font-weight: 800;
    font-size: 0.98rem;
  }
  .cz-winver-ver {
    font-size: 0.74rem;
    color: var(--text-3);
  }
  .cz-winver-rule {
    border: none;
    border-top: 1px solid var(--border);
    margin: 2px 0;
  }
  .cz-winver-dl {
    display: grid;
    grid-template-columns: 112px 1fr;
    gap: 5px 10px;
    font-size: 0.76rem;
    margin: 0;
  }
  .cz-winver-dl dt {
    color: var(--text-3);
    font-weight: 700;
  }
  .cz-winver-dl dd {
    margin: 0;
    color: var(--text);
    font-weight: 600;
  }
  .cz-winver-actions {
    display: flex;
    justify-content: flex-end;
    margin-top: 4px;
  }
  .cz-winver-ok {
    min-width: 84px;
    min-height: 32px;
    background: var(--surface2);
    color: var(--text);
    border: 1px solid var(--border-strong);
    box-shadow: var(--shadow-xs);
    font-family: var(--mono);
    font-weight: 700;
    font-size: 0.8rem;
    cursor: pointer;
  }
</style>
