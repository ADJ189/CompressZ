<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import HubHeader from "../components/HubHeader.svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import ProgressStatus from "../components/ProgressStatus.svelte";
  import PassphraseMeter from "../components/PassphraseMeter.svelte";
  import MacIcon from "../components/MacIcon.svelte";
  import {
    encryptVaultV2,
    decryptVault,
    isCz25StreamHeader,
    isCz26OrRecoverableHeader,
    MAX_AUTO_LEGACY_COLLISION_BYTES,
    KdfBudgetExceededError,
    type VaultCipher,
    type VaultFecRedundancy,
    type VaultDecryptMetadata,
  } from "../lib/fileEncryption";
  import { createPar2Async } from "../lib/recoveryWorker";
  import type { Par2RedundancyPct } from "../lib/par2";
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
  import { ARCHIVE_HUB_TOOLS } from "../lib/studioHub";
  import { consumeStagedUniversalFile, currentRoute, stagedUniversalFile } from "../store";
  import { navigate } from "../router";
  import { toast } from "../toast";

  // Encryption uses CZ26 chunked streaming (4 MiB chunks); files > 16 MiB stream via disk/OPFS.
  const STREAMING_THRESHOLD = 16 * 1024 * 1024;

  let mode = $state<"encrypt" | "decrypt">("encrypt");
  let targetFile = $state<File | null>(null);
  let passphrase = $state("");
  let confirmPassphrase = $state("");
  let showPassphrase = $state(false);
  let cipher = $state<VaultCipher>("aes-256-gcm");
  let fecRedundancyPct = $state<VaultFecRedundancy>(0);
  let anonymizeFilename = $state(false);
  let generatePar2Sidecar = $state(false);
  let forceStreamToDisk = $state(false);
  const par2SkippedForStream = $derived(
    forceStreamToDisk || (targetFile !== null && targetFile.size > STREAMING_THRESHOLD),
  );

  let isBusy = $state(false);
  let isCommitting = $state(false);
  let isInspecting = $state(false);
  let isSaving = $state(false);
  let progress = $state(0);
  let statusMessage = $state("");
  let errorMsg = $state<string | null>(null);
  let repairNotice = $state<string | null>(null);
  let canRetryLegacy = $state(false);
  let highKdfErrorFile = $state<File | null>(null);
  let activeAbort: AbortController | null = null;
  let resultInfo = $state<{
    filename: string;
    bytes: number;
    formatNote: string;
    blob: Blob | null;
    streamed?: boolean;
    cleanup?: () => Promise<void>;
    par2Blob?: Blob;
    par2Filename?: string;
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
    activeAbort?.abort();
    activeAbort = null;
    clearResultInfo(true);
  });

  function selectMode(next: "encrypt" | "decrypt", focusTab = false) {
    if (isBusy) return;
    inspectSeq++;
    isInspecting = false;
    mode = next;
    errorMsg = null;
    repairNotice = null;
    canRetryLegacy = false;
    highKdfErrorFile = null;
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
    repairNotice = null;
    canRetryLegacy = false;
    highKdfErrorFile = null;
    clearResultInfo();
    try {
      const head = new Uint8Array(await file.slice(0, Math.min(264, file.size)).arrayBuffer());
      const tailSlot =
        file.size >= 264 + 88
          ? new Uint8Array(await file.slice(file.size - 88, file.size).arrayBuffer())
          : undefined;
      if (mySeq !== inspectSeq || targetFile !== file || mode !== modeAtStart || isBusy) {
        return;
      }
      const magic = new TextDecoder().decode(head.subarray(0, 5));
      if (
        isCz26OrRecoverableHeader(head, file.size, tailSlot) ||
        magic.startsWith("CZ25") ||
        /\.(cz26|cz25)$/i.test(file.name)
      ) {
        mode = "decrypt";
      }
    } catch {
      if (mySeq !== inspectSeq || targetFile !== file || mode !== modeAtStart || isBusy) {
        return;
      }
      if (/\.(cz26|cz25)$/i.test(file.name)) {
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
        repairNotice = null;
        canRetryLegacy = false;
        highKdfErrorFile = null;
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

  function decryptedName(name: string, restoredName?: string): string {
    if (restoredName) return restoredName;
    if (/\.(cz26|cz25)$/i.test(name)) {
      const stripped = name.replace(/\.(cz26|cz25)$/i, "");
      return stripped || "unlocked-file";
    }
    return `decrypted-${name}`;
  }

  function randomVaultSlug(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(6));
    return `vault-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}.cz26`;
  }

  async function handleRun(forceLegacyRetry = false, allowHighKdfCost = false) {
    // Capture a complete input snapshot before any await so later UI edits cannot mutate this job.
    const snapshotFile = targetFile;
    if (!snapshotFile || isBusy || isInspecting) return;
    const snapshotMode = mode;
    const snapshotPassphrase = passphrase;
    const snapshotConfirm = confirmPassphrase;
    const snapshotCipher = cipher;
    const snapshotFec = fecRedundancyPct;
    const snapshotAnon = anonymizeFilename;
    const snapshotPar2 = generatePar2Sidecar;
    const snapshotStream = forceStreamToDisk;

    if (!snapshotPassphrase) {
      errorMsg = "Enter a passphrase to continue.";
      return;
    }
    if (snapshotMode === "encrypt" && snapshotPassphrase.length < 8) {
      errorMsg = "Use a passphrase of at least 8 characters (12+ recommended) to encrypt a new vault.";
      return;
    }
    if (snapshotMode === "encrypt" && snapshotPassphrase !== snapshotConfirm) {
      errorMsg = "Passphrases do not match.";
      return;
    }

    const opId = ++activeRunId;
    const controller = new AbortController();
    activeAbort?.abort();
    activeAbort = controller;
    isBusy = true;
    isCommitting = false;
    progress = 0.05;
    statusMessage =
      snapshotMode === "encrypt"
        ? "Deriving 256-bit master key (Argon2id)..."
        : "Deriving key & authenticating vault...";
    errorMsg = null;
    repairNotice = null;
    canRetryLegacy = false;
    highKdfErrorFile = null;
    clearResultInfo();

    const isCurrentOp = () => opId === activeRunId && !controller.signal.aborted;
    const throwIfAborted = () => {
      if (controller.signal.aborted) {
        throw new DOMException("Vault operation aborted", "AbortError");
      }
    };
    let releaseWake: () => Promise<void> = async () => {};
    let wasAmbiguousLargeDecrypt = false;
    try {
      if (snapshotMode === "encrypt") {
        const outName = snapshotAnon ? randomVaultSlug() : `${snapshotFile.name}.cz26`;
        const cipherLabel =
          snapshotCipher === "xchacha20-poly1305" ? "XChaCha20-Poly1305" : "AES-256-GCM";
        const fecLabel = snapshotFec > 0 ? ` + ${snapshotFec}% Reed-Solomon FEC` : "";
        const anonLabel = snapshotAnon ? " · Hidden Filename" : "";
        const formatNote = `CZ26 (Argon2id + ${cipherLabel}${fecLabel}${anonLabel})`;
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
                await encryptVaultV2(snapshotFile, snapshotPassphrase, {
                  cipher: snapshotCipher,
                  fecRedundancyPct: snapshotFec,
                  originalName: snapshotFile.name,
                  originalMime: snapshotFile.type,
                  anonymizeFilename: snapshotAnon,
                  signal: controller.signal,
                  onProgress: (r, msg) => {
                    if (!isCurrentOp()) {
            if (opId === activeRunId && controller.signal.aborted) {
              errorMsg = "Vault operation cancelled.";
            }
            return;
          }
                    progress = r;
                    if (msg) statusMessage = msg;
                  },
                  sink: writeChunk,
                });
                throwIfAborted();
                if (opId === activeRunId) {
                  isCommitting = true;
                  statusMessage = "Finalizing file save...";
                }
              }),
            { signal: controller.signal },
          );
          if (!isCurrentOp()) {
            if (opId === activeRunId && controller.signal.aborted) {
              errorMsg = "Vault operation cancelled.";
            }
            return;
          }
          resultInfo = {
            filename: outName,
            bytes: bytesWritten,
            formatNote,
            blob: null,
          };
          if (snapshotPar2) {
            toast(
              `Encrypted ${outName} — .par2 sidecar skipped for streamed encryption`,
              "warn",
            );
          } else {
            toast(`Encrypted ${outName}`, "success");
          }
        } else if (useChunkedStream) {
          const staged = await runScheduled(
            { kind: "vault", label: outName, bytes: snapshotFile.size },
            async () =>
              await stageProducerToTempBlob(async (writeChunk) => {
                await encryptVaultV2(snapshotFile, snapshotPassphrase, {
                  cipher: snapshotCipher,
                  fecRedundancyPct: snapshotFec,
                  originalName: snapshotFile.name,
                  originalMime: snapshotFile.type,
                  anonymizeFilename: snapshotAnon,
                  signal: controller.signal,
                  onProgress: (r, msg) => {
                    if (!isCurrentOp()) {
            if (opId === activeRunId && controller.signal.aborted) {
              errorMsg = "Vault operation cancelled.";
            }
            return;
          }
                    progress = r;
                    if (msg) statusMessage = msg;
                  },
                  sink: writeChunk,
                });
              }, "application/octet-stream"),
            { signal: controller.signal },
          );
          if (!isCurrentOp()) {
            await staged.cleanup().catch(() => {});
            if (opId === activeRunId && controller.signal.aborted) {
              errorMsg = "Vault operation cancelled.";
            }
            return;
          }
          resultInfo = {
            filename: outName,
            bytes: staged.bytes,
            formatNote,
            blob: staged.blob,
            streamed: true,
            cleanup: staged.cleanup,
          };
          if (snapshotPar2) {
            toast(
              `Encrypted ${outName} — .par2 sidecar skipped for streamed encryption`,
              "warn",
            );
          } else {
            toast(`Encrypted ${outName}`, "success");
          }
        } else {
          const outBlob = await runScheduled(
            { kind: "vault", label: outName, bytes: snapshotFile.size },
            async () =>
              await encryptVaultV2(snapshotFile, snapshotPassphrase, {
                cipher: snapshotCipher,
                fecRedundancyPct: snapshotFec,
                originalName: snapshotFile.name,
                originalMime: snapshotFile.type,
                anonymizeFilename: snapshotAnon,
                signal: controller.signal,
                onProgress: (r, msg) => {
                  if (!isCurrentOp()) {
            if (opId === activeRunId && controller.signal.aborted) {
              errorMsg = "Vault operation cancelled.";
            }
            return;
          }
                  progress = r;
                  if (msg) statusMessage = msg;
                },
              }),
            { signal: controller.signal },
          );
          throwIfAborted();
          if (!isCurrentOp()) {
            if (opId === activeRunId && controller.signal.aborted) {
              errorMsg = "Vault operation cancelled.";
            }
            return;
          }

          let par2Blob: Blob | undefined;
          let par2Filename: string | undefined;
          let par2Warning: string | undefined;
          if (snapshotPar2 && outBlob.size <= 64 * 1024 * 1024) {
            try {
              statusMessage = "Generating .par2 recovery parity...";
              const encBytes = new Uint8Array(await outBlob.arrayBuffer());
              throwIfAborted();
              const par2Res = await createPar2Async([{ name: outName, data: encBytes }], {
                redundancyPct: (snapshotFec > 0 ? snapshotFec : 10) as Par2RedundancyPct,
                signal: controller.signal,
              });
              throwIfAborted();
              par2Blob = new Blob([par2Res.combinedPar2 as unknown as BlobPart], {
                type: "application/octet-stream",
              });
              par2Filename = `${outName}.par2`;
            } catch (par2Err) {
              if ((par2Err as { name?: string })?.name === "AbortError" || controller.signal.aborted) {
                throw new DOMException("Vault operation aborted", "AbortError");
              }
              par2Blob = undefined;
              par2Filename = undefined;
              const msg = par2Err instanceof Error ? par2Err.message : String(par2Err);
              par2Warning = `Encrypted ${outName}, but .par2 sidecar generation failed: ${msg}`;
            }
          } else if (snapshotPar2) {
            par2Warning = `Encrypted ${outName} — .par2 sidecar skipped (output exceeds 64 MiB limit)`;
          }
          throwIfAborted();
          if (!isCurrentOp()) {
            if (opId === activeRunId && controller.signal.aborted) {
              errorMsg = "Vault operation cancelled.";
            }
            return;
          }

          resultInfo = {
            filename: outName,
            bytes: outBlob.size,
            formatNote,
            blob: outBlob,
            par2Blob,
            par2Filename,
          };
          if (par2Warning) {
            toast(par2Warning, "warn");
          } else {
            toast(`Encrypted ${outName}`, "success");
          }
        }
      } else {
        releaseWake = await acquireWakeLock();
        const headBytes = new Uint8Array(
          await snapshotFile.slice(0, Math.min(264, snapshotFile.size)).arrayBuffer(),
        );
        const tailBytes =
          snapshotFile.size >= 264 + 88
            ? new Uint8Array(
                await snapshotFile.slice(snapshotFile.size - 88, snapshotFile.size).arrayBuffer(),
              )
            : undefined;
        throwIfAborted();
        const isCz26 = isCz26OrRecoverableHeader(headBytes, snapshotFile.size, tailBytes);
        const isCz25Stream = !isCz26 && isCz25StreamHeader(headBytes, snapshotFile.size);
        wasAmbiguousLargeDecrypt =
          !forceLegacyRetry &&
          isCz25Stream &&
          snapshotFile.size > MAX_AUTO_LEGACY_COLLISION_BYTES;

        const metaBox: { value: VaultDecryptMetadata | null } = { value: null };
        if (snapshotStream || snapshotFile.size > STREAMING_THRESHOLD) {
          const staged = await runScheduled(
            { kind: "vault", label: snapshotFile.name, bytes: snapshotFile.size },
            async () =>
              await stageProducerToTempBlob(async (writeChunk) => {
                await decryptVault(snapshotFile, snapshotPassphrase, {
                  forceLegacy: forceLegacyRetry,
                  allowHighKdfCost,
                  signal: controller.signal,
                  onMetadataResolved: (m) => {
                    metaBox.value = m;
                  },
                  onProgress: (r, msg) => {
                    if (!isCurrentOp()) {
            if (opId === activeRunId && controller.signal.aborted) {
              errorMsg = "Vault operation cancelled.";
            }
            return;
          }
                    progress = r;
                    if (msg) statusMessage = msg;
                    else statusMessage = `Decrypting & authenticating (${Math.round(r * 100)}%)...`;
                  },
                  sink: writeChunk,
                });
              }, "application/octet-stream"),
            { signal: controller.signal },
          );
          if (!isCurrentOp()) {
            await staged.cleanup().catch(() => {});
            if (opId === activeRunId && controller.signal.aborted) {
              errorMsg = "Vault operation cancelled.";
            }
            return;
          }
          const meta = metaBox.value;
          const outName = decryptedName(snapshotFile.name, meta?.restoredName);
          const repaired = meta?.fecRepairedBytes ?? 0;
          if (repaired > 0) {
            repairNotice = `Reed-Solomon FEC automatically repaired ${repaired} corrupted byte(s) across ${meta?.fecRepairedStripes ?? 1} stripe(s) before decryption.`;
          }
          const cipherLabel =
            meta?.cipher === "xchacha20-poly1305" ? "XChaCha20-Poly1305" : "AES-256-GCM";
          const note =
            meta?.format === "cz26"
              ? `CZ26 (${cipherLabel}) Verified`
              : meta?.format === "cz25s"
                ? "CZ25S Verified & Unlocked"
                : "CZ25 Unlocked";
          resultInfo = {
            filename: outName,
            bytes: staged.bytes,
            formatNote: note,
            blob: staged.blob,
            streamed: true,
            cleanup: staged.cleanup,
          };
          toast(
            repaired > 0
              ? `Repaired ${repaired} bytes via FEC and decrypted ${outName}`
              : `Decrypted ${outName}`,
            repaired > 0 ? "warn" : "success",
          );
        } else {
          const outBlob = await runScheduled(
            { kind: "vault", label: snapshotFile.name, bytes: snapshotFile.size },
            async () =>
              await decryptVault(snapshotFile, snapshotPassphrase, {
                forceLegacy: forceLegacyRetry,
                allowHighKdfCost,
                signal: controller.signal,
                onMetadataResolved: (m) => {
                  metaBox.value = m;
                },
                onProgress: (r, msg) => {
                  if (!isCurrentOp()) {
            if (opId === activeRunId && controller.signal.aborted) {
              errorMsg = "Vault operation cancelled.";
            }
            return;
          }
                  progress = r;
                  if (msg) statusMessage = msg;
                },
              }),
            { signal: controller.signal },
          );
          if (!isCurrentOp()) {
            if (opId === activeRunId && controller.signal.aborted) {
              errorMsg = "Vault operation cancelled.";
            }
            return;
          }
          const meta = metaBox.value;
          const outName = decryptedName(snapshotFile.name, meta?.restoredName);
          const repaired = meta?.fecRepairedBytes ?? 0;
          if (repaired > 0) {
            repairNotice = `Reed-Solomon FEC automatically repaired ${repaired} corrupted byte(s) across ${meta?.fecRepairedStripes ?? 1} stripe(s) before decryption.`;
          }
          const cipherLabel =
            meta?.cipher === "xchacha20-poly1305" ? "XChaCha20-Poly1305" : "AES-256-GCM";
          resultInfo = {
            filename: outName,
            bytes: outBlob.size,
            formatNote:
              meta?.format === "cz26"
                ? `CZ26 (${cipherLabel}) Verified`
                : meta?.format === "cz25s"
                  ? "CZ25S Verified & Unlocked"
                  : "CZ25 Unlocked",
            blob: outBlob,
          };
          toast(
            repaired > 0
              ? `Repaired ${repaired} bytes via FEC and decrypted ${outName}`
              : `Decrypted ${outName}`,
            repaired > 0 ? "warn" : "success",
          );
        }
      }
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError") {
        if (opId === activeRunId) {
          errorMsg = "Vault operation cancelled.";
        }
        return;
      }
      if (opId !== activeRunId) return;
      canRetryLegacy = wasAmbiguousLargeDecrypt;
      highKdfErrorFile = err instanceof KdfBudgetExceededError ? snapshotFile : null;
      const failure = entryError(err, "Vault operation failed");
      errorMsg = failure.error;
      toast(failure.error, "error", undefined, { log: failure.errorLog });
    } finally {
      if (activeAbort === controller) activeAbort = null;
      isCommitting = false;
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
    title="Encrypted Vault (256-Bit CZ26)"
    description="Zero-knowledge client-side encryption using Argon2id (RFC 9106), HKDF-SHA512, and AES-256-GCM or XChaCha20-Poly1305 with optional Reed-Solomon self-healing parity."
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
      Encrypt (.cz26)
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
      Decrypt (.cz26 / .cz25)
    </button>
  </div>

  <div
    id="vault-panel"
    role="tabpanel"
    aria-labelledby={mode === "encrypt" ? "vault-tab-encrypt" : "vault-tab-decrypt"}
    class="cz-vault-tabpanel"
  >
  <div class="cz-tool-settings-bar">
    <div class="cz-setting-item cz-setting-pw-col">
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
        <PassphraseMeter {passphrase} />
      {/if}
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

      <div class="cz-setting-item">
        <label class="cz-setting-label" for="vault-cipher">256-Bit Cipher</label>
        <select id="vault-cipher" class="cz-select" bind:value={cipher} disabled={isBusy}>
          <option value="aes-256-gcm">AES-256-GCM (Hardware WebCrypto)</option>
          <option value="xchacha20-poly1305">XChaCha20-Poly1305 (192-bit Nonce)</option>
        </select>
      </div>

      <div class="cz-setting-item">
        <label class="cz-setting-label" for="vault-fec">Embedded Recovery (Reed-Solomon)</label>
        <select id="vault-fec" class="cz-select" bind:value={fecRedundancyPct} disabled={isBusy}>
          <option value={0}>Off (Minimum overhead)</option>
          <option value={5}>5% Parity (Heals up to 1 shard/chunk)</option>
          <option value={10}>10% Parity (Heals up to 2 shards/chunk)</option>
          <option value={20}>20% Parity (Archival resilience)</option>
        </select>
        <p class="cz-setting-hint">
          {#if fecRedundancyPct > 0}
            Two header copies are stored at the start and one at the end of the file to survive head-of-file damage. FEC repairs isolated corruption up to the chosen shard redundancy — it cannot recover from truncation or multi-sector loss beyond that limit.
          {:else}
            With FEC off, a single header copy is written at the start with no trailing copy or parity shards. Select 5%–20% to store two front header copies plus one at EOF and repair isolated corruption up to that shard redundancy (not truncation or multi-sector loss beyond that limit).
          {/if}
        </p>
      </div>

      <label class="cz-checkbox-label">
        <input id="vault-anon-name" type="checkbox" bind:checked={anonymizeFilename} disabled={isBusy} />
        <span>Hide original filename (emit randomized <code>.cz26</code> name, restore on unlock)</span>
      </label>

      <label class="cz-checkbox-label">
        <input
          id="vault-par2"
          type="checkbox"
          bind:checked={generatePar2Sidecar}
          disabled={isBusy || par2SkippedForStream}
        />
        <span>Also generate standalone <code>.par2</code> recovery file</span>
      </label>
    {/if}

    <label class="cz-checkbox-label">
      <input type="checkbox" bind:checked={forceStreamToDisk} disabled={isBusy} />
      <span>Stream encryption &amp; output saving to disk (auto &gt;16 MiB)</span>
    </label>
  </div>

  {#if mode === "encrypt" && par2SkippedForStream}
    <p class="cz-engine-note" role="status">
      <strong>Note:</strong> Standalone <code>.par2</code> sidecar generation is unavailable when streaming encryption to disk or when the input file exceeds 16 MiB (use embedded Reed-Solomon FEC above instead).
    </p>
  {/if}

  <FileDropzone
    accept={mode === "decrypt" ? ".cz26,.cz25,*/*" : "*/*"}
    icon={mode === "encrypt" ? "lock" : "unlock"}
    title={mode === "encrypt" ? "Drop any file to lock with Argon2id + 256-bit AEAD" : "Drop a .cz26 or .cz25 vault file to unlock"}
    subtitle="CZ26 uses 4 MiB HKDF-separated chunks, Argon2id key derivation, and optional Reed-Solomon FEC; legacy CZ25/CZ25S vaults remain unlockable."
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
              repairNotice = null;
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
    {#if !isCommitting}
      <div style="margin-top: 0.5rem;">
        <button
          type="button"
          class="cz-btn cz-btn-ghost cz-btn-sm"
          onclick={() => activeAbort?.abort()}
        >
          Cancel Operation
        </button>
      </div>
    {/if}
  {/if}

  {#if errorMsg}
    <div class="cz-error-box" role="alert">
      <strong>Vault error:</strong> {errorMsg}
      {#if highKdfErrorFile !== null && highKdfErrorFile === targetFile && !isBusy && mode === "decrypt"}
        <div style="margin-top: 0.65rem;">
          <button
            type="button"
            class="cz-btn cz-btn-secondary cz-btn-sm"
            onclick={() => void handleRun(false, true)}
          >
            Confirm &amp; Decrypt (High Memory/CPU)
          </button>
        </div>
      {/if}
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

  {#if repairNotice}
    <div class="cz-warn-box" role="status">
      <strong>Data recovery applied:</strong> {repairNotice}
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
      <div class="cz-vault-actions">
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
        {#if resultInfo.par2Blob && resultInfo.par2Filename}
          <button
            type="button"
            class="cz-btn cz-btn-secondary"
            onclick={() => resultInfo?.par2Blob && resultInfo?.par2Filename && triggerBlobDownload(resultInfo.par2Blob, resultInfo.par2Filename)}
          >
            <MacIcon name="download" size={14} /> Download {resultInfo.par2Filename}
          </button>
        {/if}
      </div>
    </div>
  {/if}
  </div>
</div>

<style>
  .cz-tool-view {
    width: 100%;
    max-width: var(--cz-workbench-max-w, 1060px);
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
    background: var(--highlight-bg, var(--accent-soft));
    color: var(--highlight-fg, var(--accent-ink));
    box-shadow: inset 0 0 0 1px var(--highlight-border, var(--brand));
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
    min-width: 0;
    max-width: 100%;
  }
  .cz-setting-pw-col {
    flex-direction: column;
    align-items: stretch;
    gap: 0.2rem;
    min-width: 0;
    max-width: 100%;
  }
  .cz-select {
    padding: 0.42rem 0.72rem;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface2);
    color: var(--text);
    font-size: 0.84rem;
    max-width: 100%;
  }
  .cz-warn-box {
    padding: 0.85rem 1rem;
    border-radius: var(--r-sm);
    background: rgba(217, 119, 6, 0.1);
    border: 1px solid rgba(217, 119, 6, 0.35);
    color: var(--text);
    font-size: 0.86rem;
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
    min-width: 0;
    flex: 1 1 auto;
  }
  .cz-pw-row {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    min-width: 0;
    max-width: 100%;
  }
  .cz-checkbox-label {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    font-size: 0.85rem;
    color: var(--text-2);
    cursor: pointer;
    min-height: 32px;
  }
  .cz-checkbox-label input[type="checkbox"] {
    width: 18px;
    height: 18px;
    flex-shrink: 0;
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
      padding: 1rem 0.75rem 2.5rem;
    }
    .cz-tool-settings-bar {
      flex-direction: column;
      align-items: stretch;
      padding: 0.85rem;
    }
    .cz-setting-item {
      flex-direction: column;
      align-items: stretch;
      width: 100%;
    }
    .cz-pw-row {
      width: 100%;
    }
    .cz-select {
      width: 100%;
      min-height: 40px;
      font-size: 16px;
    }
    .cz-input {
      width: 100%;
      min-height: 40px;
      font-size: 16px;
    }
  }
</style>
