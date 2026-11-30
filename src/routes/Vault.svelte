<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import HubHeader from "../components/HubHeader.svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import ProgressStatus from "../components/ProgressStatus.svelte";
  import MacIcon from "../components/MacIcon.svelte";
  import {
    encryptFileAesGcm,
    decryptFileAesGcm,
    encryptStreamAesGcm,
    decryptStreamAesGcm,
    isCz25StreamHeader,
    MAX_AUTO_LEGACY_COLLISION_BYTES,
  } from "../lib/fileEncryption";
  import {
    saveBlobViaPickerOrDownload,
    stageProducerToTempBlob,
    triggerBlobDownload,
    tryOpenSaveFilePicker,
    writeProducerToPickerHandle,
    type SavePickerHandle,
  } from "../lib/opfsStream";
  import { runScheduled } from "../lib/resourceManager";
  import { acquireWakeLock } from "../lib/wakeLock";
  import { entryError } from "../lib/engineError";
  import { formatBytes } from "../lib/types";
  import { consumeStagedUniversalFile, currentRoute, stagedUniversalFile } from "../store";
  import { navigate } from "../router";
  import { toast } from "../toast";

  const ARCHIVE_HUB_TOOLS = [
    { id: "tools/archives", name: "Archives & 7-Zip", icon: "archive", desc: "ZIP, 7z, TAR & GZIP" },
    { id: "tools/vault", name: "Encrypted Vault", icon: "security", desc: "AES-256-GCM lock" },
  ];

  // Encryption switches to CZ25S 4 MiB chunked streaming above 16 MiB; CZ25S files always
  // decrypt in chunks, while 16 MiB also controls staged disk output for legacy CZ25 files.
  const STREAMING_THRESHOLD = 16 * 1024 * 1024;

  let mode = $state<"encrypt" | "decrypt">("encrypt");
  let targetFile = $state<File | null>(null);
  let passphrase = $state("");
  let confirmPassphrase = $state("");
  let showPassphrase = $state(false);
  let forceStreamToDisk = $state(false);

  let isBusy = $state(false);
  let isInspecting = $state(false);
  let isSaving = $state(false);
  let progress = $state(0);
  let statusMessage = $state("");
  let errorMsg = $state<string | null>(null);
  let canRetryLegacy = $state(false);
  let resultInfo = $state<{
    filename: string;
    bytes: number;
    formatNote: string;
    blob: Blob | null;
    streamed?: boolean;
    cleanup?: () => Promise<void>;
  } | null>(null);

  let inspectSeq = 0;
  let activeRunId = 0;
  let saveInFlightCount = 0;
  const deferredCleanups: Array<() => Promise<void>> = [];
  let encryptTabEl = $state<HTMLButtonElement | undefined>(undefined);
  let decryptTabEl = $state<HTMLButtonElement | undefined>(undefined);

  function clearResultInfo(allowDeferredOnDestroy = false) {
    const prevCleanup = resultInfo?.cleanup;
    resultInfo = null;
    if (!prevCleanup) return;
    if (saveInFlightCount > 0) {
      deferredCleanups.push(prevCleanup);
      return;
    }
    if (!allowDeferredOnDestroy || saveInFlightCount === 0) {
      void prevCleanup().catch(() => {});
    }
  }

  onDestroy(() => {
    inspectSeq++;
    activeRunId++;
    clearResultInfo(true);
  });

  function selectMode(next: "encrypt" | "decrypt", focusTab = false) {
    if (isBusy) return;
    inspectSeq++;
    isInspecting = false;
    mode = next;
    errorMsg = null;
    canRetryLegacy = false;
    clearResultInfo();
    if (focusTab) {
      (next === "encrypt" ? encryptTabEl : decryptTabEl)?.focus();
    }
  }

  function handleTabKeydown(e: KeyboardEvent) {
    if (isBusy) return;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      selectMode(mode === "encrypt" ? "decrypt" : "encrypt", true);
    } else if (e.key === "Home") {
      e.preventDefault();
      selectMode("encrypt", true);
    } else if (e.key === "End") {
      e.preventDefault();
      selectMode("decrypt", true);
    }
  }

  async function inspectAndSelect(file: File) {
    if (isBusy) return;
    const mySeq = ++inspectSeq;
    const modeAtStart = mode;
    targetFile = file;
    isInspecting = true;
    errorMsg = null;
    canRetryLegacy = false;
    clearResultInfo();
    try {
      const head = new Uint8Array(await file.slice(0, 5).arrayBuffer());
      if (mySeq !== inspectSeq || targetFile !== file || mode !== modeAtStart || isBusy) {
        return;
      }
      const magic = new TextDecoder().decode(head);
      if (magic.startsWith("CZ25") || file.name.toLowerCase().endsWith(".cz25")) {
        mode = "decrypt";
      }
    } catch {
      if (mySeq !== inspectSeq || targetFile !== file || mode !== modeAtStart || isBusy) {
        return;
      }
      if (file.name.toLowerCase().endsWith(".cz25")) {
        mode = "decrypt";
      }
    } finally {
      if (mySeq === inspectSeq) {
        isInspecting = false;
      }
    }
  }

  function isVaultRoute(route: string | null | undefined): boolean {
    return route === "tools/vault" || route === "vault";
  }

  function applyQueryMode() {
    if (isBusy || typeof window === "undefined") return;
    const qMode = new URLSearchParams(window.location.search).get("mode");
    if (qMode === "decrypt" || qMode === "encrypt") {
      inspectSeq++;
      isInspecting = false;
      mode = qMode;
    }
  }

  function applyStaged() {
    if (isBusy) return;
    const staged = consumeStagedUniversalFile("tools/vault");
    if (staged?.file) {
      if (staged.actionId === "encrypt-vault" || staged.actionId === "decrypt-vault") {
        inspectSeq++;
        isInspecting = false;
        mode = staged.actionId === "encrypt-vault" ? "encrypt" : "decrypt";
        targetFile = staged.file;
        errorMsg = null;
        canRetryLegacy = false;
        clearResultInfo();
      } else {
        void inspectAndSelect(staged.file);
      }
    }
  }

  onMount(() => {
    applyQueryMode();
    applyStaged();

    let prevRoute = currentRoute.get();
    const unsubRoute = currentRoute.subscribe((r) => {
      const enteredRoute = r !== prevRoute;
      prevRoute = r;
      if (isVaultRoute(r)) {
        if (enteredRoute) applyQueryMode();
        applyStaged();
      }
    });
    const unsubStaged = stagedUniversalFile.subscribe((item) => {
      if (item && isVaultRoute(currentRoute.get())) {
        applyStaged();
      }
    });
    return () => {
      unsubRoute();
      unsubStaged();
    };
  });

  function decryptedName(name: string): string {
    if (/\.cz25$/i.test(name)) {
      const stripped = name.replace(/\.cz25$/i, "");
      return stripped || "unlocked-file";
    }
    return `decrypted-${name}`;
  }

  async function handleRun(forceLegacyRetry = false) {
    // Capture a complete input snapshot before any await so later UI edits cannot mutate this job.
    const snapshotFile = targetFile;
    if (!snapshotFile || isBusy || isInspecting) return;
    const snapshotMode = mode;
    const snapshotPassphrase = passphrase;
    const snapshotConfirm = confirmPassphrase;
    const snapshotStream = forceStreamToDisk;

    if (!snapshotPassphrase) {
      errorMsg = "Enter a passphrase to continue.";
      return;
    }
    if (snapshotMode === "encrypt" && snapshotPassphrase !== snapshotConfirm) {
      errorMsg = "Passphrases do not match.";
      return;
    }

    const opId = ++activeRunId;
    isBusy = true;
    progress = 0.05;
    statusMessage =
      snapshotMode === "encrypt" ? "Deriving AES-256 key (PBKDF2)..." : "Verifying passphrase...";
    errorMsg = null;
    canRetryLegacy = false;
    clearResultInfo();

    const isCurrentOp = () => opId === activeRunId;
    let releaseWake: () => Promise<void> = async () => {};
    let wasAmbiguousLargeDecrypt = false;
    try {
      if (snapshotMode === "encrypt") {
        const outName = `${snapshotFile.name}.cz25`;
        const useChunkedStream = snapshotStream || snapshotFile.size > STREAMING_THRESHOLD;

        // Open save picker immediately on user click before awaiting wake lock or scheduler admission.
        let preOpenedPicker: SavePickerHandle | null = null;
        if (useChunkedStream) {
          preOpenedPicker = await tryOpenSaveFilePicker(outName);
        }

        releaseWake = await acquireWakeLock();
        if (useChunkedStream && preOpenedPicker) {
          const picker = preOpenedPicker;
          const bytesWritten = await runScheduled(
            { kind: "vault", label: outName, bytes: snapshotFile.size },
            async () =>
              await writeProducerToPickerHandle(picker, async (writeChunk) => {
                await encryptStreamAesGcm(snapshotFile, snapshotPassphrase, {
                  onProgress: (r) => {
                    if (!isCurrentOp()) return;
                    progress = r;
                    statusMessage = `Encrypting chunks (${Math.round(r * 100)}%)...`;
                  },
                  sink: writeChunk,
                });
              }),
          );
          if (!isCurrentOp()) return;
          resultInfo = {
            filename: outName,
            bytes: bytesWritten,
            formatNote: "CZ25S Stream (4 MiB authenticated GCM chunks)",
            blob: null,
          };
          toast(`Encrypted ${outName}`, "success");
        } else if (useChunkedStream) {
          const staged = await runScheduled(
            { kind: "vault", label: outName, bytes: snapshotFile.size },
            async () =>
              await stageProducerToTempBlob(async (writeChunk) => {
                await encryptStreamAesGcm(snapshotFile, snapshotPassphrase, {
                  onProgress: (r) => {
                    if (!isCurrentOp()) return;
                    progress = r;
                    statusMessage = `Encrypting chunks (${Math.round(r * 100)}%)...`;
                  },
                  sink: writeChunk,
                });
              }, "application/octet-stream"),
          );
          if (!isCurrentOp()) {
            await staged.cleanup().catch(() => {});
            return;
          }
          resultInfo = {
            filename: outName,
            bytes: staged.bytes,
            formatNote: "CZ25S Stream (4 MiB authenticated GCM chunks)",
            blob: staged.blob,
            streamed: true,
            cleanup: staged.cleanup,
          };
          toast(`Encrypted ${outName}`, "success");
        } else {
          const outBlob = await runScheduled(
            { kind: "vault", label: outName, bytes: snapshotFile.size },
            async () => {
              const raw = new Uint8Array(await snapshotFile.arrayBuffer());
              if (isCurrentOp()) {
                progress = 0.35;
                statusMessage = "Encrypting with AES-256-GCM...";
              }
              const cipher = await encryptFileAesGcm(raw, snapshotPassphrase);
              if (isCurrentOp()) progress = 1;
              return new Blob([cipher as unknown as BlobPart], { type: "application/octet-stream" });
            },
          );
          if (!isCurrentOp()) return;
          resultInfo = {
            filename: outName,
            bytes: outBlob.size,
            formatNote: "CZ25 Standard Vault",
            blob: outBlob,
          };
          toast(`Encrypted ${outName}`, "success");
        }
      } else {
        const outName = decryptedName(snapshotFile.name);
        releaseWake = await acquireWakeLock();
        const headBytes = new Uint8Array(
          await snapshotFile.slice(0, Math.min(8, snapshotFile.size)).arrayBuffer(),
        );
        const isStream = isCz25StreamHeader(headBytes, snapshotFile.size);
        wasAmbiguousLargeDecrypt =
          !forceLegacyRetry &&
          isStream &&
          snapshotFile.size > MAX_AUTO_LEGACY_COLLISION_BYTES;

        if (isStream || snapshotStream || snapshotFile.size > STREAMING_THRESHOLD) {
          let authenticatedFormat: "cz25s" | "cz25" | null = null;
          // Stage decrypted chunks in temporary storage until the full stream (and final frame)
          // authenticates cleanly; expose user-triggered Save action only after verification.
          const staged = await runScheduled(
            { kind: "vault", label: outName, bytes: snapshotFile.size },
            async () =>
              await stageProducerToTempBlob(async (writeChunk) => {
                await decryptStreamAesGcm(snapshotFile, snapshotPassphrase, {
                  forceLegacy: forceLegacyRetry,
                  onFormatResolved: (fmt) => {
                    authenticatedFormat = fmt;
                  },
                  onProgress: (r) => {
                    if (!isCurrentOp()) return;
                    progress = r;
                    statusMessage = `Decrypting & authenticating (${Math.round(r * 100)}%)...`;
                  },
                  sink: writeChunk,
                });
              }, "application/octet-stream"),
          );
          if (!isCurrentOp()) {
            await staged.cleanup().catch(() => {});
            return;
          }
          const resolvedFormat = authenticatedFormat;
          resultInfo = {
            filename: outName,
            bytes: staged.bytes,
            formatNote:
              resolvedFormat === "cz25s"
                ? "CZ25S Verified & Unlocked"
                : resolvedFormat === "cz25"
                  ? "CZ25 Unlocked"
                  : "AES-256-GCM Tag Verified",
            blob: staged.blob,
            streamed: true,
            cleanup: staged.cleanup,
          };
          toast(`Decrypted ${outName}`, "success");
        } else {
          const outBlob = await runScheduled(
            { kind: "vault", label: outName, bytes: snapshotFile.size },
            async () => {
              const raw = new Uint8Array(await snapshotFile.arrayBuffer());
              if (isCurrentOp()) {
                progress = 0.4;
                statusMessage = "Authenticating & decrypting...";
              }
              const plain = await decryptFileAesGcm(raw, snapshotPassphrase);
              if (isCurrentOp()) progress = 1;
              return new Blob([plain as unknown as BlobPart], { type: "application/octet-stream" });
            },
          );
          if (!isCurrentOp()) return;
          resultInfo = {
            filename: outName,
            bytes: outBlob.size,
            formatNote: "AES-256-GCM Tag Verified",
            blob: outBlob,
          };
          toast(`Decrypted ${outName}`, "success");
        }
      }
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError") {
        return;
      }
      if (!isCurrentOp()) return;
      canRetryLegacy = wasAmbiguousLargeDecrypt;
      const failure = entryError(err, "Vault operation failed");
      errorMsg = failure.error;
      toast(failure.error, "error", undefined, { log: failure.errorLog });
    } finally {
      isBusy = false;
      await releaseWake();
      if (isVaultRoute(currentRoute.get())) applyStaged();
    }
  }

  async function handleSaveResult() {
    const info = resultInfo;
    if (!info?.blob || isSaving) return;
    saveInFlightCount++;
    isSaving = true;
    try {
      const res = await saveBlobViaPickerOrDownload(info.blob, info.filename);
      if (res.method === "picker") {
        toast(`Saved ${info.filename}`, "success");
      }
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError") return;
      const failure = entryError(err, "Save failed");
      errorMsg = failure.error;
      toast(failure.error, "error", undefined, { log: failure.errorLog });
    } finally {
      saveInFlightCount = Math.max(0, saveInFlightCount - 1);
      isSaving = saveInFlightCount > 0;
      if (saveInFlightCount === 0 && deferredCleanups.length > 0) {
        const pending = deferredCleanups.splice(0, deferredCleanups.length);
        for (const fn of pending) {
          void fn().catch(() => {});
        }
      }
    }
  }
