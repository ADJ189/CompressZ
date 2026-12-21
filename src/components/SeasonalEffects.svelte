<script lang="ts">
  import { onMount } from "svelte";
  import type { ColorScheme } from "../lib/theme";
  import { resolveExecutionProfile } from "../lib/settings";

  interface Props {
    scheme: ColorScheme;
    enabled: boolean;
  }

  let { scheme, enabled }: Props = $props();
  let canvasEl: HTMLCanvasElement | undefined = $state();
  let reducedMotion = $state(false);
  let highContrast = $state(false);

  onMount(() => {
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const syncPrefs = () => {
      reducedMotion = Boolean(mq?.matches);
      highContrast = document.documentElement.dataset.highContrast === "true";
    };
    syncPrefs();
    mq?.addEventListener?.("change", syncPrefs);
    const mo = new MutationObserver(syncPrefs);
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-high-contrast"],
    });
    return () => {
      mq?.removeEventListener?.("change", syncPrefs);
      mo.disconnect();
    };
  });

  $effect(() => {
    if (!enabled || scheme !== "christmas" || reducedMotion || !canvasEl) return;
    const canvas = canvasEl;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const ui = resolveExecutionProfile().browserProfile.ui;
    const flakeCount = ui.maxSnowflakes;
    const dprCap = ui.canvasEffectDprCap;

    let width = 0;
    let height = 0;
    let rafId = 0;
    let destroyed = false;
    let lastTime = 0;

    interface Flake {
      x: number;
      y: number;
      r: number;
      vy: number;
      drift: number;
      phase: number;
      alpha: number;
    }

    const flakes: Flake[] = [];

    function resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, dprCap);
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function seedFlakes() {
      flakes.length = 0;
      for (let i = 0; i < flakeCount; i++) {
        flakes.push({
          x: Math.random() * width,
          y: Math.random() * height,
          r: 1.1 + Math.random() * 2.1,
          vy: 14 + Math.random() * 24,
          drift: 8 + Math.random() * 14,
          phase: Math.random() * Math.PI * 2,
          alpha: 0.28 + Math.random() * 0.42,
        });
      }
    }

    function tick(now: number) {
      if (destroyed || document.hidden) {
        rafId = 0;
        return;
      }
      const dt = lastTime ? Math.min(0.05, (now - lastTime) / 1000) : 0.016;
      lastTime = now;

      const isDark = document.documentElement.getAttribute("data-theme") === "dark";
      ctx!.clearRect(0, 0, width, height);
      ctx!.fillStyle = isDark ? "rgb(240, 249, 255)" : "rgb(148, 163, 184)";

      for (const f of flakes) {
        f.y += f.vy * dt;
        f.phase += dt * 0.9;
        const x = f.x + Math.sin(f.phase) * f.drift;
        if (f.y > height + 6) {
          f.y = -6;
          f.x = Math.random() * width;
        }
        ctx!.globalAlpha = isDark ? f.alpha : f.alpha * 0.55;
        ctx!.beginPath();
        ctx!.arc(x, f.y, f.r, 0, Math.PI * 2);
        ctx!.fill();
      }
      ctx!.globalAlpha = 1;
      rafId = requestAnimationFrame(tick);
    }

    function start() {
      if (!rafId && !document.hidden && !destroyed) {
        lastTime = 0;
        rafId = requestAnimationFrame(tick);
      }
    }

    function stop() {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    }

    function handleVisibility() {
      if (document.hidden) stop();
      else start();
    }

    resize();
    seedFlakes();
    start();

    window.addEventListener("resize", resize, { passive: true });
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      destroyed = true;
      stop();
      window.removeEventListener("resize", resize);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  });
</script>

{#if enabled && !highContrast}
  {#if scheme === "christmas" && !reducedMotion}
    <canvas
      bind:this={canvasEl}
      class="cz-fx-layer cz-fx-snow"
      aria-hidden="true"
    ></canvas>
  {:else if scheme === "retro"}
    <div class="cz-fx-layer cz-fx-crt" aria-hidden="true"></div>
  {:else if scheme === "arcade"}
    <div class="cz-fx-layer cz-fx-arcade-grid" aria-hidden="true"></div>
  {/if}
{/if}

<style>
  .cz-fx-layer {
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 60;
  }
  .cz-fx-snow {
    z-index: 5;
  }
  .cz-fx-crt {
    display: none;
  }
  :global(:root[data-theme="dark"]) .cz-fx-crt {
    display: block;
    z-index: 4;
    background:
      repeating-linear-gradient(
        to bottom,
        transparent 0px,
        transparent 2px,
        rgba(0, 0, 0, 0.06) 2px,
        rgba(0, 0, 0, 0.06) 4px
      ),
      radial-gradient(
        ellipse at 50% 50%,
        transparent 68%,
        rgba(0, 8, 2, 0.18) 100%
      );
  }
  .cz-fx-arcade-grid {
    z-index: 0;
    opacity: 0.14;
    background-image:
      linear-gradient(to right, color-mix(in oklab, var(--accent) 16%, transparent) 1px, transparent 1px),
      linear-gradient(to bottom, color-mix(in oklab, var(--accent) 16%, transparent) 1px, transparent 1px);
    background-size: 36px 36px;
    mask-image: radial-gradient(ellipse at 50% 0%, black 18%, transparent 75%);
    -webkit-mask-image: radial-gradient(ellipse at 50% 0%, black 18%, transparent 75%);
  }
  @media (prefers-reduced-motion: reduce) {
    .cz-fx-snow,
    .cz-fx-crt,
    .cz-fx-arcade-grid {
      display: none !important;
    }
  }
</style>
