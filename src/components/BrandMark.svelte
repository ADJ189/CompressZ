<script lang="ts">
  import type { ColorScheme } from "../lib/theme";
  import { getThemePersona } from "../lib/themePersona";
  import { SIGNATURE_LOGO_BG } from "../lib/themeEasterEggs";

  interface Props {
    size?: number;
    scheme?: ColorScheme;
    effects?: boolean;
    freePlay?: boolean;
    decorative?: boolean;
  }

  let {
    size = 24,
    scheme = "polished",
    effects = true,
    freePlay = false,
    decorative = false,
  }: Props = $props();

  const persona = $derived(getThemePersona(scheme));
  const ornament = $derived(effects ? persona.logoOrnament : "none");
  const radius = $derived(
    scheme === "retro" && effects ? 0 : scheme === "arcade" && effects ? 4 : 9,
  );
  // Signature CompressZ blue stays consistent across all themes; themes add overlays.
  const bgFill = SIGNATURE_LOGO_BG;
</script>

<span
  class="cz-brand-mark"
  class:is-retro={scheme === "retro" && effects}
  class:is-arcade={scheme === "arcade" && effects}
  class:is-origin={scheme === "origin" && effects}
  style="width: {size}px; height: {size}px;"
  data-ornament={ornament}
  aria-hidden={decorative ? "true" : undefined}
>
  <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    class="cz-brand-svg"
  >
    <rect width="32" height="32" rx={radius} fill={bgFill} />
    {#if ornament === "prism"}
      <path d="M6 3.5H26" stroke="rgba(255,255,255,0.48)" stroke-width="1.4" stroke-linecap="round" />
      <path d="M25 6.5L26 8.5L28 9.5L26 10.5L25 12.5L24 10.5L22 9.5L24 8.5Z" fill="rgba(255,255,255,0.72)" />
    {/if}
    {#if ornament === "retro-bevel"}
      <rect x="0.75" y="0.75" width="30.5" height="30.5" stroke="rgba(255,255,255,0.72)" stroke-width="1.5" />
    {/if}
    {#if ornament === "blueprint"}
      <path d="M4 9V4H9M23 4H28V9M28 23V28H23M9 28H4V23" stroke="rgba(255,255,255,0.52)" stroke-width="1.4" />
    {/if}
    {#if ornament === "arcade-1up"}
      <path d="M3 8V3H8M24 3H29V8M29 24V29H24M8 29H3V24" stroke="rgba(34,211,238,0.72)" stroke-width="1.5" />
    {/if}
    <path
      d="M8 13.5L12.5 9L17 13.5L21.5 9"
      stroke="white"
      stroke-width="2.3"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
    <path
      d="M8 18.5L12.5 14L17 18.5L21.5 14"
      stroke="white"
      stroke-width="2.3"
      stroke-linecap="round"
      stroke-linejoin="round"
      opacity="0.58"
    />
    <path
      d="M8 23L12.5 18.5L17 23L21.5 18.5"
      stroke="white"
      stroke-width="2.3"
      stroke-linecap="round"
      stroke-linejoin="round"
      opacity="0.26"
    />
  </svg>

  {#if ornament === "santa-cap"}
    <svg
      class="cz-ornament cz-ornament-cap"
      viewBox="0 0 42 36"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <path
        d="M5 23C8 7 24 1.5 36.5 14.5L30 22.5H5Z"
        fill="#dc2626"
        stroke="#7f1d1d"
        stroke-width="1.1"
        stroke-linejoin="round"
      />
      <path
        d="M17 9.5C23 7.5 29 10 34 16L29.5 21H20C21 16 19.5 12 17 9.5Z"
        fill="#b91c1c"
        opacity="0.55"
      />
      <rect
        x="2"
        y="20"
        width="28"
        height="7"
        rx="3.5"
        fill="#ffffff"
        stroke="#cbd5e1"
        stroke-width="0.9"
      />
      <circle
        cx="36"
        cy="17"
        r="4.4"
        fill="#ffffff"
        stroke="#cbd5e1"
        stroke-width="0.9"
      />
    </svg>
  {:else if ornament === "sprout"}
    <svg
      class="cz-ornament cz-ornament-sprout"
      viewBox="0 0 24 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <path d="M12 18V9" stroke="#365314" stroke-width="2" stroke-linecap="round" />
      <path d="M12 11C12 5 17 2.5 22 3C21.5 8 18 11.5 12 11Z" fill="#a3e635" stroke="#365314" stroke-width="1" />
      <path d="M12 12C10 6.5 5.5 4.5 2 6C3.5 10.5 7 13 12 12Z" fill="#84cc16" stroke="#365314" stroke-width="1" />
    </svg>
  {:else if ornament === "blossom"}
    <svg
      class="cz-ornament cz-ornament-blossom"
      viewBox="0 0 20 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <circle cx="10" cy="6" r="3.4" fill="#fda4af" />
      <circle cx="14" cy="10" r="3.4" fill="#fb7185" />
      <circle cx="10" cy="14" r="3.4" fill="#fda4af" />
      <circle cx="6" cy="10" r="3.4" fill="#fb7185" />
      <circle cx="10" cy="10" r="2" fill="#fff1f5" />
    </svg>
  {:else if ornament === "arcade-1up" && size >= 22}
    <span class="cz-ornament-1up" class:is-free={freePlay} aria-hidden="true">
      {freePlay ? "FREE" : "1UP"}
    </span>
  {/if}
</span>

<style>
  .cz-brand-mark {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    overflow: visible;
    line-height: 0;
    --cz-ornament-shadow: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.3));
  }
  :global(:root[data-theme="dark"]) .cz-brand-mark {
    --cz-ornament-shadow: drop-shadow(0 1px 3px rgba(0, 0, 0, 0.55));
  }
  .cz-brand-svg {
    display: block;
    width: 100%;
    height: 100%;
    border-radius: inherit;
  }
  .cz-brand-mark.is-retro .cz-brand-svg {
    box-shadow: inset -1px -1px #0a0a0a, inset 1px 1px #dfdfdf;
  }
  .cz-brand-mark.is-arcade .cz-brand-svg {
    box-shadow: 2px 2px 0 rgba(15, 23, 42, 0.72);
  }
  .cz-ornament {
    position: absolute;
    pointer-events: none;
    z-index: 2;
  }
  .cz-ornament-cap {
    width: 88%;
    height: 76%;
    top: -40%;
    right: -30%;
    transform: rotate(14deg);
    transform-origin: 45% 80%;
    filter: var(--cz-ornament-shadow);
  }
  .cz-ornament-sprout {
    width: 64%;
    height: 54%;
    top: -30%;
    right: -22%;
    filter: drop-shadow(0 1px 1px rgba(0, 0, 0, 0.2));
  }
  .cz-ornament-blossom {
    width: 50%;
    height: 50%;
    top: -20%;
    right: -20%;
    filter: drop-shadow(0 1px 2px rgba(190, 24, 93, 0.28));
  }
  .cz-ornament-1up {
    position: absolute;
    top: -6px;
    right: -10px;
    padding: 0 3px;
    border-radius: 2px;
    background: #fbbf24;
    color: #090616;
    border: 1px solid #090616;
    font-family: var(--mono);
    font-size: 7px;
    font-weight: 800;
    line-height: 11px;
    letter-spacing: 0.04em;
    pointer-events: none;
    z-index: 2;
  }
  .cz-ornament-1up.is-free {
    background: #4ade80;
    color: #031407;
  }
</style>
