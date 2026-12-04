<script lang="ts">
  import { evaluatePassphraseStrength } from "../lib/passphraseStrength";

  let { passphrase = "" }: { passphrase?: string } = $props();

  const strength = $derived(evaluatePassphraseStrength(passphrase));
  const fillPct = $derived(
    strength.score === 0 ? 0 : strength.score === 1 ? 25 : strength.score === 2 ? 50 : strength.score === 3 ? 75 : 100,
  );
  const toneClass = $derived(
    strength.score <= 1 ? "is-weak" : strength.score === 2 ? "is-fair" : strength.score === 3 ? "is-strong" : "is-very-strong",
  );
</script>

{#if passphrase.length > 0}
  <div class="cz-pw-meter" aria-live="polite">
    <div class="cz-pw-meter-track" role="progressbar" aria-valuemin={0} aria-valuemax={4} aria-valuenow={strength.score} aria-label="Passphrase strength">
      <div class="cz-pw-meter-fill {toneClass}" style="width: {fillPct}%"></div>
    </div>
    <div class="cz-pw-meter-meta">
      <span class="cz-pw-meter-label {toneClass}">{strength.label}</span>
      <span class="cz-pw-meter-bits">~{strength.entropyBits} bits entropy</span>
    </div>
    {#if strength.hints.length > 0 && strength.score < 3}
      <p class="cz-pw-meter-hint">{strength.hints[0]}</p>
    {/if}
  </div>
{/if}

<style>
  .cz-pw-meter {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    margin-top: 0.35rem;
    width: 100%;
  }
  .cz-pw-meter-track {
    height: 6px;
    width: 100%;
    border-radius: 999px;
    background: var(--border);
    overflow: hidden;
  }
  .cz-pw-meter-fill {
    height: 100%;
    border-radius: 999px;
    transition: width var(--t-fast), background-color var(--t-fast);
  }
  .cz-pw-meter-fill.is-weak {
    background: #dc2626;
  }
  .cz-pw-meter-fill.is-fair {
    background: #d97706;
  }
  .cz-pw-meter-fill.is-strong {
    background: #16a34a;
  }
  .cz-pw-meter-fill.is-very-strong {
    background: var(--brand, #059669);
  }
  .cz-pw-meter-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 0.78rem;
    gap: 0.5rem;
  }
  .cz-pw-meter-label {
    font-weight: 700;
  }
  .cz-pw-meter-label.is-weak {
    color: #dc2626;
  }
  .cz-pw-meter-label.is-fair {
    color: #d97706;
  }
  .cz-pw-meter-label.is-strong,
  .cz-pw-meter-label.is-very-strong {
    color: var(--brand, #059669);
  }
  .cz-pw-meter-bits {
    color: var(--text-3);
    font-variant-numeric: tabular-nums;
  }
  .cz-pw-meter-hint {
    margin: 0;
    font-size: 0.76rem;
    color: var(--text-2);
  }
  @media (prefers-reduced-motion: reduce) {
    .cz-pw-meter-fill {
      transition: none;
    }
  }
</style>
