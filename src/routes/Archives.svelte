<script lang="ts">
  import { onMount } from "svelte";
  import HubHeader from "../components/HubHeader.svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import ProgressStatus from "../components/ProgressStatus.svelte";
  import WarningBanner from "../components/WarningBanner.svelte";
  import PassphraseMeter from "../components/PassphraseMeter.svelte";
  import MacIcon from "../components/MacIcon.svelte";
  import {
    createArchive,
    extractArchive,
    buildSha256ManifestFromBlobs,
    streamCreateArchive,
    ZIP_EXTRACT_LIMITS,
    type ArchiveFile,
    type ArchiveFormat,
  } from "../lib/archives";
  import type { SevenZipPreset } from "../lib/sevenZip";
  import {
    createPar2Async,
    verifyPar2Async,
    repairWithPar2Async,
  } from "../lib/recoveryWorker";
  import type {
    Par2RedundancyPct,
    Par2RepairedFile,
    Par2VerifyReport,
  } from "../lib/par2";
  import {
    isOpfsSupported,
    saveStreamOrBlob,
    triggerBlobDownload,
    tryOpenSaveFilePicker,
    type SavePickerHandle,
  } from "../lib/opfsStream";
  import { downloadBatch, downloadBatchStreaming, MAX_ZIP_MEMORY_BUDGET } from "../lib/batchDownload";
  import { runBatch } from "../lib/batch";
  import { runScheduled } from "../lib/resourceManager";
  import { resolvedConcurrency } from "../lib/settings";
  import { acquireWakeLock } from "../lib/wakeLock";
  import { entryError } from "../lib/engineError";
  import { formatBytes, type EngineWarning } from "../lib/types";
  import { ARCHIVE_HUB_TOOLS } from "../lib/studioHub";
  import { consumeStagedUniversalFile, currentRoute, currentRouteUrl, stagedUniversalFile } from "../store";
  import { navigate } from "../router";
  import { toast } from "../toast";

  const ARCHIVE_EXT_RE = /\.(zip|7z|tar|tar\.gz|tgz|gz)$/i;
  const STREAMING_THRESHOLD_BYTES = 64 * 1024 * 1024;
  const CHECKSUM_STREAM_CAP_BYTES = 256 * 1024 * 1024;
  const PAR2_MEMORY_CAP_BYTES = 64 * 1024 * 1024;

  type ArchiveMode = "pack" | "extract" | "recover";

  let mode = $state<ArchiveMode>("pack");
  let packFiles = $state<File[]>([]);
  let format = $state<ArchiveFormat>("zip");
  let bundleName = $state("archive");
  let sevenZipPreset = $state<SevenZipPreset>("balanced");
  let sevenZipPassword = $state("");
  let showSevenZipPw = $state(false);
  let includeChecksums = $state(false);
  let par2Redundancy = $state<0 | Par2RedundancyPct>(0);
  let streamDirectToDisk = $state(false);

  let extractFile = $state<File | null>(null);
  let extractFiles = $state<File[]>([]);
  let extractPassword = $state("");
  let showExtractPw = $state(false);
  let extractedItems = $state<ArchiveFile[]>([]);
  let pendingConflicts = $state<Array<{ incoming: File; target: File }>>([]);

  // PAR2 Verify & Repair state
  let recoverPar2Files = $state<File[]>([]);
  let recoverTargetFiles = $state<File[]>([]);
  let recoverReport = $state<Par2VerifyReport | null>(null);
  let repairedOutputs = $state<Par2RepairedFile[]>([]);
  let recoverSelectionEpoch = 0;
  let pendingRecoverIntakeCount = $state(0);

  let isBusy = $state(false);
  let progress = $state(0);
  let statusMessage = $state("");
  let errorMsg = $state<string | null>(null);
  let warnings = $state<EngineWarning[]>([]);
  let packedOutput = $state<{
    filename: string;
    uncompressedBytes: number;
    compressedBytes: number;
    blob: Blob | null;
    savedDirectly: boolean;
    par2Blob?: Blob;
    par2Filename?: string;
  } | null>(null);

  const totalPackBytes = $derived(packFiles.reduce((acc, f) => acc + f.size, 0));
  const supportsDiskStream = $derived(
    format === "zip" || format === "tar" || format === "tar.gz",
  );
  const willStreamPack = $derived(
    supportsDiskStream && (streamDirectToDisk || totalPackBytes >= STREAMING_THRESHOLD_BYTES),
  );
  const checksumOmittedInStream = $derived(
    format !== "gz" &&
      includeChecksums &&
      willStreamPack &&
      totalPackBytes > CHECKSUM_STREAM_CAP_BYTES,
  );
  const par2UnavailableReason = $derived.by(() => {
    if (format === "gz" || par2Redundancy === 0) return null;
    if (willStreamPack) {
      return "PAR2 sidecar cannot be generated when streaming directly to disk or when queued input is 64 MiB or larger.";
    }
    if (format === "7z" && totalPackBytes > PAR2_MEMORY_CAP_BYTES) {
      return "PAR2 sidecar will be omitted if the compressed .7z archive exceeds 64 MiB.";
    }
    return null;
  });
  const opfsReady = $state({ available: false });

  function isArchivesRoute(route: string | null | undefined): boolean {
    return route === "tools/archives" || route === "archives";
  }

  let lastQuerySearch = typeof window !== "undefined" ? window.location.search : "";

  function applyQueryMode(defaultToPackWhenUnset = false) {
    if (isBusy || typeof window === "undefined") return;
    lastQuerySearch = window.location.search;
    const qMode = new URLSearchParams(lastQuerySearch).get("mode");
    if (qMode === "extract") mode = "extract";
    else if (qMode === "recover") mode = "recover";
    else if (qMode === "pack" || defaultToPackWhenUnset) mode = "pack";
  }

  function setArchiveMode(next: ArchiveMode) {
    mode = next;
    errorMsg = null;
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    if (next === "pack") url.searchParams.delete("mode");
    else url.searchParams.set("mode", next);
    const nextSearch = url.search;
    if (nextSearch !== window.location.search) {
      history.replaceState({}, "", `${url.pathname}${nextSearch}${url.hash}`);
      const base = currentRoute.get();
      currentRouteUrl.set(nextSearch ? `${base}${nextSearch}` : base);
    }
    lastQuerySearch = nextSearch;
  }

  function applyStaged() {
    if (isBusy) return;
    const staged = consumeStagedUniversalFile("tools/archives");
    const stagedList = staged?.files?.length ? staged.files : staged?.file ? [staged.file] : [];
    if (stagedList.length > 0 && staged) {
      const primary = stagedList[0];
      if (staged.actionId === "verify-par2" || /\.par2$/i.test(primary.name)) {
        mode = "recover";
        void addRecoverFiles(stagedList);
      } else if (staged.actionId === "extract-archive") {
        const archives = stagedList.filter((f) => ARCHIVE_EXT_RE.test(f.name));
        const targetArchive = archives[0] ?? primary;
        mode = "extract";
        extractFile = targetArchive;
        extractedItems = [];
        if (stagedList.length > 1) {
          toast(
            `Opened "${targetArchive.name}" for extraction (single archive per extraction).`,
            "info",
          );
        }
      } else if (
        stagedList.length === 1 &&
        ARCHIVE_EXT_RE.test(primary.name) &&
        staged.actionId !== "pack-archive"
      ) {
        mode = "extract";
        extractFile = primary;
        extractedItems = [];
      } else {
        mode = "pack";
        addPackFiles(stagedList);
      }
    }
  }

  onMount(() => {
    void isOpfsSupported().then((ok) => {
      opfsReady.available = ok;
    });
    applyQueryMode();
    applyStaged();

    let prevRoute = currentRoute.get();
    const unsubRoute = currentRouteUrl.subscribe((r) => {
      const base = r.split("?")[0];
      const enteredRoute = base !== prevRoute;
      prevRoute = base;
      if (isArchivesRoute(base)) {
        const currentSearch = typeof window !== "undefined" ? window.location.search : "";
        const searchChanged = currentSearch !== lastQuerySearch;
        if (enteredRoute || searchChanged) {
          applyQueryMode(searchChanged);
        }
        applyStaged();
      }
    });
    const unsubStaged = stagedUniversalFile.subscribe((item) => {
      if (item && isArchivesRoute(currentRoute.get())) {
        applyStaged();
      }
    });
    return () => {
      unsubRoute();
      unsubStaged();
    };
  });

  function normalizeArchivePassword(raw: string): string | undefined {
    return raw.length > 0 ? raw : undefined;
  }

  function uniquePackFilename(name: string, existingNames: Set<string>): string {
    if (!existingNames.has(name)) return name;
    const dot = name.lastIndexOf(".");
    const hasExt = dot > 0;
    const stem = hasExt ? name.slice(0, dot) : name;
    const ext = hasExt ? name.slice(dot) : "";
    let n = 2;
    while (existingNames.has(`${stem} (${n})${ext}`)) n++;
    return `${stem} (${n})${ext}`;
  }

  function switchGzToTarGzIfNeeded(count: number) {
    if (format === "gz" && count > 1) {
      format = "tar.gz";
      toast("Multiple files switched format from .gz to .tar.gz", "info");
    }
  }

  function addPackFiles(incoming: File[]) {
    if (isBusy) return;
    errorMsg = null;
    packedOutput = null;
    const seen = new Map<string, File>();
    for (const f of packFiles) {
      const key = `${f.name}:${f.size}`;
      if (!seen.has(key)) seen.set(key, f);
    }
    const merged = [...packFiles];
    const conflicts: Array<{ incoming: File; target: File }> = [];
    for (const f of incoming) {
      const key = `${f.name}:${f.size}`;
      const existing = seen.get(key);
      if (!existing) {
        seen.set(key, f);
        merged.push(f);
      } else {
        conflicts.push({ incoming: f, target: existing });
      }
    }
    packFiles = merged;
    if (conflicts.length > 0) {
      pendingConflicts = [...pendingConflicts, ...conflicts];
    }
    switchGzToTarGzIfNeeded(merged.length);
  }

  function resolvePackConflict(action: "rename" | "replace" | "skip") {
    const conflict = pendingConflicts[0];
    if (!conflict) return;
    const remaining = pendingConflicts.slice(1);
    packedOutput = null;
    if (action === "skip") {
      pendingConflicts = remaining;
      return;
    }

    if (action === "replace") {
      const idx = packFiles.indexOf(conflict.target);
      if (idx >= 0) {
        packFiles = packFiles.map((f, i) => (i === idx ? conflict.incoming : f));
        pendingConflicts = remaining.map((c) =>
          c.target === conflict.target ? { ...c, target: conflict.incoming } : c,
        );
      } else {
        packFiles = [...packFiles, conflict.incoming];
        pendingConflicts = remaining;
      }
      return;
    }

    pendingConflicts = remaining;
    const existingNames = new Set(packFiles.map((f) => f.name));
    const renamed = uniquePackFilename(conflict.incoming.name, existingNames);
    const renamedFile = new File([conflict.incoming], renamed, {
      type: conflict.incoming.type,
      lastModified: conflict.incoming.lastModified,
    });
    const nextFiles = [...packFiles, renamedFile];
    packFiles = nextFiles;
    switchGzToTarGzIfNeeded(nextFiles.length);
  }

  function removePackFile(idx: number) {
    packFiles = packFiles.filter((_, i) => i !== idx);
    packedOutput = null;
  }

  function handleExtractSelected(files: File[]) {
    if (files.length === 0) return;
    extractFiles = files;
    extractFile = files[0];
    extractedItems = [];
    errorMsg = null;
    warnings = [];
  }

  function outputExtFor(fmt: ArchiveFormat): string {
    return fmt === "zip"
      ? ".zip"
      : fmt === "tar.gz"
        ? ".tar.gz"
        : fmt === "tar"
          ? ".tar"
          : fmt === "7z"
            ? ".7z"
            : ".gz";
  }

  function mimeFor(fmt: ArchiveFormat): string {
    return fmt === "zip"
      ? "application/zip"
      : fmt === "7z"
        ? "application/x-7z-compressed"
        : fmt === "tar"
          ? "application/x-tar"
          : "application/gzip";
  }

  async function handlePack() {
    if (packFiles.length === 0 || isBusy || pendingConflicts.length > 0) return;
    const selectedFormat = format;
    const filesSnapshot = [...packFiles];
    const totalBytesSnapshot = filesSnapshot.reduce((acc, f) => acc + f.size, 0);
    const selectedBundleName = bundleName;
    const selectedSevenZipPreset = sevenZipPreset;
    if (selectedFormat === "7z" && sevenZipPassword.length > 0 && sevenZipPassword.trim().length === 0) {
      errorMsg = "Password cannot contain only whitespace. Enter non-whitespace characters or leave it empty for an unencrypted archive.";
      return;
    }
    const selectedSevenZipPassword = normalizeArchivePassword(sevenZipPassword);
    const selectedIncludeChecksums = includeChecksums;
    const selectedPar2Redundancy = selectedFormat !== "gz" ? par2Redundancy : 0;
    const selectedStreamDirect = streamDirectToDisk;

    if (selectedFormat === "gz" && filesSnapshot.length > 1) {
      errorMsg = "Gzip (.gz) holds a single file. Select TAR.GZ, ZIP, or 7-Zip for multiple files.";
      return;
    }

    isBusy = true;
    progress = 0.02;
    statusMessage = `Preparing ${selectedFormat.toUpperCase()} archive...`;
    errorMsg = null;
    warnings = [];
    packedOutput = null;

    let releaseWake: () => Promise<void> = async () => {};
    try {
      const cleanBase = (selectedBundleName.trim() || "archive").replace(/[^a-zA-Z0-9._-]+/g, "_");
      const filename =
        selectedFormat === "gz"
          ? `${filesSnapshot[0].name}.gz`
          : `${cleanBase}${outputExtFor(selectedFormat)}`;
      const canStream =
        selectedFormat === "zip" || selectedFormat === "tar" || selectedFormat === "tar.gz";
      const useStreaming =
        canStream &&
        (selectedStreamDirect || totalBytesSnapshot >= STREAMING_THRESHOLD_BYTES);

      // Open save destination picker immediately on user click before awaiting wake lock or scheduler.
      let preOpenedPicker: SavePickerHandle | null = null;
      if (useStreaming) {
        preOpenedPicker = await tryOpenSaveFilePicker(filename);
      }

      releaseWake = await acquireWakeLock();
      if (useStreaming && (selectedFormat === "zip" || selectedFormat === "tar" || selectedFormat === "tar.gz")) {
        const streamFormat = selectedFormat;
        const streamWarnings: EngineWarning[] = [];
        const result = await runScheduled(
          { kind: "archive", label: filename, bytes: totalBytesSnapshot },
          async () => {
            let items = filesSnapshot.map((f) => ({ name: f.name, file: f as Blob }));
            let prePlanned = false;
            if (selectedIncludeChecksums) {
              if (totalBytesSnapshot <= CHECKSUM_STREAM_CAP_BYTES) {
                statusMessage = "Computing SHA-256 manifest...";
                const { manifestData, entryPaths, manifestPath } =
                  await buildSha256ManifestFromBlobs(items, { format: streamFormat });
                if (streamFormat === "tar" || streamFormat === "tar.gz") {
                  items = items.map((it, i) => ({ ...it, name: entryPaths[i] }));
                  prePlanned = true;
                }
                items.push({
                  name: manifestPath,
                  file: new File([manifestData as unknown as BlobPart], manifestPath, {
                    type: "text/plain",
                  }),
                });
              } else {
                streamWarnings.push({
                  code: "checksums-omitted",
                  engine: "archives",
                  severity: "warn",
                  message:
                    "CHECKSUMS.sha256 manifest was omitted because queued files exceed the 256 MiB streaming checksum limit.",
                });
              }
            }
            let totalOut = 0;
            const saved = await saveStreamOrBlob(
              filename,
              mimeFor(streamFormat),
              async (writeChunk) => {
                const res = await streamCreateArchive(items, streamFormat, writeChunk, {
                  prePlanned,
                  onProgress: (r, msg) => {
                    progress = r;
                    statusMessage = msg;
                  },
                });
                totalOut = res.totalBytes;
              },
              (blob, name) => triggerBlobDownload(blob, name),
              preOpenedPicker,
            );
            return { totalOut: saved.bytes || totalOut, method: saved.method };
          },
        );

        if (selectedPar2Redundancy > 0) {
          streamWarnings.push({
            code: "par2-omitted",
            engine: "par2",
            severity: "warn",
            message:
              "PAR2 recovery sidecar was omitted because streamed archives write directly without buffering the full output.",
          });
        }
        warnings = streamWarnings;
        packedOutput = {
          filename,
          uncompressedBytes: totalBytesSnapshot,
          compressedBytes: result.totalOut,
          blob: null,
          savedDirectly: true,
        };
        if (streamWarnings.length > 0) {
          toast(streamWarnings[0].message, "warn");
        } else {
          toast(
            result.method === "picker"
              ? `Streamed ${filename} directly to disk`
              : `Created ${filename}`,
            "success",
          );
        }
      } else {
        const res = await runScheduled(
          { kind: "archive", label: filename, bytes: totalBytesSnapshot },
          async () => {
            const entries: ArchiveFile[] = [];
            for (let i = 0; i < filesSnapshot.length; i++) {
              const f = filesSnapshot[i];
              statusMessage = `Reading ${f.name} (${i + 1}/${filesSnapshot.length})...`;
              progress = ((i + 0.5) / filesSnapshot.length) * 0.35;
              entries.push({
                name: f.name,
                data: new Uint8Array(await f.arrayBuffer()),
              });
            }
            return await createArchive(
              entries,
              selectedFormat,
              cleanBase,
              (r, msg) => {
                progress = 0.35 + r * 0.65;
                statusMessage = msg;
              },
              {
                sevenZipPreset: selectedSevenZipPreset,
                password: selectedSevenZipPassword,
                includeChecksums: selectedIncludeChecksums,
              },
            );
          },
        );

        const nextWarnings: EngineWarning[] = [...(res.warnings ?? [])];
        const blob = new Blob([res.data as unknown as BlobPart], { type: res.mimeType });
        // Assign the created archive immediately so a PAR2 sidecar failure never discards it.
        packedOutput = {
          filename: res.filename,
          uncompressedBytes: res.uncompressedBytes,
          compressedBytes: res.compressedBytes,
          blob,
          savedDirectly: false,
        };

        if (selectedPar2Redundancy === 5 || selectedPar2Redundancy === 10 || selectedPar2Redundancy === 20) {
          if (res.data.byteLength <= PAR2_MEMORY_CAP_BYTES) {
            try {
              statusMessage = `Generating ${selectedPar2Redundancy}% PAR2 recovery data...`;
              const par2Res = await runScheduled(
                { kind: "archive", label: `${res.filename}.par2`, bytes: res.data.byteLength },
                async () =>
                  await createPar2Async(
                    [{ name: res.filename, data: res.data }],
                    { redundancyPct: selectedPar2Redundancy },
                  ),
              );
              const par2Blob = new Blob([par2Res.combinedPar2 as unknown as BlobPart], {
                type: "application/octet-stream",
              });
              packedOutput = {
                ...packedOutput,
                par2Blob,
                par2Filename: `${res.filename}.par2`,
              };
            } catch (par2Err) {
              const par2Msg = par2Err instanceof Error ? par2Err.message : String(par2Err);
              nextWarnings.push({
                code: "par2-failed",
                engine: "par2",
                severity: "warn",
                message: `Created ${res.filename}, but PAR2 sidecar generation failed (sidecar omitted): ${par2Msg}`,
              });
            }
          } else {
            nextWarnings.push({
              code: "par2-omitted",
              engine: "par2",
              severity: "warn",
              message: `PAR2 sidecar was omitted because ${res.filename} exceeds the 64 MiB in-memory PAR2 limit.`,
            });
          }
        }

        warnings = nextWarnings;
        if (warnings.length > 0) {
          toast(warnings[0].message, "warn");
        } else {
          toast(`Packed ${res.filename}`, "success");
        }
      }
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError") {
        statusMessage = "Cancelled by user";
        return;
      }
      const failure = entryError(err, "Archive creation failed");
      errorMsg = failure.error;
      toast(failure.error, "error", undefined, { log: failure.errorLog });
    } finally {
      isBusy = false;
      await releaseWake();
      if (isArchivesRoute(currentRoute.get())) applyStaged();
    }
  }

  async function handleExtract() {
    const targetFiles = extractFiles.length > 0 ? [...extractFiles] : extractFile ? [extractFile] : [];
    const targetFile = targetFiles[0];
    if (!targetFile || isBusy) return;
    const selectedExtractPassword = normalizeArchivePassword(extractPassword);

    isBusy = true;
    progress = 0.05;
    statusMessage =
      targetFiles.length > 1
        ? `Extracting ${targetFiles.length} archives...`
        : `Inspecting ${targetFile.name}...`;
    errorMsg = null;
    warnings = [];
    extractedItems = [];

    const releaseWake = await acquireWakeLock();
    try {
      const perArchive: Array<ArchiveFile[]> = new Array(targetFiles.length).fill([]);
      const renamedDuplicates: string[] = [];
      let doneCount = 0;
      await runBatch(
        targetFiles,
        async (arch, idx) => {
          const items = await extractArchive(
            new Uint8Array(await arch.arrayBuffer()),
            arch.name,
            {
              password: selectedExtractPassword,
              onDuplicate: (orig, renamed) => {
                renamedDuplicates.push(`${orig} → ${renamed}`);
              },
              onProgress: (r, msg) => {
                if (targetFiles.length === 1) {
                  progress = 0.25 + r * 0.75;
                  statusMessage = msg;
                }
              },
            },
          );
          const prefix =
            targetFiles.length > 1
              ? `${arch.name.replace(ARCHIVE_EXT_RE, "") || `archive-${idx + 1}`}/`
              : "";
          perArchive[idx] = items.map((it) => ({
            ...it,
            name: `${prefix}${it.name}`,
          }));
          doneCount++;
          if (targetFiles.length > 1) {
            progress = Math.min(0.99, doneCount / targetFiles.length);
            statusMessage = `Extracted ${doneCount}/${targetFiles.length} archives...`;
          }
        },
        resolvedConcurrency(),
        (arch) => ({ kind: "archive", label: arch.name, bytes: arch.size }),
      );
      if (extractFile !== targetFile) return;
      const items = perArchive.flat();
      extractedItems = items;
      if (renamedDuplicates.length > 0) {
        const preview = renamedDuplicates.slice(0, 3).join(", ");
        const extra = renamedDuplicates.length > 3 ? ` (+${renamedDuplicates.length - 3} more)` : "";
        warnings = [
          {
            code: "zip-duplicate-entries",
            engine: "zip",
            severity: "info",
            message: `Renamed ${renamedDuplicates.length} duplicate ZIP entr${renamedDuplicates.length === 1 ? "y" : "ies"} to prevent overwriting: ${preview}${extra}.`,
          },
        ];
      }
      progress = 1;
      statusMessage = `Extracted ${items.length} file${items.length === 1 ? "" : "s"}.`;
      toast(`Extracted ${items.length} file${items.length === 1 ? "" : "s"}`, "success");
    } catch (err) {
      if (extractFile !== targetFile) return;
      const failure = entryError(err, "Archive extraction failed");
      errorMsg = failure.error;
      toast(failure.error, "error", undefined, { log: failure.errorLog });
    } finally {
      isBusy = false;
      await releaseWake();
      if (isArchivesRoute(currentRoute.get())) applyStaged();
    }
  }

  function downloadExtractedItem(item: ArchiveFile) {
    const clean = item.name.split("/").pop() || "extracted-file";
    const blob = new Blob([item.data as unknown as BlobPart], { type: "application/octet-stream" });
    triggerBlobDownload(blob, clean);
  }

  async function downloadAllExtracted() {
    if (extractedItems.length === 0) return;
    const total = extractedItems.reduce((acc, it) => acc + it.data.byteLength, 0);
    const items = extractedItems.map((it) => ({
      name: it.name,
      blob: new Blob([it.data as unknown as BlobPart], { type: "application/octet-stream" }),
    }));
    const base = (extractFile?.name ?? "extracted").replace(ARCHIVE_EXT_RE, "") || "extracted";
    if (total > MAX_ZIP_MEMORY_BUDGET) {
      await downloadBatchStreaming(items, `${base}-files.zip`);
    } else {
      await downloadBatch(items, `${base}-files.zip`);
    }
  }

  async function addRecoverFiles(incoming: File[]) {
    if (isBusy || incoming.length === 0) return;
    const epochAtStart = recoverSelectionEpoch;
    pendingRecoverIntakeCount++;
    try {
      const classified: Array<{ file: File; isPar2: boolean }> = [];
      for (const f of incoming) {
        let isPar2 = /\.par2$/i.test(f.name);
        if (!isPar2 && f.size >= 8) {
          try {
            const head = new Uint8Array(await f.slice(0, 8).arrayBuffer());
            isPar2 = new TextDecoder().decode(head) === "PAR2\0PKT";
          } catch {
            // fallback to extension check
          }
        }
        classified.push({ file: f, isPar2 });
      }
      if (epochAtStart !== recoverSelectionEpoch) return;

      recoverSelectionEpoch++;
      errorMsg = null;
      recoverReport = null;
      repairedOutputs = [];
      const nextPar2 = [...recoverPar2Files];
      const nextTargets = [...recoverTargetFiles];
      for (const { file: f, isPar2 } of classified) {
        if (isPar2) {
          if (!nextPar2.some((p) => p.name === f.name && p.size === f.size)) nextPar2.push(f);
        } else {
          if (!nextTargets.some((t) => t.name === f.name && t.size === f.size)) nextTargets.push(f);
        }
      }
      recoverPar2Files = nextPar2;
      recoverTargetFiles = nextTargets;
    } finally {
      pendingRecoverIntakeCount = Math.max(0, pendingRecoverIntakeCount - 1);
    }
  }

  async function handlePar2Verify() {
    if (recoverPar2Files.length === 0 || isBusy || pendingRecoverIntakeCount > 0) return;
    const epochAtStart = recoverSelectionEpoch;
    const par2Snapshot = [...recoverPar2Files];
    const targetsSnapshot = [...recoverTargetFiles];
    const totalJobBytes =
      par2Snapshot.reduce((sum, f) => sum + f.size, 0) +
      targetsSnapshot.reduce((sum, f) => sum + f.size, 0);

    isBusy = true;
    progress = 0.2;
    statusMessage = "Verifying PAR2 slice hashes & CRC-32...";
    errorMsg = null;
    recoverReport = null;
    repairedOutputs = [];
    try {
      const report = await runScheduled(
        { kind: "archive", label: par2Snapshot[0].name, bytes: totalJobBytes },
        async () => {
          const par2Bufs = await Promise.all(
            par2Snapshot.map(async (f) => new Uint8Array(await f.arrayBuffer())),
          );
          const targets = await Promise.all(
            targetsSnapshot.map(async (f) => ({
              name: f.name,
              data: new Uint8Array(await f.arrayBuffer()),
            })),
          );
          return await verifyPar2Async(par2Bufs, targets);
        },
      );
      if (
        epochAtStart !== recoverSelectionEpoch ||
        recoverPar2Files.length !== par2Snapshot.length ||
        recoverTargetFiles.length !== targetsSnapshot.length ||
        par2Snapshot.some((f, i) => recoverPar2Files[i] !== f) ||
        targetsSnapshot.some((f, i) => recoverTargetFiles[i] !== f)
      ) {
        return;
      }
      recoverReport = report;
      progress = 1;
      statusMessage = "PAR2 verification complete.";
      const allIntact = report.files.every((f) => f.status === "intact");
      const missingEmptyCount = report.files.filter(
        (f) => f.status === "missing" && f.expectedLength === 0,
      ).length;
      const truncationCount = report.files.filter((f) => f.needsTruncation).length;
      if (allIntact) {
        toast("All PAR2-protected files are 100% intact", "success");
      } else if (report.missingOrDamagedSlices === 0 && (missingEmptyCount > 0 || truncationCount > 0)) {
        const parts: string[] = [];
        if (missingEmptyCount > 0) parts.push(`${missingEmptyCount} empty file(s) missing`);
        if (truncationCount > 0) parts.push(`${truncationCount} file(s) have extra trailing bytes`);
        toast(`${parts.join("; ")} — use Repair to restore cleanly`, "warn");
      } else if (report.canRepair) {
        toast(
          `${report.missingOrDamagedSlices} damaged slice(s) detected — repairable with ${report.availableRecoverySlices} recovery slice(s)`,
          "warn",
        );
      } else if (report.missingOrDamagedSlices > report.availableRecoverySlices) {
        toast(
          `Damage exceeds available recovery slices (${report.missingOrDamagedSlices} > ${report.availableRecoverySlices})`,
          "error",
        );
      } else {
        toast(
          `Available recovery slices (${report.availableRecoverySlices}) cannot solve the damaged slice matrix`,
          "error",
        );
      }
    } catch (err) {
      if (epochAtStart !== recoverSelectionEpoch) return;
      const failure = entryError(err, "PAR2 verification failed");
      errorMsg = failure.error;
      toast(failure.error, "error", undefined, { log: failure.errorLog });
    } finally {
      isBusy = false;
      if (isArchivesRoute(currentRoute.get())) applyStaged();
    }
  }

  async function handlePar2Repair() {
    if (recoverPar2Files.length === 0 || isBusy || pendingRecoverIntakeCount > 0) return;
    const par2Snapshot = [...recoverPar2Files];
    const targetsSnapshot = [...recoverTargetFiles];
    const totalJobBytes =
      par2Snapshot.reduce((sum, f) => sum + f.size, 0) +
      targetsSnapshot.reduce((sum, f) => sum + f.size, 0);

    isBusy = true;
    progress = 0.1;
    statusMessage = "Running GF(2^16) Reed-Solomon repair...";
    errorMsg = null;
    repairedOutputs = [];
    const releaseWake = await acquireWakeLock();
    try {
      const repaired = await runScheduled(
        { kind: "archive", label: par2Snapshot[0].name, bytes: totalJobBytes },
        async () => {
          const par2Bufs = await Promise.all(
            par2Snapshot.map(async (f) => new Uint8Array(await f.arrayBuffer())),
          );
          const targets = await Promise.all(
            targetsSnapshot.map(async (f) => ({
              name: f.name,
              data: new Uint8Array(await f.arrayBuffer()),
            })),
          );
          return await repairWithPar2Async(par2Bufs, targets, {
            onProgress: (r, msg) => {
              progress = r;
              statusMessage = msg;
            },
          });
        },
      );
      repairedOutputs = repaired;
      const totalFixed = repaired.reduce((sum, f) => sum + f.repairedSlices, 0);
      const recreatedCount = repaired.filter((f) => f.action === "recreated").length;
      const truncatedCount = repaired.filter((f) => f.action === "truncated").length;
      if (totalFixed > 0) {
        toast(`Repaired ${totalFixed} damaged slice(s) cleanly`, "success");
      } else if (recreatedCount > 0 || truncatedCount > 0) {
        const actions: string[] = [];
        if (recreatedCount > 0) actions.push(`recreated ${recreatedCount} empty file(s)`);
        if (truncatedCount > 0) actions.push(`truncated ${truncatedCount} file(s)`);
        toast(`Verified ${repaired.length} output(s) (${actions.join(", ")})`, "success");
      } else {
        toast("Files verified intact", "success");
      }
    } catch (err) {
      const failure = entryError(err, "PAR2 repair failed");
      errorMsg = failure.error;
      toast(failure.error, "error", undefined, { log: failure.errorLog });
    } finally {
      isBusy = false;
      await releaseWake();
      if (isArchivesRoute(currentRoute.get())) applyStaged();
    }
  }
