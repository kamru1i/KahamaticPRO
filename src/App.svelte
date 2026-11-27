<script lang="ts">
  import { onMount } from "svelte";
  import {
    Archive,
    Redo2,
    RefreshCw,
    Settings,
    Terminal,
    Undo2,
    X,
  } from "@lucide/svelte";
  import BackupBar from "./components/BackupBar.svelte";
  import CameraTab from "./components/CameraTab.svelte";
  import FlowTab from "./components/FlowTab.svelte";
  import PresetBar from "./components/PresetBar.svelte";
  import SettingsDrawer from "./components/SettingsDrawer.svelte";
  import SubtitlesTab from "./components/SubtitlesTab.svelte";
  import TextTab from "./components/TextTab.svelte";
  import {
    callHostFn,
    installCepKeyboardShortcuts,
    isAbortError,
    isCepEnvironment,
    nodeRequire,
    spawnHelper,
    writeSystemClipboardText,
  } from "./lib/cep-node";
  import {
    BUILT_IN_PRESETS,
    DEFAULT_SUBTITLE_CONFIG,
    getAllPresets,
    loadSettings,
    resolveActivePreset,
    saveSettings,
  } from "./lib/settings";
  import { getHistoryStatus } from "./lib/history";
  import { secToFrameTicks, type EasingParamFilter } from "./lib/prproj-xml";
  import type {
    CameraPanStop,
    EaseStyle,
    FlowCurveSpec,
    FlowEaseScope,
    FontOption,
    KahamaticSettings,
    PresetProfile,
    ProjectContext,
    ProjectHistoryStatus,
    SelectedClipsKeyframesResult,
    SubtitleCue,
  } from "./lib/types";
  import {
    checkForUpdates,
    getInstalledVersion,
    installSelfUpdate,
    type UpdateCheckResult,
  } from "./lib/updater";
  import {
    exportSubtitlesToProjectFolder,
    formatSubtitlesAsPlainText,
    runApplyFlowEasingWorkflow,
    runAutoCameraWorkflow,
    runClearTimelineTextWorkflow,
    runGenerateSubtitlesWorkflow,
    runInjectKineticSubtitlesWorkflow,
    runInsertKineticTextWorkflow,
    runManualIoCameraWorkflow,
    runRedoWorkflow,
    runResetClipCameraWorkflow,
    runRestyleTimelineTextWorkflow,
    runUndoWorkflow,
    runZoomedPanWorkflow,
  } from "./lib/workflows";

  type TabId = "subtitles" | "text" | "camera" | "flow";

  const initialSettings = loadSettings();
  const appVersion = getInstalledVersion();

  const EMPTY_HISTORY: ProjectHistoryStatus = {
    canUndo: false,
    canRedo: false,
    undoCount: 0,
    redoCount: 0,
    nextUndoLabel: null,
    nextRedoLabel: null,
    undoEntries: [],
  };

  let settings = $state<KahamaticSettings>(initialSettings);
  let workingPreset = $state<PresetProfile>(structuredClone(resolveActivePreset(initialSettings)));
  let ctx = $state<ProjectContext | null>(null);
  let historyStatus = $state<ProjectHistoryStatus>(EMPTY_HISTORY);
  let activeTab = $state<TabId>("subtitles");
  let subtitleCues = $state<SubtitleCue[]>([]);
  let showBackup = $state(false);
  let showSettings = $state(false);
  let busy = $state(false);
  let transcribing = $state(false);
  let activeAbortController = $state<AbortController | null>(null);
  let clearingIo = $state(false);
  let progressPct = $state(0);
  let statusMsg = $state(isCepEnvironment() ? "Connecting to Premiere Pro..." : "Preview mode");
  let showLogs = $state(false);
  let logSeq = 0;
  let logs = $state<Array<{ id: number; time: string; msg: string; isError: boolean }>>([]);

  let fonts = $state<FontOption[]>([]);
  let loadingFonts = $state(false);

  let updateInfo = $state<UpdateCheckResult | null>(null);
  let checkingUpdate = $state(false);
  let installingUpdate = $state(false);

  let allPresets = $derived(getAllPresets(settings));
  let activeSubtitleConfig = $derived(workingPreset.subtitle ?? DEFAULT_SUBTITLE_CONFIG);
  let hasValidIo = $derived(
    Boolean(ctx && ctx.inSec !== null && ctx.outSec !== null && ctx.outSec > ctx.inSec)
  );
  let isPresetModified = $derived.by(() => {
    const base = resolveActivePreset(settings);
    return (
      JSON.stringify({
        cut: workingPreset.cut,
        text: workingPreset.text,
        camera: workingPreset.camera,
        subtitle: workingPreset.subtitle ?? DEFAULT_SUBTITLE_CONFIG,
      }) !==
      JSON.stringify({
        cut: base.cut,
        text: base.text,
        camera: base.camera,
        subtitle: base.subtitle ?? DEFAULT_SUBTITLE_CONFIG,
      })
    );
  });

  function formatFps(c: ProjectContext): string {
    const exact = c.fpsExact ?? c.fps;
    return Math.abs(exact - c.fps) > 0.01 ? `${exact.toFixed(2)}fps` : `${c.fps}fps`;
  }

  function formatShortTc(sec: number | null | undefined): string {
    if (sec === null || sec === undefined || !Number.isFinite(sec)) return "--:--";
    const s = Math.max(0, sec);
    const m = Math.floor(s / 60);
    const rem = (s % 60).toFixed(1).padStart(4, "0");
    return `${String(m).padStart(2, "0")}:${rem}`;
  }

  function pushLog(msg: string, isError = false) {
    const now = new Date();
    const time = now.toTimeString().slice(0, 8);
    logs = [{ id: ++logSeq, time, msg, isError }, ...logs].slice(0, 40);
    statusMsg = msg;
    if (isError) showLogs = true;
  }

  function updateProgress(pct: number, msg: string) {
    progressPct = Math.max(0, Math.min(100, pct));
    statusMsg = msg;
  }

  let refreshInFlight = false;
  let lastHistoryProjectPath = "";

  function syncHistoryStatus(projectPath?: string, force = false) {
    if (!projectPath || !isCepEnvironment()) {
      if (lastHistoryProjectPath !== "" || force) {
        lastHistoryProjectPath = "";
        historyStatus = EMPTY_HISTORY;
      }
      return;
    }
    if (!force && projectPath === lastHistoryProjectPath) return;
    lastHistoryProjectPath = projectPath;
    try {
      historyStatus = getHistoryStatus(projectPath);
    } catch {
      historyStatus = EMPTY_HISTORY;
    }
  }

  async function refreshContext(silent = false, lightweight = false) {
    if (!isCepEnvironment()) {
      if (!silent) pushLog("Open inside Adobe Premiere Pro to sync sequence.");
      return;
    }
    if (refreshInFlight && silent) {
      return;
    }
    refreshInFlight = true;
    try {
      const prevSeqId = ctx?.sequenceId || null;
      if (lightweight && ctx) {
        const lite = await callHostFn<ProjectContext>("getProjectContext", true);
        if (
          lite &&
          lite.ok &&
          lite.sequenceId === ctx.sequenceId &&
          lite.v1ClipCount === ctx.v1Clips.length &&
          lite.seqEndTicks === ctx.seqEndTicks
        ) {
          ctx = { ...lite, v1Clips: ctx.v1Clips, v1Transitions: ctx.v1Transitions };
          syncHistoryStatus(lite.projectPath);
          return;
        }
      }
      const next = await callHostFn<ProjectContext>("getProjectContext", false);
      if (!next || !next.ok) {
        if (ctx !== null) {
          ctx = null;
          syncHistoryStatus(undefined, true);
          if (silent && !busy) {
            statusMsg = next?.error || "Open a saved Premiere project & sequence.";
          }
        }
        if (!silent) pushLog(next?.error || "No active Premiere sequence open.", true);
        return;
      }
      ctx = next;
      syncHistoryStatus(next.projectPath, !silent);
      if (!silent) {
        statusMsg = `Synced: ${next.sequenceName}`;
      } else if (prevSeqId !== next.sequenceId) {
        statusMsg = `Ready · ${next.sequenceName}`;
      }
    } catch (e: any) {
      ctx = null;
      syncHistoryStatus(undefined, true);
      const errTxt = e?.message || String(e);
      if (!silent) {
        pushLog(`Context error: ${errTxt}`, true);
      } else if (statusMsg.startsWith("Connecting")) {
        statusMsg = `Bridge error: ${errTxt}`;
      }
    } finally {
      refreshInFlight = false;
    }
  }

  async function onClearInOut() {
    if (!ctx || !isCepEnvironment() || busy || clearingIo) return;
    clearingIo = true;
    try {
      await callHostFn("clearSequenceInOut", ctx.sequenceId);
      ctx = { ...ctx, inTicks: null, outTicks: null, inSec: null, outSec: null };
      statusMsg = "Cleared In & Out points";
      await refreshContext(true, true);
    } catch (e: any) {
      pushLog(`Clear I/O failed: ${e?.message || e}`, true);
    } finally {
      clearingIo = false;
    }
  }

  async function handleLoadFonts() {
    if (!isCepEnvironment()) {
      pushLog("Font scan runs inside Premiere Pro on macOS.");
      return;
    }
    loadingFonts = true;
    try {
      const res = await spawnHelper<{ fonts: string[]; details?: FontOption[] }>("list-fonts", {});
      if (Array.isArray(res?.details) && res.details.length > 0) {
        fonts = res.details;
        pushLog(`Loaded ${fonts.length} macOS fonts.`);
      } else if (Array.isArray(res?.fonts)) {
        fonts = res.fonts.map((ps) => ({ postScript: ps, displayName: ps, isBangla: /bangla|bengali/i.test(ps) }));
        pushLog(`Loaded ${fonts.length} macOS fonts.`);
      }
    } catch (e: any) {
      pushLog(`Font scan failed: ${e?.message || e}`, true);
    } finally {
      loadingFonts = false;
    }
  }

  async function handleCheckUpdate(silent = false) {
    if (!settings.githubRepo.trim()) {
      if (!silent) pushLog("Set GitHub Repo in Settings first.", true);
      return;
    }
    checkingUpdate = true;
    try {
      const res = await checkForUpdates(settings.githubRepo, settings.githubToken);
      updateInfo = res;
      if (res?.hasUpdate) {
        pushLog(`Update available: v${res.latestVersion}`);
      } else if (!silent) {
        pushLog(`Up to date (v${res?.currentVersion || appVersion}).`);
      }
    } catch (e: any) {
      if (!silent) pushLog(`Update check failed: ${e?.message || e}`, true);
    } finally {
      checkingUpdate = false;
    }
  }

  async function handleInstallUpdate() {
    if (!updateInfo?.hasUpdate || !updateInfo.downloadUrl) return;
    installingUpdate = true;
    progressPct = 35;
    statusMsg = `Downloading v${updateInfo.latestVersion}...`;
    try {
      await installSelfUpdate(updateInfo.downloadUrl, settings.githubToken);
      progressPct = 100;
      pushLog(`Installed v${updateInfo.latestVersion}. Reloading...`);
      setTimeout(() => {
        window.location.reload();
      }, 900);
    } catch (e: any) {
      progressPct = 0;
      pushLog(`Update install failed: ${e?.message || e}`, true);
    } finally {
      installingUpdate = false;
    }
  }

  function handleSaveSettings(next: KahamaticSettings) {
    settings = next;
    saveSettings(next);
  }

  function handleSelectPreset(id: string) {
    const nextSettings = { ...settings, activePresetId: id };
    handleSaveSettings(nextSettings);
    workingPreset = structuredClone(resolveActivePreset(nextSettings));
    statusMsg = `Preset: ${workingPreset.name}`;
  }

  function handleSaveCustomPreset(name: string) {
    const id = `custom-${Date.now()}`;
    const custom: PresetProfile = {
      ...structuredClone(workingPreset),
      id,
      name,
      isBuiltIn: false,
    };
    const nextSettings: KahamaticSettings = {
      ...settings,
      activePresetId: id,
      customPresets: [...settings.customPresets, custom],
    };
    handleSaveSettings(nextSettings);
    workingPreset = structuredClone(custom);
    pushLog(`Saved preset "${name}".`);
  }

  function handleDeleteCustomPreset(id: string) {
    const nextCustom = settings.customPresets.filter((p) => p.id !== id);
    const nextSettings: KahamaticSettings = {
      ...settings,
      activePresetId: BUILT_IN_PRESETS[0].id,
      customPresets: nextCustom,
    };
    handleSaveSettings(nextSettings);
    workingPreset = structuredClone(resolveActivePreset(nextSettings));
    pushLog("Deleted custom preset.");
  }

  function onCancelActiveTask() {
    if (!activeAbortController) return;
    statusMsg = "Cancelling...";
    activeAbortController.abort();
  }

  async function withWorkflowLock(label: string, fn: () => Promise<void>) {
    if (busy) return;
    busy = true;
    progressPct = 6;
    statusMsg = label;
    try {
      await refreshContext(true);
      await fn();
      await refreshContext(true);
    } catch (e: any) {
      progressPct = 0;
      if (isAbortError(e)) {
        pushLog("Cancelled.", false);
      } else {
        pushLog(e?.message || String(e), true);
      }
    } finally {
      syncHistoryStatus(ctx?.projectPath, true);
      busy = false;
    }
  }

  async function onUndo() {
    await withWorkflowLock("Reverting last change...", async () => {
      if (!ctx) throw new Error("No active Premiere sequence open.");
      const res = await runUndoWorkflow({ ctx, onProgress: updateProgress });
      historyStatus = res.history;
      pushLog(`Reverted: ${res.restoredLabel}`);
    });
  }

  async function onRedo() {
    await withWorkflowLock("Restoring change...", async () => {
      if (!ctx) throw new Error("No active Premiere sequence open.");
      const res = await runRedoWorkflow({ ctx, onProgress: updateProgress });
      historyStatus = res.history;
      pushLog(`Restored: ${res.restoredLabel}`);
    });
  }

  async function onClearTimelineText(scope: "all" | "selected") {
    await withWorkflowLock(
      scope === "selected" ? "Removing selected text..." : "Clearing V2+ text clips...",
      async () => {
        if (!ctx) throw new Error("No active Premiere sequence open.");
        const res = await runClearTimelineTextWorkflow({
          ctx,
          scope,
          onProgress: updateProgress,
        });
        pushLog(`Removed ${res.removedCount} clip(s) on V${res.tracksTouched.join(", V")}.`);
      }
    );
  }

  async function onGenerateSubtitles() {
    await withWorkflowLock("Transcribing audio...", async () => {
      if (!ctx) throw new Error("No active Premiere sequence open.");
      if (!settings.geminiApiKey.trim()) {
        showSettings = true;
        throw new Error("Save your Gemini API Key in Settings first.");
      }
      const ac = new AbortController();
      activeAbortController = ac;
      transcribing = true;
      try {
        const res = await runGenerateSubtitlesWorkflow({
          ctx,
          subtitleConfig: activeSubtitleConfig,
          settings,
          onProgress: updateProgress,
          signal: ac.signal,
        });
        subtitleCues = res.cues;
        pushLog(`Transcribed ${res.cues.length} cues (${res.chunkCount} chunk${res.chunkCount === 1 ? "" : "s"}).`);
      } finally {
        transcribing = false;
        if (activeAbortController === ac) activeAbortController = null;
      }
    });
  }

  async function onInjectSubtitles() {
    await withWorkflowLock("Applying subtitles...", async () => {
      if (!ctx) throw new Error("No active Premiere sequence open.");
      const res = await runInjectKineticSubtitlesWorkflow({
        ctx,
        cues: subtitleCues,
        subtitleConfig: activeSubtitleConfig,
        onProgress: updateProgress,
      });
      pushLog(`Applied ${res.layersInserted} subtitle layer(s) on V${res.tracksUsed.join(", V")}.`);
    });
  }

  async function onSeekToSec(sec: number) {
    if (!ctx || !isCepEnvironment()) return;
    try {
      const ticks = secToFrameTicks(sec, BigInt(ctx.frameTicks)).toString();
      await callHostFn("setPlayheadTicks", ticks, ctx.sequenceId);
    } catch (e: any) {
      pushLog(`Seek error: ${e?.message || e}`, true);
    }
  }

  function onExportSubtitles(format: "srt" | "txt") {
    if (!ctx) {
      pushLog("Open a saved project first.", true);
      return;
    }
    try {
      const res = exportSubtitlesToProjectFolder(ctx, subtitleCues, format);
      pushLog(`Exported ${res.fileName}`);
    } catch (e: any) {
      pushLog(`Export failed: ${e?.message || e}`, true);
    }
  }

  function onCopyTranscript() {
    const txt = formatSubtitlesAsPlainText(subtitleCues);
    if (!txt) return;
    if (isCepEnvironment()) {
      writeSystemClipboardText(txt);
    } else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(txt).catch(() => {});
    }
    pushLog(`Copied ${subtitleCues.length} cues.`);
  }

  async function onRestyleTimelineText(opts: {
    scope: "all" | "selected";
    applyFont: boolean;
    applySize: boolean;
    applyColor: boolean;
  }) {
    await withWorkflowLock("Updating text style...", async () => {
      if (!ctx) throw new Error("No active Premiere sequence open.");
      const res = await runRestyleTimelineTextWorkflow({
        ctx,
        scope: opts.scope,
        fontPostScript: opts.applyFont ? activeSubtitleConfig.fontPostScript : undefined,
        fontSize: opts.applySize ? activeSubtitleConfig.fontSize : undefined,
        colorHex: opts.applyColor ? activeSubtitleConfig.colorHex : undefined,
        onProgress: updateProgress,
      });
      pushLog(`Updated ${res.updatedCount} text clip(s).`);
    });
  }

  async function onInsertText(phraseText: string) {
    await withWorkflowLock("Inserting text...", async () => {
      if (!ctx) throw new Error("No active Premiere sequence open.");
      const res = await runInsertKineticTextWorkflow({
        ctx,
        phraseText,
        textConfig: workingPreset.text,
        onProgress: updateProgress,
      });
      pushLog(`Inserted ${res.wordsInserted} layer(s) on V${res.tracksUsed.join(", V")}.`);
    });
  }

  async function onCaptureCameraFrame(): Promise<string> {
    if (!isCepEnvironment()) {
      throw new Error("Frame capture runs inside Adobe Premiere Pro.");
    }
    await refreshContext(true);
    if (!ctx) throw new Error("No active Premiere sequence open.");
    const fs = nodeRequire<typeof import("node:fs")>("fs");
    const os = nodeRequire<typeof import("node:os")>("os");
    const path = nodeRequire<typeof import("node:path")>("path");
    const base = path.join(os.tmpdir(), `kahamatic_cam_preview_${Date.now()}`);
    const outPng = await callHostFn<string>("exportFrameAtTicks", ctx.playheadTicks, base, ctx.sequenceId);
    try {
      if (!outPng || !fs.existsSync(outPng)) {
        throw new Error("Failed to capture frame from Premiere Pro.");
      }
      const b64 = fs.readFileSync(outPng).toString("base64");
      statusMsg = `Frame captured at ${formatShortTc(ctx.playheadSec)}`;
      return `data:image/png;base64,${b64}`;
    } finally {
      if (outPng) {
        try {
          fs.rmSync(outPng, { force: true });
        } catch {
          // ignore
        }
      }
    }
  }

  async function onRunManualZoom(
    targetNormX: number,
    targetNormY: number,
    zoomScalePct: number,
    transitionSec: number,
    easeStyle: EaseStyle,
    usePremiereAnchor: boolean,
    panStops?: CameraPanStop[]
  ) {
    await withWorkflowLock("Applying zoom...", async () => {
      if (!ctx) throw new Error("No active Premiere sequence open.");
      const res = await runManualIoCameraWorkflow({
        ctx,
        targetNormX,
        targetNormY,
        zoomScalePct,
        transitionSec,
        easeStyle,
        usePremiereAnchor,
        panStops,
        onProgress: updateProgress,
      });
      const stopCount = (panStops || []).length;
      pushLog(
        stopCount > 0
          ? `Applied ${zoomScalePct}% zoom + ${stopCount} pan on ${res.clipsAnimated} clip(s).`
          : `Applied ${zoomScalePct}% zoom on ${res.clipsAnimated} clip(s).`
      );
    });
  }

  async function onRunZoomedPan(
    targetNormX: number,
    targetNormY: number,
    transitionSec: number,
    easeStyle: EaseStyle,
    usePremiereAnchor: boolean,
    targetScalePct?: number
  ) {
    await withWorkflowLock("Sliding camera...", async () => {
      if (!ctx) throw new Error("No active Premiere sequence open.");
      const res = await runZoomedPanWorkflow({
        ctx,
        targetNormX,
        targetNormY,
        transitionSec,
        easeStyle,
        usePremiereAnchor,
        targetScalePct,
        onProgress: updateProgress,
      });
      pushLog(`Slid camera (${res.panScale.toFixed(0)}%) at ${formatShortTc(ctx.playheadSec)}.`);
    });
  }

  async function onRunAutoCamera() {
    await withWorkflowLock("Tracking visual focus...", async () => {
      if (!ctx) throw new Error("No active Premiere sequence open.");
      const ac = new AbortController();
      activeAbortController = ac;
      try {
        const res = await runAutoCameraWorkflow({
          ctx,
          cameraConfig: workingPreset.camera,
          onProgress: updateProgress,
          signal: ac.signal,
        });
        pushLog(`Animated ${res.clipsAnimated} clip(s).`);
      } finally {
        if (activeAbortController === ac) activeAbortController = null;
      }
    });
  }

  async function onResetClipCamera() {
    await withWorkflowLock("Resetting Motion...", async () => {
      if (!ctx) throw new Error("No active Premiere sequence open.");
      await runResetClipCameraWorkflow(ctx);
      progressPct = 100;
      pushLog("Reset clip Motion transform.");
    });
  }

  async function onSetAnchorPoint(vpX: number, vpY: number): Promise<boolean> {
    if (!ctx || !isCepEnvironment() || busy) return false;
    try {
      const res = await callHostFn<{ ok: boolean; synced: boolean; x?: number; y?: number; posX?: number; posY?: number }>(
        "setClipAnchorPoint",
        vpX,
        vpY,
        ctx.sequenceId
      );
      if (res && res.ok && res.synced && ctx.activeAnchor) {
        ctx = {
          ...ctx,
          activeAnchor: {
            ...ctx.activeAnchor,
            x: res.x ?? vpX,
            y: res.y ?? vpY,
            posX: res.posX ?? vpX,
            posY: res.posY ?? vpY,
          },
        };
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  async function onScanFlowKeyframes(): Promise<SelectedClipsKeyframesResult | null> {
    if (!isCepEnvironment()) {
      pushLog("Keyframe scan runs inside Adobe Premiere Pro.");
      return null;
    }
    await refreshContext(true);
    if (!ctx) {
      pushLog("Open a sequence first.", true);
      return null;
    }
    try {
      const res = await callHostFn<SelectedClipsKeyframesResult>("getSelectedClipsKeyframes", ctx.sequenceId);
      const totalParams = res.clips.reduce((acc, c) => acc + c.params.length, 0);
      statusMsg = `Found ${totalParams} keyframed prop(s)`;
      return res;
    } catch (e: any) {
      pushLog(`Scan failed: ${e?.message || e}`, true);
      return null;
    }
  }

  async function onApplyFlowEase(opts: {
    curve: FlowCurveSpec;
    scope: FlowEaseScope;
    paramFilters?: EasingParamFilter[];
  }) {
    await withWorkflowLock("Applying easing...", async () => {
      if (!ctx) throw new Error("No active Premiere sequence open.");
      const res = await runApplyFlowEasingWorkflow({
        ctx,
        curve: opts.curve,
        scope: opts.scope,
        paramFilters: opts.paramFilters,
        onProgress: updateProgress,
      });
      pushLog(`Eased ${res.updatedSegments} segment(s) across ${res.updatedParams} prop(s).`);
    });
  }

  onMount(() => {
    const cleanupKeys = installCepKeyboardShortcuts();
    refreshContext(true);
    if (isCepEnvironment() && settings.githubRepo.trim()) {
      handleCheckUpdate(true);
    }
    if (!isCepEnvironment()) {
      return cleanupKeys;
    }
    const onFocus = () => {
      if (!busy) refreshContext(true, true);
    };
    window.addEventListener("focus", onFocus);
    let pollTick = 0;
    const timer = window.setInterval(() => {
      if (busy || document.hidden) return;
      pollTick += 1;
      // Snappy ~1s live Anchor sync on Camera tab; relaxed ~2s elsewhere
      if (activeTab === "camera" || pollTick % 2 === 0) {
        refreshContext(true, true);
      }
    }, 1000);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
      cleanupKeys();
    };
  });
</script>

<div class="flex h-screen flex-col overflow-hidden bg-[#1c1c1e] text-zinc-200 select-none">
  <!-- Minimal Pro Header -->
  <header class="shrink-0 border-b border-[#2c2c30] bg-[#18181a]">
    <div class="flex items-center justify-between gap-2 px-3 py-1.5">
      <div class="flex min-w-0 items-center gap-1.5" title={`KahamaticPRO v${appVersion}`}>
        <span class="flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] bg-amber-500 text-[10px] font-black text-zinc-950">
          K
        </span>
        <span class="truncate text-[12px] font-semibold tracking-tight text-zinc-100">Kahamatic</span>
        {#if updateInfo?.hasUpdate}
          <button
            type="button"
            onclick={() => (showSettings = true)}
            class="rounded bg-amber-500/20 px-1.5 py-0.5 text-[9px] font-semibold text-amber-300 hover:bg-amber-500/30"
          >
            v{updateInfo.latestVersion}
          </button>
        {/if}
      </div>

      <!-- Quiet Toolbar Icons -->
      <div class="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          disabled={busy || !ctx || !historyStatus.canUndo}
          onclick={onUndo}
          title={
            historyStatus.nextUndoLabel
              ? `Undo (${historyStatus.undoCount}): ${historyStatus.nextUndoLabel}`
              : "Undo"
          }
          class="flex h-6 items-center gap-0.5 rounded px-1.5 text-zinc-300 transition hover:bg-[#2a2a2f] hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-30"
        >
          <Undo2 class="h-3.5 w-3.5" />
          {#if historyStatus.undoCount > 0}
            <span class="font-mono text-[9px] text-zinc-400">{historyStatus.undoCount}</span>
          {/if}
        </button>

        <button
          type="button"
          disabled={busy || !ctx || !historyStatus.canRedo}
          onclick={onRedo}
          title={
            historyStatus.nextRedoLabel
              ? `Redo (${historyStatus.redoCount}): ${historyStatus.nextRedoLabel}`
              : "Redo"
          }
          class="flex h-6 items-center gap-0.5 rounded px-1.5 text-zinc-300 transition hover:bg-[#2a2a2f] hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-30"
        >
          <Redo2 class="h-3.5 w-3.5" />
          {#if historyStatus.redoCount > 0}
            <span class="font-mono text-[9px] text-zinc-400">{historyStatus.redoCount}</span>
          {/if}
        </button>

        <span class="mx-0.5 h-3.5 w-px bg-[#2e2e33]"></span>

        <button
          type="button"
          disabled={busy}
          onclick={() => (showBackup = !showBackup)}
          title="Save version backup"
          class={`flex h-6 w-6 items-center justify-center rounded transition ${
            showBackup
              ? "bg-[#2e2e35] text-amber-400"
              : "text-zinc-400 hover:bg-[#2a2a2f] hover:text-zinc-100"
          }`}
        >
          <Archive class="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          disabled={busy}
          onclick={() => refreshContext(false)}
          title="Sync sequence & In/Out"
          class="flex h-6 w-6 items-center justify-center rounded text-zinc-400 transition hover:bg-[#2a2a2f] hover:text-zinc-100 disabled:opacity-35"
        >
          <RefreshCw class="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onclick={() => (showSettings = !showSettings)}
          title="Settings"
          class={`flex h-6 w-6 items-center justify-center rounded transition ${
            showSettings
              ? "bg-[#2e2e35] text-amber-400"
              : "text-zinc-400 hover:bg-[#2a2a2f] hover:text-zinc-100"
          }`}
        >
          <Settings class="h-3.5 w-3.5" />
        </button>
      </div>
    </div>

    <!-- Universal Sequence + Live In/Out Strip (with 1-Click Clear I/O) -->
    <div class="flex items-center justify-between gap-2 border-t border-[#26262a] bg-[#151517] px-3 py-1 text-[10px]">
      {#if ctx}
        <span class="min-w-0 truncate text-zinc-400" title={`${ctx.projectName} / ${ctx.sequenceName}`}>
          <span class="font-medium text-zinc-300">{ctx.sequenceName}</span>
          <span class="ml-1.5 font-mono text-zinc-500">{ctx.frameWidth}x{ctx.frameHeight} · {formatFps(ctx)}</span>
        </span>

        {#if hasValidIo}
          <div class="flex shrink-0 items-center gap-1">
            <span class="font-mono text-[10px] text-zinc-300">
              {formatShortTc(ctx.inSec)}–{formatShortTc(ctx.outSec)}
            </span>
            <button
              type="button"
              disabled={busy || clearingIo}
              onclick={onClearInOut}
              title="Clear Timeline In & Out (Premiere shortcut: Option+X)"
              class="flex items-center gap-0.5 rounded bg-[#27272c] px-1.5 py-0.5 text-[9px] font-medium text-zinc-300 transition hover:bg-[#34343b] hover:text-white disabled:opacity-40"
            >
              <X class="h-2.5 w-2.5" />
              <span>Clear I/O</span>
            </button>
          </div>
        {:else}
          <span class="shrink-0 font-mono text-[10px] text-zinc-600">No I/O</span>
        {/if}
      {:else}
        <span class="truncate text-zinc-500">
          {isCepEnvironment() ? "No active sequence" : "Browser preview"}
        </span>
      {/if}
    </div>
  </header>

  {#if showBackup}
    <BackupBar {ctx} {busy} onClose={() => (showBackup = false)} onLog={pushLog} />
  {/if}

  {#if showSettings}
    <SettingsDrawer
      {settings}
      {updateInfo}
      {checkingUpdate}
      {installingUpdate}
      {busy}
      onSave={handleSaveSettings}
      onCheckUpdate={() => handleCheckUpdate(false)}
      onInstallUpdate={handleInstallUpdate}
      onClose={() => (showSettings = false)}
      onLog={pushLog}
    />
  {:else}
    <PresetBar
      presets={allPresets}
      activePresetId={settings.activePresetId}
      isModified={isPresetModified}
      {busy}
      onSelect={handleSelectPreset}
      onSaveCustom={handleSaveCustomPreset}
      onDeleteCustom={handleDeleteCustomPreset}
    />

    <!-- Clean 4-Tab Bar -->
    <nav class="grid shrink-0 grid-cols-4 border-b border-[#2c2c30] bg-[#18181a] text-[11px]">
      {#each [
        { id: "subtitles", label: "Subtitles" },
        { id: "text", label: "Text" },
        { id: "camera", label: "Camera" },
        { id: "flow", label: "Flow" },
      ] as tab (tab.id)}
        <button
          type="button"
          onclick={() => (activeTab = tab.id as TabId)}
          class={`border-b-2 py-2 font-medium transition ${
            activeTab === tab.id
              ? "border-amber-500 text-zinc-100"
              : "border-transparent text-zinc-500 hover:text-zinc-300"
          }`}
        >
          {tab.label}
        </button>
      {/each}
    </nav>

    <!-- Active Workspace -->
    <main class="min-h-0 flex-1 overflow-y-auto">
      {#if activeTab === "subtitles"}
        <SubtitlesTab
          {ctx}
          subtitleConfig={activeSubtitleConfig}
          {settings}
          cues={subtitleCues}
          {fonts}
          {loadingFonts}
          {busy}
          {transcribing}
          onChangeConfig={(next) => (workingPreset = { ...workingPreset, subtitle: next })}
          onChangeCues={(next) => (subtitleCues = next)}
          onLoadFonts={handleLoadFonts}
          onOpenSettings={() => (showSettings = true)}
          {onGenerateSubtitles}
          onCancelTranscribe={onCancelActiveTask}
          {onInjectSubtitles}
          {onRestyleTimelineText}
          {onClearTimelineText}
          {onSeekToSec}
          {onExportSubtitles}
          {onCopyTranscript}
        />
      {:else if activeTab === "text"}
        <TextTab
          {ctx}
          textConfig={workingPreset.text}
          {fonts}
          {loadingFonts}
          {busy}
          onChangeConfig={(next) => (workingPreset = { ...workingPreset, text: next })}
          onLoadFonts={handleLoadFonts}
          {onInsertText}
        />
      {:else if activeTab === "camera"}
        <CameraTab
          {ctx}
          cameraConfig={workingPreset.camera}
          {busy}
          onChangeConfig={(next) => (workingPreset = { ...workingPreset, camera: next })}
          onCaptureFrame={onCaptureCameraFrame}
          {onSetAnchorPoint}
          {onRunManualZoom}
          {onRunZoomedPan}
          {onRunAutoCamera}
          onResetClip={onResetClipCamera}
          onLog={pushLog}
        />
      {:else}
        <FlowTab
          {ctx}
          {busy}
          onScanKeyframes={onScanFlowKeyframes}
          onApplyEase={onApplyFlowEase}
        />
      {/if}
    </main>
  {/if}

  <!-- Minimal Status Footer -->
  <footer class="shrink-0 border-t border-[#2a2a2e] bg-[#151517] text-[10px]">
    {#if showLogs}
      <div class="max-h-24 space-y-0.5 overflow-y-auto border-b border-[#26262a] px-3 py-1.5">
        {#if logs.length === 0}
          <div class="text-zinc-600">No events.</div>
        {:else}
          {#each logs as entry (entry.id)}
            <div class="flex gap-1.5 font-mono text-[10px]">
              <span class="shrink-0 text-zinc-600">{entry.time}</span>
              <span class={entry.isError ? "text-red-400" : "text-zinc-400"}>{entry.msg}</span>
            </div>
          {/each}
        {/if}
      </div>
    {/if}

    <div class="h-[2px] w-full bg-[#222226]">
      <div
        style={`width: ${progressPct}%`}
        class={`h-full transition-all duration-300 ${
          busy ? "bg-amber-400" : progressPct === 100 ? "bg-zinc-400" : "bg-amber-500/70"
        }`}
      ></div>
    </div>

    <div class="flex items-center justify-between gap-2 px-3 py-1">
      <span class="min-w-0 flex-1 truncate text-zinc-400" title={statusMsg}>{statusMsg}</span>
      {#if activeAbortController}
        <button
          type="button"
          onclick={onCancelActiveTask}
          class="flex shrink-0 items-center gap-0.5 rounded bg-[#2d1b1d] px-1.5 py-0.5 text-[10px] font-medium text-red-300 hover:bg-[#3d2326]"
        >
          <X class="h-2.5 w-2.5" />
          <span>Cancel</span>
        </button>
      {/if}
      <button
        type="button"
        onclick={() => (showLogs = !showLogs)}
        class="flex shrink-0 items-center gap-1 text-[10px] text-zinc-500 hover:text-zinc-300"
      >
        <Terminal class="h-3 w-3" />
        <span>{showLogs ? "Hide" : logs.length > 0 ? `${logs.length}` : "Log"}</span>
      </button>
    </div>
  </footer>
</div>
