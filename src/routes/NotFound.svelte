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
