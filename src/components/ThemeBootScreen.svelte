<script lang="ts">
  import { onMount } from "svelte";
  import type { ColorScheme } from "../lib/theme";
  import { getThemePersona } from "../lib/themePersona";
  import BrandMark from "./BrandMark.svelte";

  interface Props {
    open: boolean;
    scheme: ColorScheme;
    onClose: () => void;
  }

  let { open, scheme, onClose }: Props = $props();
  const persona = $derived(getThemePersona(scheme));

  let pct = $state(12);
  let ramKb = $state(8192);

  $effect(() => {
    if (!open) return;
    pct = 12;
    ramKb = 8192;
    const reduced = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
    const totalMs = reduced ? 350 : Math.max(850, persona.bootDurationMs);
    const started = performance.now();

    const tick = setInterval(() => {
      const ratio = Math.min(1, (performance.now() - started) / totalMs);
      pct = Math.round(12 + ratio * 88);
      ramKb = Math.round(8192 + ratio * (65536 - 8192));
      if (ratio >= 1) {
        clearInterval(tick);
      }
    }, 55);

    const closeTimer = setTimeout(() => {
      onClose();
    }, totalMs + 220);

    return () => {
      clearInterval(tick);
      clearTimeout(closeTimer);
    };
  });

  function handleKeydown(e: KeyboardEvent) {
    if (open && (e.key === "Escape" || e.key === " " || e.key === "Enter")) {
      e.preventDefault();
      onClose();
    }
  }

  onMount(() => {
    window.addEventListener("keydown", handleKeydown);
    return () => window.removeEventListener("keydown", handleKeydown);
  });
</script>

{#if open}
  <div
    class="cz-boot-overlay"
    data-boot-scheme={scheme}
    role="dialog"
    aria-modal="true"
    aria-label="Theme boot intro"
    tabindex="-1"
    onclick={onClose}
    onkeydown={handleKeydown}
  >
    {#if scheme === "retro"}
      <div class="cz-boot-retro">
        <div class="cz-boot-retro-bar">
          <span>COMPRESSZ BIOS / 98</span>
          <span>[_] [□] [X]</span>
        </div>
        <div class="cz-boot-retro-body">
          <div>COMPRESSZ WORKSTATION v2.6 — LOCAL ONLY</div>
          <div>WASM RAM CHECK: {ramKb}K OK</div>
          <div>LOADING "COMPRESSZ",8,1… {pct >= 100 ? "READY." : "SEARCHING…"}<span class="cz-boot-cursor"></span></div>
          <div class="cz-boot-track">
            <div class="cz-boot-fill" style="width: {pct}%"></div>
          </div>
          <div class="cz-boot-skip">Click or press Esc to skip</div>
        </div>
      </div>
    {:else if scheme === "arcade"}
      <div class="cz-boot-arcade">
        <div class="cz-boot-arcade-top">
          <BrandMark size={40} scheme="arcade" effects={true} decorative />
          <div class="cz-boot-marquee">COMPRESSZ</div>
        </div>
        <div class="cz-boot-coin">{pct >= 100 ? "READY!" : "INSERT COIN"}</div>
        <div class="cz-boot-arcade-meter">
          <div class="cz-boot-arcade-fill" style="width: {pct}%"></div>
        </div>
        <div class="cz-boot-skip">1UP · CREDIT 01 · PRESS ESC OR TAP</div>
      </div>
    {:else}
      <div class="cz-boot-festive">
        <BrandMark size={64} {scheme} effects={true} decorative />
        <div class="cz-boot-festive-title">CompressZ</div>
        <div class="cz-boot-festive-sub">
          {scheme === "christmas" ? "Preparing your holiday workshop…" : "Starting local workspace…"}
        </div>
        <div class="cz-boot-skip">Tap or press Esc to continue</div>
      </div>
    {/if}
  </div>
{/if}

<style>
  .cz-boot-overlay {
    position: fixed;
    inset: 0;
    z-index: 10000;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1.5rem;
    background: var(--bg);
    color: var(--text);
    cursor: pointer;
  }
  .cz-boot-retro {
    width: min(460px, 92vw);
    font-family: var(--mono);
    background: var(--surface);
    color: var(--text);
    border: 2px solid var(--border-strong);
    box-shadow: var(--shadow-lg);
    padding: 4px;
  }
  .cz-boot-retro-bar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 5px 10px;
    background: var(--accent);
    color: var(--accent-fg);
    font-size: 0.78rem;
    font-weight: 700;
  }
  .cz-boot-retro-body {
    padding: 14px 12px;
    font-size: 0.82rem;
    line-height: 1.65;
  }
  .cz-boot-track {
    margin-top: 10px;
    height: 16px;
    border: 1px solid currentColor;
    padding: 2px;
  }
  .cz-boot-fill {
    height: 100%;
    background: repeating-linear-gradient(90deg, var(--accent) 0 10px, transparent 10px 13px);
    transition: width 60ms linear;
  }
  .cz-boot-cursor {
    display: inline-block;
    width: 8px;
    height: 13px;
    background: currentColor;
    vertical-align: middle;
    margin-left: 4px;
    animation: czBootBlink 0.7s steps(1, start) infinite;
  }
  .cz-boot-arcade {
    width: min(400px, 90vw);
    padding: 1.8rem 1.5rem;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.9rem;
    font-family: var(--mono);
    background: var(--surface);
    border: 3px solid var(--accent);
    box-shadow: 6px 6px 0 var(--border-strong);
    border-radius: 4px;
  }
  .cz-boot-arcade-top {
    display: flex;
    align-items: center;
    gap: 0.85rem;
  }
  .cz-boot-marquee {
    font-size: 1.45rem;
    font-weight: 800;
    letter-spacing: 0.14em;
    color: var(--accent-ink);
  }
  .cz-boot-coin {
    font-size: 0.9rem;
    font-weight: 700;
    letter-spacing: 0.18em;
    color: var(--amber, #f59e0b);
    animation: czBootBlink 0.6s steps(1, start) infinite;
  }
  .cz-boot-arcade-meter {
    width: 100%;
    height: 16px;
    border: 2px solid var(--border-strong);
    padding: 2px;
    background: var(--bg2);
  }
  .cz-boot-arcade-fill {
    height: 100%;
    background: repeating-linear-gradient(90deg, var(--accent) 0 10px, transparent 10px 13px);
    transition: width 60ms linear;
  }
  .cz-boot-festive {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.75rem;
    text-align: center;
    padding: 2rem;
  }
  .cz-boot-festive-title {
    font-family: var(--display);
    font-size: 1.65rem;
    font-weight: 800;
    color: var(--accent-ink);
  }
  .cz-boot-festive-sub {
    font-size: 0.9rem;
    color: var(--text-2);
  }
  .cz-boot-skip {
    margin-top: 0.5rem;
    font-size: 0.72rem;
    color: var(--text-3);
    opacity: 0.85;
  }
  @keyframes czBootBlink {
    0%, 49% { opacity: 1; }
    50%, 100% { opacity: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    .cz-boot-cursor,
    .cz-boot-coin {
      animation: none;
    }
  }
</style>