</script>

<div class="tool-wrap cz-tool-view">
  <HubHeader
    title="Archives & 7-Zip"
    description="Create and extract ZIP (Zip64), 7-Zip (.7z), TAR, TAR.GZ, and GZIP archives locally in your browser with path-traversal protection and chunked streaming."
    icon="archive"
    tools={ARCHIVE_HUB_TOOLS}
    activeToolId={mode === "recover" ? "tools/archives?mode=recover" : "tools/archives"}
    onSelectTool={(id) => {
      if (id === "tools/archives?mode=recover") {
        mode = "recover";
        errorMsg = null;
      } else if (id === "tools/archives") {
        mode = "pack";
        errorMsg = null;
      }
      navigate(id);
    }}
  />

  <div class="cz-arch-mode-bar" role="tablist" aria-label="Archive operation">
    <button
      type="button"
      role="tab"
      aria-selected={mode === "pack"}
      class="cz-seg-btn {mode === 'pack' ? 'is-active' : ''}"
      onclick={() => setArchiveMode("pack")}
    >
      Create Archive (Pack)
    </button>
    <button
      type="button"
      role="tab"
      aria-selected={mode === "extract"}
      class="cz-seg-btn {mode === 'extract' ? 'is-active' : ''}"
      onclick={() => setArchiveMode("extract")}
    >
      Extract Archive (Unpack)
    </button>
    <button
      type="button"
      role="tab"
      aria-selected={mode === "recover"}
      class="cz-seg-btn {mode === 'recover' ? 'is-active' : ''}"
      onclick={() => setArchiveMode("recover")}
    >
      Verify &amp; Repair (.par2)
    </button>
  </div>

  {#if warnings.length > 0}
    <WarningBanner {warnings} onDismiss={() => (warnings = [])} />
  {/if}

  {#if mode === "pack"}
    <div class="cz-tool-settings-bar">
      <div class="cz-setting-item">
        <label class="cz-setting-label" for="arch-fmt">Format</label>
        <select id="arch-fmt" class="cz-select" bind:value={format} disabled={isBusy}>
          <option value="zip">.zip (Universal / Zip64)</option>
          <option value="7z">.7z (7-Zip LZMA2 — lazy CDN WASM)</option>
          <option value="tar.gz">.tar.gz (POSIX Tar + Gzip)</option>
          <option value="tar">.tar (Uncompressed POSIX Tar)</option>
          <option value="gz">.gz (Single-file Gzip)</option>
        </select>
      </div>

      {#if format !== "gz"}
        <div class="cz-setting-item">
          <label class="cz-setting-label" for="arch-name">Archive Name</label>
          <input
            id="arch-name"
            type="text"
            class="cz-input"
            bind:value={bundleName}
            placeholder="archive"
          />
        </div>
      {/if}

      {#if format === "7z"}
        <div class="cz-setting-item">
          <label class="cz-setting-label" for="arch-7z-preset">Compression</label>
          <select id="arch-7z-preset" class="cz-select" bind:value={sevenZipPreset}>
            <option value="fast">Fast (Low RAM)</option>
            <option value="balanced">Balanced (Recommended)</option>
            <option value="high">High Ratio (Dictionary capped)</option>
          </select>
        </div>

        <div class="cz-setting-item cz-setting-pw-col">
          <div class="cz-setting-item">
            <label class="cz-setting-label" for="arch-7z-pw">AES-256 Password (optional)</label>
            <div class="cz-pw-row">
              <input
                id="arch-7z-pw"
                type={showSevenZipPw ? "text" : "password"}
                class="cz-input"
                bind:value={sevenZipPassword}
                placeholder="Optional AES-256 password"
                autocomplete="new-password"
              />
              <button
                type="button"
                class="cz-btn cz-btn-ghost cz-btn-sm"
                onclick={() => (showSevenZipPw = !showSevenZipPw)}
              >
                {showSevenZipPw ? "Hide" : "Show"}
              </button>
            </div>
          </div>
          {#if sevenZipPassword.length > 0}
            <PassphraseMeter passphrase={sevenZipPassword} />
          {/if}
        </div>
      {:else if supportsDiskStream}
        <label class="cz-checkbox-label">
          <input type="checkbox" bind:checked={streamDirectToDisk} />
          <span>Stream directly to disk (ideal for &gt;64 MB archives)</span>
        </label>
      {/if}

      {#if format !== "gz"}
        <label class="cz-checkbox-label">
          <input id="arch-checksums" type="checkbox" bind:checked={includeChecksums} disabled={isBusy} />
          <span>Include <code>CHECKSUMS.sha256</code> verification manifest</span>
        </label>

        <div class="cz-setting-item">
          <label class="cz-setting-label" for="arch-par2">Recovery Parity (.par2)</label>
          <select id="arch-par2" class="cz-select" bind:value={par2Redundancy} disabled={isBusy}>
            <option value={0}>Off</option>
            <option value={5}>5% PAR2 recovery</option>
            <option value={10}>10% PAR2 recovery (Recommended)</option>
            <option value={20}>20% PAR2 recovery (Archival)</option>
          </select>
        </div>
      {/if}
    </div>

    {#if checksumOmittedInStream}
      <p class="cz-engine-note" role="status">
        <strong>Note:</strong> <code>CHECKSUMS.sha256</code> manifest will be omitted in streaming mode because queued files exceed 256 MiB.
      </p>
    {/if}
    {#if par2UnavailableReason}
      <p class="cz-engine-note" role="status">
        <strong>Note:</strong> {par2UnavailableReason}
      </p>
    {/if}

    {#if format === "7z"}
      <p class="cz-engine-note">
        7-Zip WASM (~1.2 MB) loads lazily from <code>cdn.jsdelivr.net</code> and enforces <strong>AES-256 with encrypted headers (<code>-mhe=on</code>)</strong> when a password is set. Memory dictionary caps protect 32-bit WebAssembly tabs.
        {#if opfsReady.available}
          OPFS scratch streaming is available in this browser.
        {/if}
      </p>
    {:else if format === "zip"}
      <p class="cz-engine-note">
        Standard ZIP archives are unencrypted (CompressZ avoids weak ZipCrypto). For 256-bit encrypted bundles, use <strong>.7z</strong> with a password or lock the archive inside <a href="/tools/vault" onclick={(e) => { e.preventDefault(); navigate("tools/vault"); }}>Encrypted Vault (.cz26)</a>.
      </p>
    {/if}

    <FileDropzone
      accept="*/*"
      icon="archive"
      title="Drop any files to bundle into {outputExtFor(format)}"
      subtitle={format === "gz" ? "Single file for .gz compression" : "Multiple files, documents, media, or folders' contents"}
      hasFiles={packFiles.length > 0}
      multiple={format !== "gz"}
      onFiles={addPackFiles}
    />

    {#if pendingConflicts.length > 0}
      {@const nextConflict = pendingConflicts[0].incoming}
      <div class="cz-arch-conflict" role="alert">
        <div class="cz-arch-conflict-copy">
          <strong>File already queued:</strong>
          <span>{nextConflict.name} ({formatBytes(nextConflict.size)}) matches a queued file name and size.</span>
        </div>
        <div class="cz-arch-actions">
          <button
            type="button"
            class="cz-btn cz-btn-secondary cz-btn-sm"
            disabled={isBusy}
            onclick={() => resolvePackConflict("rename")}
          >
            Keep Both (Rename)
          </button>
          <button
            type="button"
            class="cz-btn cz-btn-primary cz-btn-sm"
            disabled={isBusy}
            onclick={() => resolvePackConflict("replace")}
          >
            Replace Existing
          </button>
          <button
            type="button"
            class="cz-btn cz-btn-ghost cz-btn-sm"
            disabled={isBusy}
            onclick={() => resolvePackConflict("skip")}
          >
            Skip
          </button>
        </div>
      </div>
    {/if}

    {#if packFiles.length > 0}
      <div class="cz-arch-panel">
        <div class="cz-arch-panel-head">
          <div>
            <strong>{packFiles.length} file{packFiles.length === 1 ? "" : "s"} queued</strong>
            <span class="cz-muted">({formatBytes(totalPackBytes)} total)</span>
          </div>
          <div class="cz-arch-actions">
            <button
              type="button"
              class="cz-btn cz-btn-ghost cz-btn-sm"
              disabled={isBusy}
              onclick={() => {
                packFiles = [];
                pendingConflicts = [];
                packedOutput = null;
              }}
            >
              Clear
            </button>
            <button
              type="button"
              class="cz-btn cz-btn-primary"
              disabled={isBusy || pendingConflicts.length > 0}
              onclick={handlePack}
            >
              {isBusy ? "Packing..." : `Create ${outputExtFor(format)} Archive`}
            </button>
          </div>
        </div>

        <ul class="cz-arch-file-list">
          {#each packFiles as f, idx (`${f.name}:${f.size}:${idx}`)}
            <li class="cz-arch-file-row">
              <span class="cz-arch-file-name" title={f.name}>{f.name}</span>
              <span class="cz-arch-file-size">{formatBytes(f.size)}</span>
              <button
                type="button"
                class="cz-btn cz-btn-ghost cz-btn-sm"
                aria-label="Remove {f.name}"
                disabled={isBusy}
                onclick={() => removePackFile(idx)}
              >
                <MacIcon name="close" size={12} />
              </button>
            </li>
          {/each}
        </ul>
      </div>
    {/if}

    {#if packedOutput}
      <div class="cz-arch-result">
        <div>
          <strong>{packedOutput.filename}</strong>
          <div class="cz-muted">
            {formatBytes(packedOutput.uncompressedBytes)} → {formatBytes(packedOutput.compressedBytes)}
          </div>
        </div>
        <div class="cz-arch-actions">
          {#if packedOutput.blob}
            <button
              type="button"
              class="cz-btn cz-btn-primary"
              onclick={() => packedOutput?.blob && triggerBlobDownload(packedOutput.blob, packedOutput.filename)}
            >
              <MacIcon name="download" size={14} /> Download {packedOutput.filename}
            </button>
          {:else}
            <span class="cz-badge">Saved cleanly</span>
          {/if}
          {#if packedOutput.par2Blob && packedOutput.par2Filename}
            <button
              type="button"
              class="cz-btn cz-btn-secondary"
              onclick={() => packedOutput?.par2Blob && packedOutput?.par2Filename && triggerBlobDownload(packedOutput.par2Blob, packedOutput.par2Filename)}
            >
              <MacIcon name="download" size={14} /> Download {packedOutput.par2Filename}
            </button>
          {/if}
        </div>
      </div>
    {/if}
  {:else if mode === "extract"}
    <div class="cz-tool-settings-bar">
      <div class="cz-setting-item">
        <label class="cz-setting-label" for="arch-ext-pw">Archive Password (if encrypted .7z)</label>
        <div class="cz-pw-row">
          <input
            id="arch-ext-pw"
            type={showExtractPw ? "text" : "password"}
            class="cz-input"
            bind:value={extractPassword}
            placeholder="Leave blank if unencrypted"
            autocomplete="off"
          />
          <button
            type="button"
            class="cz-btn cz-btn-ghost cz-btn-sm"
            onclick={() => (showExtractPw = !showExtractPw)}
          >
            {showExtractPw ? "Hide" : "Show"}
          </button>
        </div>
      </div>
    </div>

    <FileDropzone
      accept=".zip,.7z,.tar,.gz,.tgz,.tar.gz,application/zip,application/x-7z-compressed,application/gzip,application/x-tar"
      icon="folder-open"
      title="Drop .zip, .7z, .tar, .tar.gz, or .gz archive(s)"
      subtitle="ZIP limits: up to {ZIP_EXTRACT_LIMITS.maxEntries.toLocaleString()} entries, {formatBytes(ZIP_EXTRACT_LIMITS.maxEntryBytes)} per file, {formatBytes(ZIP_EXTRACT_LIMITS.maxAggregateBytes)} total, {ZIP_EXTRACT_LIMITS.maxCompressionRatio}:1 ratio guard"
      multiple={true}
      hasFiles={extractFile !== null}
      onFiles={handleExtractSelected}
    />

    {#if extractFile}
      <div class="cz-arch-panel">
        <div class="cz-arch-panel-head">
          <div>
            {#if extractFiles.length > 1}
              <strong>{extractFiles.length} archives queued</strong>
              <span class="cz-muted">({formatBytes(extractFiles.reduce((s, f) => s + f.size, 0))})</span>
            {:else}
              <strong>{extractFile.name}</strong>
              <span class="cz-muted">({formatBytes(extractFile.size)})</span>
            {/if}
          </div>
          <div class="cz-arch-actions">
            <button
              type="button"
              class="cz-btn cz-btn-ghost cz-btn-sm"
              disabled={isBusy}
              onclick={() => {
                extractFile = null;
                extractFiles = [];
                extractedItems = [];
              }}
            >
              Clear
            </button>
            <button
              type="button"
              class="cz-btn cz-btn-primary"
              disabled={isBusy}
              onclick={handleExtract}
            >
              {isBusy ? "Extracting..." : "Extract Files"}
            </button>
          </div>
        </div>

        {#if extractedItems.length > 0}
          <div class="cz-arch-extracted-head">
            <span>{extractedItems.length} file{extractedItems.length === 1 ? "" : "s"} extracted</span>
            {#if extractedItems.length > 1}
              <button type="button" class="cz-btn cz-btn-secondary cz-btn-sm" onclick={downloadAllExtracted}>
                <MacIcon name="download" size={13} /> Download All (.zip)
              </button>
            {/if}
          </div>
          <ul class="cz-arch-file-list">
            {#each extractedItems as item, idx (`${item.name}:${idx}`)}
              <li class="cz-arch-file-row">
                <span class="cz-arch-file-name" title={item.name}>{item.name}</span>
                <span class="cz-arch-file-size">{formatBytes(item.data.byteLength)}</span>
                <button
                  type="button"
                  class="cz-btn cz-btn-ghost cz-btn-sm"
                  onclick={() => downloadExtractedItem(item)}
                >
                  Save
                </button>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    {/if}
  {:else}
    <p class="cz-engine-note">
      Drop your <code>.par2</code> parity file(s) together with the protected data file(s) (.zip, .7z, .cz26, .pdf, or any binary) to verify slice hashes and reconstruct corrupted bytes locally in-browser.
      Packets whose body fails MD5 are skipped so remaining recovery slices stay usable, but <code>.par2</code> files with damaged packet headers (magic/length) or truncation cannot be parsed.
    </p>

    <FileDropzone
      accept=".par2,*/*"
      icon="repair"
      title="Drop .par2 recovery file(s) and protected file(s)"
      subtitle="Cleanroom GF(2^16) PAR2 verification & repair — compatible with par2cmdline and MultiPar"
      multiple={true}
      hasFiles={recoverPar2Files.length > 0 || recoverTargetFiles.length > 0}
      onFiles={(files) => void addRecoverFiles(files)}
    />

    {#if recoverPar2Files.length > 0 || recoverTargetFiles.length > 0}
      <div class="cz-arch-panel">
        <div class="cz-arch-panel-head">
          <div>
            <strong>{recoverPar2Files.length} .par2 file(s) · {recoverTargetFiles.length} target file(s)</strong>
          </div>
          <div class="cz-arch-actions">
            <button
              type="button"
              class="cz-btn cz-btn-ghost cz-btn-sm"
              disabled={isBusy}
              onclick={() => {
                recoverSelectionEpoch++;
                recoverPar2Files = [];
                recoverTargetFiles = [];
                recoverReport = null;
                repairedOutputs = [];
              }}
            >
              Clear
            </button>
            <button
              type="button"
              class="cz-btn cz-btn-secondary"
              disabled={isBusy || pendingRecoverIntakeCount > 0 || recoverPar2Files.length === 0}
              onclick={handlePar2Verify}
            >
              Verify Integrity
            </button>
            <button
              type="button"
              class="cz-btn cz-btn-primary"
              disabled={isBusy || pendingRecoverIntakeCount > 0 || recoverPar2Files.length === 0}
              onclick={handlePar2Repair}
            >
              Repair Damaged Files
            </button>
          </div>
        </div>

        <ul class="cz-arch-file-list">
          {#each recoverPar2Files as pf, idx (`par2:${pf.name}:${idx}`)}
            <li class="cz-arch-file-row">
              <span class="cz-badge">PAR2</span>
              <span class="cz-arch-file-name">{pf.name}</span>
              <span class="cz-arch-file-size">{formatBytes(pf.size)}</span>
            </li>
          {/each}
          {#each recoverTargetFiles as tf, idx (`target:${tf.name}:${idx}`)}
            <li class="cz-arch-file-row">
              <span class="cz-badge">TARGET</span>
              <span class="cz-arch-file-name">{tf.name}</span>
              <span class="cz-arch-file-size">{formatBytes(tf.size)}</span>
            </li>
          {/each}
        </ul>

        {#if recoverReport}
          <div class="cz-par2-report">
            <div class="cz-par2-summary">
              <span>Slice size: {formatBytes(recoverReport.sliceSize)}</span>
              <span>Damaged/missing slices: {recoverReport.missingOrDamagedSlices} / {recoverReport.totalDataSlices}</span>
              <span>Recovery slices available: {recoverReport.availableRecoverySlices}</span>
              <strong>
                {#if recoverReport.files.every((f) => f.status === "intact")}
                  All files intact
                {:else if recoverReport.canRepair}
                  Repairable
                {:else if recoverReport.missingOrDamagedSlices > recoverReport.availableRecoverySlices}
                  Insufficient recovery slices
                {:else}
                  Singular recovery matrix (cannot repair)
                {/if}
              </strong>
            </div>
            <ul class="cz-arch-file-list">
              {#each recoverReport.files as rf (rf.name)}
                <li class="cz-arch-file-row">
                  <span class="cz-arch-file-name">{rf.name}</span>
                  <span class="cz-arch-file-size">
                    {rf.needsTruncation ? "TRUNCATION NEEDED" : rf.status.toUpperCase()} ({rf.intactSlices}/{rf.totalSlices} slices intact)
                  </span>
                </li>
              {/each}
            </ul>
          </div>
        {/if}

        {#if repairedOutputs.length > 0}
          <div class="cz-arch-extracted-head">
            <span>Repaired &amp; Verified Outputs</span>
          </div>
          <ul class="cz-arch-file-list">
            {#each repairedOutputs as ro (ro.name)}
              <li class="cz-arch-file-row">
                <span class="cz-arch-file-name">{ro.name}</span>
                <span class="cz-arch-file-size">
                  {#if ro.action === "recreated"}
                    recreated (empty) · {formatBytes(ro.data.byteLength)}
                  {:else if ro.action === "truncated"}
                    truncated to verified size · {formatBytes(ro.data.byteLength)}
                  {:else}
                    {ro.repairedSlices} slice(s) repaired · {formatBytes(ro.data.byteLength)}
                  {/if}
                </span>
                <button
                  type="button"
                  class="cz-btn cz-btn-primary cz-btn-sm"
                  onclick={() =>
                    triggerBlobDownload(
                      new Blob([ro.data as unknown as BlobPart], { type: "application/octet-stream" }),
                      ro.name,
                    )
                  }
                >
                  <MacIcon name="download" size={13} /> Download {ro.name}
                </button>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    {/if}
  {/if}

  {#if isBusy}
    <ProgressStatus {progress} {statusMessage} />
  {/if}

  {#if errorMsg}
    <div class="cz-error-box" role="alert">
      <strong>Archive error:</strong> {errorMsg}
    </div>
  {/if}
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
  .cz-arch-mode-bar {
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
  }
  .cz-setting-pw-col {
    flex-direction: column;
    align-items: stretch;
    gap: 0.2rem;
  }
  .cz-par2-report {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding-top: 0.4rem;
    border-top: 1px solid var(--border);
  }
  .cz-par2-summary {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem 1.25rem;
    font-size: 0.82rem;
    color: var(--text-2);
  }
  .cz-setting-label {
    font-size: 0.85rem;
    font-weight: 600;
    color: var(--text-2);
  }
  .cz-select,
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
  .cz-engine-note {
    font-size: 0.82rem;
    color: var(--text-3);
    margin: 0;
  }
  .cz-arch-panel,
  .cz-arch-result,
  .cz-arch-conflict {
    border: 1px solid var(--border);
    border-radius: var(--r);
    background: var(--surface);
    padding: 1rem 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
  }
  .cz-arch-conflict {
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    border-color: var(--brand);
  }
  .cz-arch-conflict-copy {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
    font-size: 0.86rem;
  }
  .cz-arch-result {
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
  }
  .cz-arch-panel-head,
  .cz-arch-extracted-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.75rem;
  }
  .cz-arch-actions {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .cz-arch-file-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    max-height: 280px;
    overflow-y: auto;
  }
  .cz-arch-file-row {
    display: flex;
    align-items: center;
    gap: 0.65rem;
    padding: 0.45rem 0.65rem;
    border-radius: var(--r-sm);
    background: var(--surface2);
    border: 1px solid var(--border);
  }
  .cz-arch-file-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.84rem;
    font-family: var(--mono);
  }
  .cz-arch-file-size {
    font-size: 0.78rem;
    color: var(--text-3);
    flex-shrink: 0;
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
    .cz-select,
    .cz-input {
      width: 100%;
      min-height: 40px;
      font-size: 16px;
    }
  }
</style>