</script>

<div class="tool-wrap cz-tool-view">
  <HubHeader
    title="Encrypted Vault (AES-256-GCM)"
    description="Zero-knowledge client-side file encryption using native WebCrypto AES-256-GCM and PBKDF2-SHA256. Never loses passphrases to a server — keep your passphrase safe."
    icon="security"
    tools={ARCHIVE_HUB_TOOLS}
    activeToolId="tools/vault"
    onSelectTool={(id) => navigate(id)}
  />

  <div class="cz-vault-mode-bar" role="tablist" aria-label="Vault mode">
    <button
      bind:this={encryptTabEl}
      id="vault-tab-encrypt"
      type="button"
      role="tab"
      aria-selected={mode === "encrypt"}
      aria-controls="vault-panel"
      tabindex={mode === "encrypt" ? 0 : -1}
      disabled={isBusy}
      class="cz-seg-btn {mode === 'encrypt' ? 'is-active' : ''}"
      onclick={() => selectMode("encrypt")}
      onkeydown={handleTabKeydown}
    >
      Encrypt (.cz25)
    </button>
    <button
      bind:this={decryptTabEl}
      id="vault-tab-decrypt"
      type="button"
      role="tab"
      aria-selected={mode === "decrypt"}
      aria-controls="vault-panel"
      tabindex={mode === "decrypt" ? 0 : -1}
      disabled={isBusy}
      class="cz-seg-btn {mode === 'decrypt' ? 'is-active' : ''}"
      onclick={() => selectMode("decrypt")}
      onkeydown={handleTabKeydown}
    >
      Decrypt (.cz25)
    </button>
  </div>

  <div
    id="vault-panel"
    role="tabpanel"
    aria-labelledby={mode === "encrypt" ? "vault-tab-encrypt" : "vault-tab-decrypt"}
    class="cz-vault-tabpanel"
  >
  <div class="cz-tool-settings-bar">
    <div class="cz-setting-item">
      <label class="cz-setting-label" for="vault-pw">Passphrase</label>
      <div class="cz-pw-row">
        <input
          id="vault-pw"
          type={showPassphrase ? "text" : "password"}
          class="cz-input"
          bind:value={passphrase}
          placeholder="Strong passphrase"
          autocomplete={mode === "encrypt" ? "new-password" : "current-password"}
        />
        <button
          type="button"
          class="cz-btn cz-btn-ghost cz-btn-sm"
          onclick={() => (showPassphrase = !showPassphrase)}
        >
          {showPassphrase ? "Hide" : "Show"}
        </button>
      </div>
    </div>

    {#if mode === "encrypt"}
      <div class="cz-setting-item">
        <label class="cz-setting-label" for="vault-pw2">Confirm Passphrase</label>
        <input
          id="vault-pw2"
          type={showPassphrase ? "text" : "password"}
          class="cz-input"
          bind:value={confirmPassphrase}
          placeholder="Repeat passphrase"
          autocomplete="new-password"
        />
      </div>
    {/if}

    <label class="cz-checkbox-label">
      <input type="checkbox" bind:checked={forceStreamToDisk} disabled={isBusy} />
      <span>Stream encryption &amp; output saving to disk (auto &gt;16 MiB; CZ25S always decrypts in chunks)</span>
    </label>
  </div>

  <FileDropzone
    accept={mode === "decrypt" ? ".cz25,*/*" : "*/*"}
    icon={mode === "encrypt" ? "🔒" : "🔓"}
    title={mode === "encrypt" ? "Drop any file to lock with AES-256-GCM" : "Drop a .cz25 vault file to unlock"}
    subtitle="Encryptions over 16 MiB switch to 4 MiB CZ25S chunks; CZ25S always decrypts in chunks (16 MiB controls staged saving for legacy files)"
    multiple={false}
    hasFiles={targetFile !== null}
    onFiles={(files) => {
      if (!isBusy && files[0]) void inspectAndSelect(files[0]);
    }}
  />

  {#if targetFile}
    <div class="cz-vault-panel">
      <div class="cz-vault-head">
        <div>
          <strong>{targetFile.name}</strong>
          <span class="cz-muted">({formatBytes(targetFile.size)})</span>
        </div>
        <div class="cz-vault-actions">
          <button
            type="button"
            class="cz-btn cz-btn-ghost cz-btn-sm"
            disabled={isBusy}
            onclick={() => {
              if (isBusy) return;
              inspectSeq++;
              isInspecting = false;
              targetFile = null;
              canRetryLegacy = false;
              clearResultInfo();
              errorMsg = null;
            }}
          >
            Clear
          </button>
          <button
            type="button"
            class="cz-btn cz-btn-primary"
            disabled={isBusy || isInspecting}
            onclick={() => void handleRun()}
          >
            {#if isBusy}
              Processing...
            {:else if isInspecting}
              Inspecting...
            {:else if mode === "encrypt"}
              Encrypt File
            {:else}
              Decrypt File
            {/if}
          </button>
        </div>
      </div>
    </div>
  {/if}

  {#if isBusy}
    <ProgressStatus {progress} {statusMessage} />
  {/if}

  {#if errorMsg}
    <div class="cz-error-box" role="alert">
      <strong>Vault error:</strong> {errorMsg}
      {#if canRetryLegacy && !isBusy && targetFile && mode === "decrypt"}
        <div style="margin-top: 0.65rem;">
          <button
            type="button"
            class="cz-btn cz-btn-secondary cz-btn-sm"
            onclick={() => void handleRun(true)}
          >
            Retry as Legacy CZ25 Format
          </button>
        </div>
      {/if}
    </div>
  {/if}

  {#if resultInfo}
    <div class="cz-vault-result">
      <div>
        <strong>{resultInfo.filename}</strong>
        <div class="cz-muted">
          {formatBytes(resultInfo.bytes)} · {resultInfo.formatNote}
        </div>
      </div>
      {#if resultInfo.blob && resultInfo.streamed}
        <button
          type="button"
          class="cz-btn cz-btn-primary"
          disabled={isSaving}
          onclick={handleSaveResult}
        >
          <MacIcon name="download" size={14} /> {isSaving ? "Saving..." : `Save ${resultInfo.filename}`}
        </button>
      {:else if resultInfo.blob}
        <button
          type="button"
          class="cz-btn cz-btn-primary"
          onclick={() => resultInfo?.blob && triggerBlobDownload(resultInfo.blob, resultInfo.filename)}
        >
          <MacIcon name="download" size={14} /> Download {resultInfo.filename}
        </button>
      {:else}
        <span class="cz-badge">Saved cleanly</span>
      {/if}
    </div>
  {/if}
  </div>
</div>

<style>
  .cz-tool-view {
    max-width: 1060px;
    margin: 0 auto;
    padding: 2rem 1.5rem 4rem;
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
  }
  .cz-vault-tabpanel {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
  }
  .cz-vault-mode-bar {
    display: inline-flex;
    flex-wrap: wrap;
    gap: 0.45rem;
    padding: 0.35rem;
    border-radius: var(--r);
    border: 1px solid var(--border);
    background: var(--surface);
    align-self: flex-start;
  }
  .cz-seg-btn {
    padding: 0.5rem 0.95rem;
    border: none;
    border-radius: var(--r-sm);
    background: transparent;
    color: var(--text-2);
    font-size: 0.86rem;
    font-weight: 600;
    cursor: pointer;
    transition: background var(--t-fast), color var(--t-fast);
  }
  .cz-seg-btn.is-active {
    background: var(--brand);
    color: #fff;
  }
  .cz-tool-settings-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 1.1rem;
    padding: 1rem 1.25rem;
    border: 1px solid var(--border);
    border-radius: var(--r);
    background: var(--surface);
  }
  .cz-setting-item {
    display: flex;
    align-items: center;
    gap: 0.55rem;
  }
  .cz-setting-label {
    font-size: 0.85rem;
    font-weight: 600;
    color: var(--text-2);
  }
  .cz-input {
    padding: 0.42rem 0.72rem;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface2);
    color: var(--text);
    font-size: 0.84rem;
    max-width: 100%;
  }
  .cz-pw-row {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }
  .cz-checkbox-label {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    font-size: 0.85rem;
    color: var(--text-2);
    cursor: pointer;
  }
  .cz-vault-panel,
  .cz-vault-result {
    border: 1px solid var(--border);
    border-radius: var(--r);
    background: var(--surface);
    padding: 1rem 1.25rem;
  }
  .cz-vault-head,
  .cz-vault-result {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.75rem;
  }
  .cz-vault-actions {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .cz-muted {
    font-size: 0.82rem;
    color: var(--text-3);
    margin-left: 0.35rem;
  }
  .cz-error-box {
    padding: 0.85rem 1rem;
    border-radius: var(--r-sm);
    background: rgba(220, 38, 38, 0.08);
    border: 1px solid rgba(220, 38, 38, 0.35);
    color: var(--text);
    font-size: 0.86rem;
  }
  @media (max-width: 640px) {
    .cz-tool-view {
      padding: 1rem 0.85rem 2.5rem;
    }
    .cz-tool-settings-bar {
      flex-direction: column;
      align-items: stretch;
    }
    .cz-setting-item {
      flex-direction: column;
      align-items: stretch;
    }
    .cz-input {
      width: 100%;
      min-height: 40px;
      font-size: 16px;
    }
  }
</style>
