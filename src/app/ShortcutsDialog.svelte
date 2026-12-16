<script lang="ts">
  import { tick } from "svelte";
  import MacIcon from "../components/MacIcon.svelte";

  interface Props {
    open: boolean;
    onClose: () => void;
  }

  let { open, onClose }: Props = $props();
  let dialogEl: HTMLElement | undefined = $state();
  let closeBtnEl: HTMLButtonElement | undefined = $state();
  let previousFocusEl: HTMLElement | null = null;

  const SHORTCUT_GROUPS = [
    {
      title: "Global Navigation",
      items: [
        { keys: ["⌘ / Ctrl", "K"], desc: "Open Spotlight Tools Palette" },
        { keys: ["⌘ / Ctrl", "U"], desc: "Open Universal File Drop & Action Router" },
        { keys: ["⌘ / Ctrl", "\\"], desc: "Toggle sidebar navigation rail" },
        { keys: ["Alt + Shift", "F"], desc: "Toggle Zen / Fullscreen workspace" },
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

  $effect(() => {
    if (open) {
      previousFocusEl =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      void tick().then(() => {
        closeBtnEl?.focus();
      });
    } else if (previousFocusEl) {
      const target = previousFocusEl;
      previousFocusEl = null;
      if (target.isConnected) {
        void tick().then(() => target.focus?.());
      }
    }
  });

  function handleKeydown(e: KeyboardEvent) {
    if (!open) return;
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === "Tab" && dialogEl) {
      const focusables = Array.from(
        dialogEl.querySelectorAll<HTMLElement>(
          "button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex='-1'])",
        ),
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open}
  <div class="cz-sc-backdrop" onclick={onClose} role="presentation"></div>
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
        <button
          type="button"
          class="cz-sc-dot cz-sc-dot-close"
          onclick={onClose}
          aria-label="Close shortcuts dialog"
        ></button>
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
        onclick={onClose}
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
    background: rgba(0, 0, 0, 0.45);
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
    background: var(--bg-card, #ffffff);
    color: var(--text, #111827);
    border: 1px solid var(--border, #e5e7eb);
    border-radius: 16px;
    box-shadow: 0 24px 64px rgba(0, 0, 0, 0.28);
    overflow: hidden;
    z-index: 1201;
  }

  .cz-sc-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.85rem 1.1rem;
    border-bottom: 1px solid var(--border, #e5e7eb);
    background: var(--bg-soft, #f9fafb);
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
    border: none;
    padding: 0;
    display: inline-block;
  }
  .cz-sc-dot-close { background: #ff5f57; cursor: pointer; }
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
  }

  .cz-sc-badge {
    font-size: 0.7rem;
    font-weight: 600;
    padding: 0.14rem 0.45rem;
    border-radius: 999px;
    background: var(--bg-tint, #eff6ff);
    color: var(--accent, #0071e3);
    border: 1px solid var(--border, #e5e7eb);
  }

  .cz-sc-close {
    width: 30px;
    height: 30px;
    border-radius: 8px;
    border: 1px solid var(--border, #e5e7eb);
    background: var(--bg-card, #ffffff);
    color: var(--text-2, #4b5563);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }
  .cz-sc-close:focus-visible {
    outline: 2px solid var(--accent, #0071e3);
    outline-offset: 2px;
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
    color: var(--text-3, #6b7280);
  }

  .cz-sc-list {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--border, #e5e7eb);
    border-radius: 12px;
    overflow: hidden;
  }

  .cz-sc-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.6rem 0.85rem;
    border-bottom: 1px solid var(--border, #e5e7eb);
    background: var(--bg-card, #ffffff);
  }
  .cz-sc-row:last-child {
    border-bottom: none;
  }

  .cz-sc-desc {
    font-size: 0.84rem;
    color: var(--text, #111827);
    overflow-wrap: break-word;
  }

  .cz-sc-keys {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    flex-shrink: 0;
  }

  .cz-sc-kbd {
    font-family: var(--font-mono, monospace);
    font-size: 0.72rem;
    font-weight: 600;
    padding: 0.16rem 0.42rem;
    border-radius: 6px;
    border: 1px solid var(--border, #d1d5db);
    background: var(--bg-soft, #f3f4f6);
    color: var(--text, #111827);
    box-shadow: 0 1px 0 rgba(0, 0, 0, 0.08);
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
  }
</style>
