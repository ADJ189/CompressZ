<script lang="ts">
  import MacIcon from "../components/MacIcon.svelte";
  import { navigate } from "../router";
  import { HOME_TOOL_ENTRIES } from "../lib/toolRegistry";
  import { currentRoute } from "../store";

  let requestedPath = $state("");

  $effect(() => {
    const unsub = currentRoute.subscribe((r) => {
      requestedPath = r ? `/${r}` : "";
    });
    return unsub;
  });

  const suggestions = HOME_TOOL_ENTRIES.slice(0, 6);
</script>

<section class="page-enter cz-not-found" aria-labelledby="nf-title">
  <div class="cz-nf-card">
    <div class="cz-nf-icon">
      <MacIcon name="search" variant="squircle" squircleSize={44} />
    </div>
    <h1 id="nf-title" class="cz-nf-title">Page not found</h1>
    <p class="cz-nf-desc">
      {#if requestedPath}
        We couldn’t find a tool at <code class="cz-nf-path">{requestedPath}</code>.
      {:else}
        The page you requested doesn’t exist or may have moved.
      {/if}
      Pick a tool below or return home.
    </p>
    <div class="cz-nf-actions">
      <button
        type="button"
        class="cz-btn cz-btn-primary cz-btn-pill"
        onclick={() => navigate("")}
      >
        Back to Home
      </button>
      <button
        type="button"
        class="cz-btn cz-btn-ghost cz-btn-pill"
        onclick={() => navigate("docs")}
      >
        Browse Docs
      </button>
    </div>

    <div class="cz-nf-suggestions">
      <h2 class="cz-nf-sub">Popular tools</h2>
      <div class="cz-nf-grid">
        {#each suggestions as tool (tool.id)}
          <a
            href="/{tool.route}"
            class="cz-nf-link"
            data-nav={tool.route}
            onclick={(e) => {
              if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
                return;
              }
              e.preventDefault();
              navigate(tool.route);
            }}
          >
            <MacIcon name={tool.iconName} size={18} />
            <span>{tool.name}</span>
          </a>
        {/each}
      </div>
    </div>
  </div>
</section>

<style>
  .cz-not-found {
    width: 100%;
    max-width: 720px;
    margin: 0 auto;
    padding: 3rem 1.25rem 4rem;
  }
  .cz-nf-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--r-lg, 18px);
    padding: 2.25rem 1.5rem;
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1rem;
  }
  .cz-nf-title {
    font-family: var(--display);
    font-size: clamp(1.6rem, 4vw, 2.2rem);
    font-weight: 800;
    color: var(--text);
    margin: 0;
  }
  .cz-nf-desc {
    max-width: 52ch;
    color: var(--text-2);
    font-size: 0.96rem;
    line-height: 1.55;
    margin: 0;
  }
  .cz-nf-path {
    overflow-wrap: anywhere;
    word-break: break-word;
    background: var(--surface2);
    border: 1px solid var(--border);
    padding: 0.1rem 0.4rem;
    border-radius: var(--r-xs);
    font-family: var(--mono);
    font-size: 0.88em;
  }
  .cz-nf-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.6rem;
    justify-content: center;
    margin-top: 0.25rem;
  }
  .cz-nf-suggestions {
    width: 100%;
    margin-top: 1.25rem;
    padding-top: 1.25rem;
    border-top: 1px solid var(--border);
    text-align: left;
  }
  .cz-nf-sub {
    font-size: 0.9rem;
    font-weight: 700;
    color: var(--text-3);
    margin: 0 0 0.75rem;
  }
  .cz-nf-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    gap: 0.55rem;
  }
  .cz-nf-link {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    padding: 0.6rem 0.8rem;
    min-height: 40px;
    border-radius: var(--r, 10px);
    border: 1px solid var(--border);
    background: var(--surface2);
    color: var(--text);
    text-decoration: none;
    font-size: 0.9rem;
    font-weight: 500;
  }
  .cz-nf-link:hover {
    border-color: var(--accent, var(--border));
    background: var(--surface);
  }
  .cz-nf-link:focus-visible {
    outline: 2px solid var(--accent, #3b5bdb);
    outline-offset: 2px;
  }
</style>
