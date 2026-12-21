<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import MacIcon from "../components/MacIcon.svelte";

  interface Props {
    open: boolean;
    onClose: () => void;
    returnFocusTo?: HTMLElement | null;
  }

  let { open, onClose, returnFocusTo }: Props = $props();
  let dialogEl: HTMLElement | undefined = $state();
  let closeBtnEl: HTMLButtonElement | undefined = $state();
  let previousFocusEl: HTMLElement | null = null;
  let focusRestored = false;

  const SHORTCUT_GROUPS = [
    {
      title: "Global Navigation",
      items: [
        { keys: ["⌘ / Ctrl", "K"], desc: "Open Spotlight Tools Palette" },
        { keys: ["⌘ / Ctrl", "U"], desc: "Open Universal File Drop & Action Router" },
        { keys: ["⌘ / Ctrl", "\\"], desc: "Toggle Zen Compact Chrome (hide top bar / rail)" },
        { keys: ["Alt + Shift", "F"], desc: "Toggle fullscreen workspace width" },
        { keys: ["Alt + Shift", "V"], desc: "Toggle vertical sidebar / horizontal tabs" },
        { keys: ["?"], desc: "Show or hide this keyboard shortcuts sheet" },
        { keys: ["Esc"], desc: "Close open dialog, mega menu, or viewer" },
      ],
    },
    {
      title: "Spotlight & Navigation",
      items: [
        { keys: ["↑", "↓"], desc: "Move highlight through filtered tools in Spotlight" },
        { keys: ["Enter"], desc: "Launch the highlighted tool immediately" },
        { keys: ["←", "→"], desc: "Switch category tabs cleanly with roving focus" },
        { keys: ["Home", "End"], desc: "Jump to first or last tab inside a tablist" },
      ],
    },
    {
      title: "Studio & Canvas",
      items: [
        { keys: ["Space / Drag"], desc: "Inspect comparison or pan zoomed preview canvas" },
        { keys: ["Tab"], desc: "Cycle forward through accessible tool controls" },
      ],
    },
  ] as const;

  function restoreFocus() {
    if (focusRestored) return;
    const target = returnFocusTo ?? previousFocusEl;
    previousFocusEl = null;
    if (target && target.isConnected) {
      focusRestored = true;
      void tick().then(() => target.focus?.());
    }
  }

  function closeDialog() {
    onClose();
    restoreFocus();
  }

  onDestroy(() => {
    restoreFocus();
  });

  $effect(() => {
    if (open) {
      focusRestored = false;
      previousFocusEl =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      void tick().then(() => {
        closeBtnEl?.focus();
      });
    } else {
      restoreFocus();
    }
  });

  function isVisibleFocusable(el: HTMLElement): boolean {
    if (el.closest('[aria-hidden="true"]')) return false;
    if (el.getClientRects().length === 0) return false;
    return getComputedStyle(el).visibility !== "hidden";
  }

  function handleKeydown(e: KeyboardEvent) {
    if (!open || e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      closeDialog();
      return;
    }
    if (e.key === "Tab" && dialogEl) {
      const focusables = Array.from(
        dialogEl.querySelectorAll<HTMLElement>(
          "button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex='-1'])",
        ),
      ).filter(isVisibleFocusable);
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      } else if (!dialogEl.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open}
  <div class="cz-sc-backdrop" onclick={closeDialog} role="presentation"></div>
  <div
    bind:this={dialogEl}
    class="cz-sc-dialog"
    role="dialog"
    aria-modal="true"
    aria-labelledby="cz-shortcuts-title"
    tabindex="-1"
  >
    <div class="cz-sc-header">
      <div class="cz-sc-traffic" aria-hidden="true">
        <span class="cz-sc-dot cz-sc-dot-close"></span>
        <span class="cz-sc-dot cz-sc-dot-min"></span>
        <span class="cz-sc-dot cz-sc-dot-zoom"></span>
      </div>
      <div class="cz-sc-title-row">
        <h2 id="cz-shortcuts-title" class="cz-sc-title">Keyboard Shortcuts</h2>
        <span class="cz-sc-badge">Accessibility · WCAG 2.2 AA</span>
      </div>
      <button
        bind:this={closeBtnEl}
        type="button"
        class="cz-sc-close"
        aria-label="Close shortcuts dialog"
        onclick={closeDialog}
      >
        <MacIcon name="close" size={13} strokeWidth={2.4} />
      </button>
    </div>

    <div class="cz-sc-body">
      {#each SHORTCUT_GROUPS as group}
        <section class="cz-sc-group" aria-label={group.title}>
          <h3 class="cz-sc-group-title">{group.title}</h3>
          <div class="cz-sc-list">
            {#each group.items as item}
              <div class="cz-sc-row">
                <span class="cz-sc-desc">{item.desc}</span>
                <span class="cz-sc-keys" aria-label={item.keys.join(" + ")}>
                  {#each item.keys as key}
                    <kbd class="cz-sc-kbd">{key}</kbd>
                  {/each}
                </span>
              </div>
            {/each}
          </div>
        </section>
      {/each}
    </div>
  </div>
{/if}

<style>
  .cz-sc-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.5);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    z-index: 1200;
  }

  .cz-sc-dialog {
    position: fixed;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    width: min(560px, calc(100vw - 24px));
    max-height: min(82dvh, 640px);
    display: flex;
    flex-direction: column;
    background: var(--surface);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 16px;
    box-shadow: var(--shadow-xl, 0 24px 64px rgba(0, 0, 0, 0.32));
    overflow: hidden;
    z-index: 1201;
  }

  .cz-sc-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.85rem 1.1rem;
    border-bottom: 1px solid var(--border);
    background: var(--surface2);
  }

  .cz-sc-traffic {
    display: flex;
    align-items: center;
    gap: 7px;
  }

  .cz-sc-dot {
    width: 12px;
    height: 12px;
    border-radius: 999px;
    display: inline-block;
  }
  .cz-sc-dot-close { background: #ff5f57; }
  .cz-sc-dot-min { background: #febc2e; }
  .cz-sc-dot-zoom { background: #28c840; }

  .cz-sc-title-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
    min-width: 0;
  }

  .cz-sc-title {
    margin: 0;
    font-size: 0.96rem;
    font-weight: 700;
    letter-spacing: -0.015em;
    color: var(--text);
  }

  .cz-sc-badge {
    font-size: 0.72rem;
    font-weight: 600;
    padding: 0.14rem 0.48rem;
    border-radius: 999px;
    background: var(--accent-soft);
    color: var(--accent-ink, var(--accent));
    border: 1px solid var(--border);
  }

  .cz-sc-close {
    width: 32px;
    height: 32px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-2);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }
  .cz-sc-close:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: 2px;
  }

  @media (pointer: coarse) {
    .cz-sc-close {
      min-width: 44px;
      min-height: 44px;
    }
  }

  .cz-sc-body {
    overflow-y: auto;
    padding: 1rem 1.15rem 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 1.1rem;
  }

  .cz-sc-group-title {
    margin: 0 0 0.5rem;
    font-size: 0.74rem;
    font-weight: 700;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: var(--text-3);
  }

  .cz-sc-list {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--border);
    border-radius: 12px;
    overflow: hidden;
  }

  .cz-sc-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.35rem 0.75rem;
    padding: 0.62rem 0.85rem;
    border-bottom: 1px solid var(--border);
    background: var(--surface);
  }
  .cz-sc-row:last-child {
    border-bottom: none;
  }

  .cz-sc-desc {
    font-size: 0.84rem;
    color: var(--text);
    overflow-wrap: break-word;
  }

  .cz-sc-keys {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    flex-shrink: 0;
  }

  .cz-sc-kbd {
    font-family: var(--mono, monospace);
    font-size: 0.72rem;
    font-weight: 600;
    padding: 0.18rem 0.45rem;
    border-radius: 6px;
    border: 1px solid var(--border-mid, var(--border));
    background: var(--surface2);
    color: var(--text);
    box-shadow: 0 1px 0 rgba(0, 0, 0, 0.14);
  }

  @media (max-width: 520px) {
    .cz-sc-dialog {
      top: auto;
      bottom: 0;
      left: 0;
      right: 0;
      transform: none;
      width: 100%;
      border-radius: 18px 18px 0 0;
      border-bottom: none;
    }
    .cz-sc-traffic {
      display: none;
    }
    .cz-sc-body {
      padding: 0.9rem 1rem calc(1.25rem + env(safe-area-inset-bottom, 0px));
    }
  }
</style>
