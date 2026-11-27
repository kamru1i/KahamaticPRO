<script lang="ts">
  import { onDestroy } from "svelte";
  import {
    Camera,
    ChevronDown,
    ChevronRight,
    Move,
    Plus,
    RotateCcw,
    Trash2,
    X,
  } from "@lucide/svelte";
  import type {
    AutoTrackMode,
    CameraPanStop,
    CameraPresetConfig,
    EaseStyle,
    ProjectContext,
  } from "../lib/types";

  interface Props {
    ctx: ProjectContext | null;
    cameraConfig: CameraPresetConfig;
    busy: boolean;
    onChangeConfig: (next: CameraPresetConfig) => void;
    onCaptureFrame: () => Promise<string>;
    onSetAnchorPoint: (vpX: number, vpY: number) => Promise<boolean>;
    onRunManualZoom: (
      targetNormX: number,
      targetNormY: number,
      zoomScalePct: number,
      transitionSec: number,
      easeStyle: EaseStyle,
      usePremiereAnchor: boolean,
      panStops?: CameraPanStop[]
    ) => Promise<void>;
    onRunZoomedPan: (
      targetNormX: number,
      targetNormY: number,
      transitionSec: number,
      easeStyle: EaseStyle,
      usePremiereAnchor: boolean,
      targetScalePct?: number
    ) => Promise<void>;
    onRunAutoCamera: () => Promise<void>;
    onResetClip: () => Promise<void>;
    onLog: (msg: string, isError?: boolean) => void;
  }

  let {
    ctx,
    cameraConfig,
    busy,
    onChangeConfig,
    onCaptureFrame,
    onSetAnchorPoint,
    onRunManualZoom,
    onRunZoomedPan,
    onRunAutoCamera,
    onResetClip,
    onLog,
  }: Props = $props();

  const QUICK_SPOTS = [
    { id: "tl", label: "TL", x: 0.12, y: 0.12 },
    { id: "tc", label: "TC", x: 0.5, y: 0.12 },
    { id: "tr", label: "TR", x: 0.88, y: 0.12 },
    { id: "ml", label: "ML", x: 0.12, y: 0.5 },
    { id: "c", label: "C", x: 0.5, y: 0.5 },
    { id: "mr", label: "MR", x: 0.88, y: 0.5 },
    { id: "bl", label: "BL", x: 0.12, y: 0.88 },
    { id: "bc", label: "BC", x: 0.5, y: 0.88 },
    { id: "br", label: "BR", x: 0.88, y: 0.88 },
  ] as const;

  let subMode = $state<"manual" | "auto">("manual");
  let anchorNormX = $state(0.5);
  let anchorNormY = $state(0.5);
  let dragging = $state(false);
  let padEl = $state<HTMLDivElement | null>(null);
  let framePreviewUrl = $state("");
  let capturingFrame = $state(false);
  let showPanStops = $state(false);

  // Live 2-way Premiere Anchor sync state (coalesced timer + in-flight guard so macOS CEF drag never stalls)
  let syncingPremiere = false;
  let queuedSync: { x: number; y: number } | null = null;
  let syncTimer: ReturnType<typeof setTimeout> | null = null;
  let suppressPremierePollUntil = 0;
  let premiereSynced = $state(false);

  // Live Effect Controls Scale awareness: default matches clip's unzoomed base scale
  let clipBaseScale = $derived.by(() => {
    const raw = ctx?.activeAnchor?.baseScale ?? ctx?.activeAnchor?.scale ?? 100;
    return Number.isFinite(raw) && raw > 0 ? Number(raw.toFixed(1)) : 100;
  });
  let livePlayheadScale = $derived.by(() => {
    const raw = ctx?.activeAnchor?.scale ?? clipBaseScale;
    return Number.isFinite(raw) && raw > 0 ? Number(raw.toFixed(1)) : clipBaseScale;
  });
  let isZoomedAtPlayhead = $derived(livePlayheadScale > clipBaseScale + 1.0);

  let manualZoomScalePct = $state<number>(100);
  let lastSyncedBaseScale = 100;

  $effect(() => {
    const nextBase = clipBaseScale;
    if (Math.abs(nextBase - lastSyncedBaseScale) > 0.25) {
      lastSyncedBaseScale = nextBase;
      manualZoomScalePct = nextBase;
    }
  });

  // Live sync FROM Premiere Pro Program Monitor -> our unified Anchor Pad
  $effect(() => {
    const a = ctx?.activeAnchor;
    if (!a || dragging || syncingPremiere || queuedSync || Date.now() < suppressPremierePollUntil) {
      return;
    }
    const vx = Math.max(0, Math.min(1, Number(a.x.toFixed(3))));
    const vy = Math.max(0, Math.min(1, Number(a.y.toFixed(3))));
    if (Math.abs(vx - anchorNormX) > 0.004 || Math.abs(vy - anchorNormY) > 0.004) {
      anchorNormX = vx;
      anchorNormY = vy;
    }
    premiereSynced = true;
  });

  // Multi-stop pan path inside I..O
  let panStops = $state<CameraPanStop[]>([]);
  let activeStopId = $state<string | null>(null);
  let stopSeq = 0;

  let frameW = $derived(ctx?.frameWidth || 1920);
  let frameH = $derived(ctx?.frameHeight || 1080);
  let isPortrait = $derived(frameH > frameW);
  let padMaxH = $derived(isPortrait ? 200 : 170);
  let hasValidIo = $derived(
    Boolean(ctx && ctx.inSec !== null && ctx.outSec !== null && ctx.outSec > ctx.inSec)
  );

  let activeStop = $derived(
    activeStopId ? panStops.find((s) => s.id === activeStopId) ?? null : null
  );

  let displayFocusX = $derived(activeStop ? activeStop.targetNormX : anchorNormX);
  let displayFocusY = $derived(activeStop ? activeStop.targetNormY : anchorNormY);

  let isCentered = $derived(
    Math.abs(displayFocusX - 0.5) < 0.01 && Math.abs(displayFocusY - 0.5) < 0.01
  );

  let activeScalePct = $derived(
    subMode === "manual" ? manualZoomScalePct : cameraConfig.zoomScalePct
  );
  let zoomDeltaPct = $derived(Number((manualZoomScalePct - clipBaseScale).toFixed(1)));
  let canApplyManualZoom = $derived(manualZoomScalePct > clipBaseScale + 0.5);

  let sliderMin = $derived(subMode === "manual" ? Math.floor(clipBaseScale) : 108);
  let sliderMax = $derived(
    subMode === "manual"
      ? Math.max(250, Math.ceil(clipBaseScale + 150))
      : Math.max(220, Math.ceil(clipBaseScale + 120))
  );

  let previewZoomRatio = $derived(
    Math.max(
      1,
      (isZoomedAtPlayhead && !canApplyManualZoom ? livePlayheadScale : activeScalePct) /
        Math.max(1, clipBaseScale)
    )
  );
  let hasPreviewCrop = $derived(previewZoomRatio > 1.01);
  let boxW = $derived(Math.min(100, (1 / previewZoomRatio) * 100));
  let boxH = $derived(boxW);
  let boxLeft = $derived(Math.max(0, Math.min(100 - boxW, displayFocusX * 100 - boxW / 2)));
  let boxTop = $derived(Math.max(0, Math.min(100 - boxH, displayFocusY * 100 - boxH / 2)));

  let sortedPanStops = $derived([...panStops].sort((a, b) => a.tlSec - b.tlSec));

  let pathPoints = $derived.by(() => {
    const pts: Array<{ id: string | null; label: string; x: number; y: number }> = [
      { id: null, label: "1", x: anchorNormX, y: anchorNormY },
    ];
    sortedPanStops.forEach((st, idx) => {
      pts.push({ id: st.id, label: String(idx + 2), x: st.targetNormX, y: st.targetNormY });
    });
    return pts;
  });

  function update(patch: Partial<CameraPresetConfig>) {
    onChangeConfig({ ...cameraConfig, ...patch });
  }

  function formatScale(val: number): string {
    return Number.isInteger(val) ? `${val}%` : `${val.toFixed(1)}%`;
  }

  function setManualScale(next: number) {
    const clamped = Math.max(clipBaseScale, Math.min(400, Number(next.toFixed(1))));
    manualZoomScalePct = clamped;
    if (clamped > clipBaseScale + 0.5) {
      update({ zoomScalePct: Math.round(clamped) });
    }
  }

  async function flushPremiereAnchorSync() {
    if (syncingPremiere || !queuedSync) return;
    syncingPremiere = true;
    try {
      while (queuedSync) {
        const next = queuedSync;
        queuedSync = null;
        suppressPremierePollUntil = Date.now() + 1800;
        const ok = await onSetAnchorPoint(next.x, next.y);
        premiereSynced = ok;
      }
    } finally {
      syncingPremiere = false;
    }
  }

  function schedulePremiereSync(x: number, y: number, immediate = false) {
    queuedSync = { x, y };
    if (immediate) {
      if (syncTimer) {
        clearTimeout(syncTimer);
        syncTimer = null;
      }
      void flushPremiereAnchorSync();
      return;
    }
    if (!syncTimer) {
      syncTimer = setTimeout(() => {
        syncTimer = null;
        void flushPremiereAnchorSync();
      }, 75);
    }
  }

  function setUnifiedPoint(x: number, y: number, syncImmediate = false) {
    const nx = Number(Math.max(0, Math.min(1, x)).toFixed(3));
    const ny = Number(Math.max(0, Math.min(1, y)).toFixed(3));

    if (activeStopId) {
      panStops = panStops.map((s) =>
        s.id === activeStopId ? { ...s, targetNormX: nx, targetNormY: ny } : s
      );
      return;
    }

    anchorNormX = nx;
    anchorNormY = ny;
    suppressPremierePollUntil = Date.now() + 1800;
    schedulePremiereSync(nx, ny, syncImmediate);
  }

  function readPadClientCoords(clientX: number, clientY: number): { x: number; y: number } | null {
    if (!padEl) return null;
    const rect = padEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
    };
  }

  function onWindowMouseMove(e: MouseEvent) {
    if (!dragging) return;
    if (e.buttons === 0) {
      stopDrag();
      return;
    }
    e.preventDefault();
    const pt = readPadClientCoords(e.clientX, e.clientY);
    if (!pt) return;
    setUnifiedPoint(pt.x, pt.y, false);
  }

  function onWindowMouseUp(e: MouseEvent) {
    if (!dragging) return;
    const pt = readPadClientCoords(e.clientX, e.clientY);
    if (pt) {
      setUnifiedPoint(pt.x, pt.y, true);
    } else if (!activeStopId) {
      schedulePremiereSync(anchorNormX, anchorNormY, true);
    }
    stopDrag();
  }

  function stopDrag() {
    dragging = false;
    window.removeEventListener("mousemove", onWindowMouseMove, true);
    window.removeEventListener("mouseup", onWindowMouseUp, true);
    window.removeEventListener("blur", stopDrag);
  }

  function startDrag(e: MouseEvent, jumpImmediately: boolean) {
    if (busy || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    dragging = true;
    suppressPremierePollUntil = Date.now() + 2500;
    if (jumpImmediately) {
      const pt = readPadClientCoords(e.clientX, e.clientY);
      if (pt) {
        // Defer Premiere evalScript slightly (~75ms) so macOS CEF mouse capture is never disrupted on mousedown
        setUnifiedPoint(pt.x, pt.y, false);
      }
    }
    window.addEventListener("mousemove", onWindowMouseMove, true);
    window.addEventListener("mouseup", onWindowMouseUp, true);
    window.addEventListener("blur", stopDrag);
  }

  onDestroy(() => {
    stopDrag();
    if (syncTimer) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
  });

  function addPanStop() {
    const inS = ctx?.inSec ?? 0;
    const outS = ctx?.outSec ?? inS + 4;
    const ph = ctx?.playheadSec ?? (inS + outS) / 2;
    let tlSec: number;
    if (hasValidIo && ph > inS + 0.25 && ph < outS - 0.25) {
      tlSec = Number(ph.toFixed(2));
    } else if (hasValidIo) {
      const span = outS - inS;
      const frac = Math.min(0.82, (panStops.length + 1) / (panStops.length + 2));
      tlSec = Number((inS + span * frac).toFixed(2));
    } else {
      tlSec = Number(Math.max(0, ph).toFixed(2));
    }

    const prev = pathPoints[pathPoints.length - 1] || { x: 0.5, y: 0.5 };
    const id = `pan_${++stopSeq}_${Date.now()}`;
    panStops = [
      ...panStops,
      {
        id,
        tlSec,
        targetNormX: prev.x >= 0.5 ? 0.14 : 0.86,
        targetNormY: prev.y <= 0.5 ? 0.84 : 0.16,
      },
    ];
    activeStopId = id;
    showPanStops = true;
  }

  function updatePanStopTime(id: string, nextSec: number) {
    if (!Number.isFinite(nextSec) || nextSec < 0) return;
    panStops = panStops.map((s) =>
      s.id === id ? { ...s, tlSec: Number(nextSec.toFixed(2)) } : s
    );
  }

  function removePanStop(id: string) {
    panStops = panStops.filter((s) => s.id !== id);
    if (activeStopId === id) activeStopId = null;
  }

  async function handleGrabFrame() {
    capturingFrame = true;
    try {
      framePreviewUrl = await onCaptureFrame();
    } catch (e: any) {
      onLog(e?.message || String(e), true);
    } finally {
      capturingFrame = false;
    }
  }

  async function handleSlidePanAtPlayhead() {
    const targetScaleOverride = canApplyManualZoom ? manualZoomScalePct : undefined;
    await onRunZoomedPan(
      displayFocusX,
      displayFocusY,
      cameraConfig.transitionSec,
      cameraConfig.defaultEase,
      false,
      targetScaleOverride
    );
  }
</script>

<div class="divide-y divide-[#2a2a2e] text-[11px]">
  <!-- Mode & Unified 2-Way Live Anchor Display -->
  <section class="space-y-2.5 px-3 py-3">
    <div class="flex items-center justify-between gap-2">
      <div class="grid flex-1 grid-cols-2 rounded bg-[#141416] p-0.5">
        <button
          type="button"
          disabled={busy}
          onclick={() => (subMode = "manual")}
          class={`rounded-[3px] py-1 text-[10px] font-medium transition ${
            subMode === "manual" ? "bg-[#2c2c32] text-zinc-100" : "text-zinc-500 hover:text-zinc-300"
          }`}
        >
          Manual
        </button>
        <button
          type="button"
          disabled={busy}
          onclick={() => (subMode = "auto")}
          class={`rounded-[3px] py-1 text-[10px] font-medium transition ${
            subMode === "auto" ? "bg-[#2c2c32] text-zinc-100" : "text-zinc-500 hover:text-zinc-300"
          }`}
        >
          Auto Track
        </button>
      </div>

      {#if subMode === "manual"}
        <div class="flex items-center gap-1 font-mono text-[10px] text-zinc-500">
          <span>Base {formatScale(clipBaseScale)}</span>
          {#if isZoomedAtPlayhead}
            <span class="text-amber-400">· {formatScale(livePlayheadScale)}</span>
          {/if}
        </div>
      {/if}
    </div>

    {#if subMode === "manual"}
      <!-- Unified Live Anchor Header -->
      <div class="flex items-center justify-between gap-1.5">
        <div class="flex items-center gap-1.5">
          {#if activeStop}
            <button
              type="button"
              onclick={() => (activeStopId = null)}
              class="rounded bg-[#27241e] px-1.5 py-0.5 text-[10px] font-medium text-amber-300 hover:bg-[#332e24]"
            >
              Pan Stop #{sortedPanStops.findIndex((s) => s.id === activeStop?.id) + 2} · Done
            </button>
          {:else}
            <span class="text-[10px] font-medium text-zinc-300">Anchor Point</span>
            {#if ctx && premiereSynced}
              <span
                class="h-1.5 w-1.5 rounded-full bg-amber-400"
                title="2-way synced with Premiere Pro Program Monitor"
              ></span>
            {/if}
          {/if}
        </div>

        <div class="flex items-center gap-1">
          <span class="font-mono text-[10px] text-zinc-400">
            {Math.round(displayFocusX * 100)}%, {Math.round(displayFocusY * 100)}%
          </span>
          {#if !isCentered}
            <button
              type="button"
              disabled={busy}
              onclick={() => setUnifiedPoint(0.5, 0.5, true)}
              title="Reset Anchor Point to center (50%, 50%)"
              class="rounded px-1 py-0.5 text-[9px] text-zinc-500 hover:bg-[#27272c] hover:text-zinc-200"
            >
              Reset
            </button>
          {/if}
          <button
            type="button"
            disabled={busy || capturingFrame}
            onclick={handleGrabFrame}
            title="Grab playhead frame as preview background"
            class="flex items-center gap-1 rounded border border-[#2f2f35] bg-[#222226] px-1.5 py-0.5 text-[10px] text-zinc-300 hover:bg-[#2c2c32] disabled:opacity-40"
          >
            <Camera class="h-3 w-3" />
            <span>{capturingFrame ? "..." : "Frame"}</span>
          </button>
          {#if framePreviewUrl}
            <button
              type="button"
              onclick={() => (framePreviewUrl = "")}
              title="Clear preview frame"
              class="rounded p-0.5 text-zinc-500 hover:text-zinc-200"
            >
              <X class="h-3 w-3" />
            </button>
          {/if}
        </div>
      </div>

      <!-- Unified Proportional Interactive Anchor Monitor (Native Mouse Drag, CEP-Safe) -->
      <div class="flex justify-center">
        <div
          bind:this={padEl}
          role="slider"
          tabindex="0"
          aria-label="Draggable live anchor point pad"
          aria-valuenow={Math.round(displayFocusX * 100)}
          style={`width: min(100%, ${Math.round((padMaxH * frameW) / frameH)}px); aspect-ratio: ${frameW} / ${frameH}; max-height: ${padMaxH}px;`}
          onmousedown={(e) => startDrag(e, true)}
          class={`relative select-none overflow-hidden rounded border bg-[#121214] ${
            dragging ? "cursor-grabbing border-amber-500/70" : "cursor-crosshair border-[#323238]"
          }`}
        >
          {#if framePreviewUrl}
            <img
              src={framePreviewUrl}
              alt="Playhead preview"
              draggable="false"
              class="pointer-events-none absolute inset-0 h-full w-full object-fill opacity-85"
            />
          {/if}

          <!-- Subtle Rule of Thirds -->
          <div class="pointer-events-none absolute inset-y-0 left-1/3 w-px bg-[#222227]"></div>
          <div class="pointer-events-none absolute inset-y-0 left-2/3 w-px bg-[#222227]"></div>
          <div class="pointer-events-none absolute inset-x-0 top-1/3 h-px bg-[#222227]"></div>
          <div class="pointer-events-none absolute inset-x-0 top-2/3 h-px bg-[#222227]"></div>

          <!-- Active Crosshair Guide Lines -->
          <div
            style={`left: ${displayFocusX * 100}%;`}
            class={`pointer-events-none absolute inset-y-0 w-px ${
              dragging ? "bg-amber-400/60" : "bg-zinc-600/25"
            }`}
          ></div>
          <div
            style={`top: ${displayFocusY * 100}%;`}
            class={`pointer-events-none absolute inset-x-0 h-px ${
              dragging ? "bg-amber-400/60" : "bg-zinc-600/25"
            }`}
          ></div>

          {#if pathPoints.length > 1}
            <svg
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              class="pointer-events-none absolute inset-0 h-full w-full"
            >
              <polyline
                fill="none"
                stroke="#f59e0b"
                stroke-opacity="0.7"
                stroke-width="1.1"
                stroke-dasharray="2.5 2"
                points={pathPoints.map((p) => `${(p.x * 100).toFixed(1)},${(p.y * 100).toFixed(1)}`).join(" ")}
              />
            </svg>
          {/if}

          <!-- Zoomed Viewport Crop Box -->
          {#if hasPreviewCrop}
            <div
              style={`left: ${boxLeft}%; top: ${boxTop}%; width: ${boxW}%; height: ${boxH}%;`}
              class="pointer-events-none absolute border border-amber-400/75 bg-amber-500/10"
            ></div>
          {/if}

          {#if pathPoints.length > 1}
            {#each pathPoints as pt (pt.label)}
              <div
                style={`left: ${pt.x * 100}%; top: ${pt.y * 100}%; transform: translate(-50%, -50%);`}
                class="pointer-events-none absolute"
              >
                <div
                  class={`flex h-4 w-4 items-center justify-center rounded-full text-[9px] font-bold ${
                    pt.id === activeStopId
                      ? "bg-white text-zinc-950"
                      : "bg-amber-500 text-zinc-950"
                  }`}
                >
                  {pt.label}
                </div>
              </div>
            {/each}
          {:else}
            <!-- Direct Grabbable Anchor Point Handle (click & drag the dot itself or anywhere in the box) -->
            <button
              type="button"
              tabindex="-1"
              aria-label="Drag anchor point"
              onmousedown={(e) => startDrag(e, false)}
              style={`left: ${displayFocusX * 100}%; top: ${displayFocusY * 100}%; transform: translate(-50%, -50%);`}
              class={`absolute flex h-8 w-8 items-center justify-center rounded-full bg-transparent outline-none ${
                dragging ? "cursor-grabbing" : "cursor-grab"
              }`}
            >
              <svg viewBox="0 0 24 24" class="pointer-events-none h-6 w-6">
                <circle
                  cx="12"
                  cy="12"
                  r="6.5"
                  fill={dragging ? "rgba(245, 158, 11, 0.35)" : "rgba(245, 158, 11, 0.16)"}
                  stroke="#f59e0b"
                  stroke-width="1.7"
                />
                <line x1="12" y1="1.5" x2="12" y2="7" stroke="#f59e0b" stroke-width="1.5" />
                <line x1="12" y1="17" x2="12" y2="22.5" stroke="#f59e0b" stroke-width="1.5" />
                <line x1="1.5" y1="12" x2="7" y2="12" stroke="#f59e0b" stroke-width="1.5" />
                <line x1="17" y1="12" x2="22.5" y2="12" stroke="#f59e0b" stroke-width="1.5" />
                <circle cx="12" cy="12" r="1.8" fill="#fef3c7" />
              </svg>
            </button>
          {/if}
        </div>
      </div>

      <!-- 9-Point Quick Corner Strip -->
      <div class="grid grid-cols-9 gap-1">
        {#each QUICK_SPOTS as spot (spot.id)}
          {@const isSelected =
            Math.abs(displayFocusX - spot.x) < 0.04 && Math.abs(displayFocusY - spot.y) < 0.04}
          <button
            type="button"
            disabled={busy}
            onclick={() => setUnifiedPoint(spot.x, spot.y, true)}
            class={`rounded py-1 font-mono text-[9px] transition ${
              isSelected
                ? "bg-amber-500 font-semibold text-zinc-950"
                : "bg-[#141416] text-zinc-500 hover:bg-[#27272c] hover:text-zinc-200"
            }`}
          >
            {spot.label}
          </button>
        {/each}
      </div>
    {:else}
      <div class="grid grid-cols-2 gap-1.5">
        {#each [
          { id: "red-pen", title: "Active Ink" },
          { id: "motion", title: "Slide Motion" },
        ] as m (m.id)}
          <button
            type="button"
            disabled={busy}
            onclick={() => update({ autoTrackMode: m.id as AutoTrackMode })}
            class={`rounded border py-2 text-[11px] font-medium transition ${
              cameraConfig.autoTrackMode === m.id
                ? "border-amber-500/70 bg-[#27241e] text-zinc-100"
                : "border-[#2c2c32] bg-[#161619] text-zinc-400 hover:text-zinc-200"
            }`}
          >
            {m.title}
          </button>
        {/each}
      </div>
    {/if}
  </section>

  <!-- Scale, Ramp & Actions -->
  <section class="space-y-2.5 px-3 py-3">
    <!-- Scale -->
    <div>
      <div class="mb-1 flex items-center justify-between gap-2">
        <div class="flex items-center gap-1.5">
          <span class="text-[10px] text-zinc-400">Scale</span>
          {#if subMode === "manual" && canApplyManualZoom}
            <span class="font-mono text-[10px] text-amber-400">+{zoomDeltaPct}%</span>
          {/if}
        </div>
        <div class="flex items-center gap-1">
          <input
            type="number"
            min={sliderMin}
            max={400}
            step="1"
            disabled={busy}
            aria-label="Zoom scale percentage"
            value={subMode === "manual" ? manualZoomScalePct : cameraConfig.zoomScalePct}
            oninput={(e) => {
              const v = Number((e.currentTarget as HTMLInputElement).value);
              if (!Number.isFinite(v)) return;
              if (subMode === "manual") setManualScale(v);
              else update({ zoomScalePct: Math.max(105, Math.min(300, Math.round(v))) });
            }}
            class="h-6 w-14 rounded border border-[#303036] bg-[#141416] px-1.5 text-right font-mono text-[11px] text-zinc-100 outline-none focus:border-zinc-500"
          />
          <span class="font-mono text-[10px] text-zinc-500">%</span>
        </div>
      </div>

      <input
        type="range"
        min={sliderMin}
        max={sliderMax}
        step="1"
        disabled={busy}
        value={subMode === "manual" ? manualZoomScalePct : cameraConfig.zoomScalePct}
        oninput={(e) => {
          const v = Number((e.currentTarget as HTMLInputElement).value);
          if (subMode === "manual") setManualScale(v);
          else update({ zoomScalePct: v });
        }}
        class="w-full cursor-pointer"
      />

      {#if subMode === "manual"}
        <div class="mt-1.5 grid grid-cols-5 gap-1">
          <button
            type="button"
            disabled={busy}
            onclick={() => setManualScale(clipBaseScale)}
            class={`rounded py-0.5 font-mono text-[10px] transition ${
              !canApplyManualZoom
                ? "bg-[#2c2c32] text-zinc-100"
                : "bg-[#141416] text-zinc-500 hover:bg-[#242429] hover:text-zinc-200"
            }`}
          >
            Base
          </button>
          {#each [15, 25, 40, 60] as delta (delta)}
            {@const targetVal = Number((clipBaseScale + delta).toFixed(1))}
            <button
              type="button"
              disabled={busy}
              onclick={() => setManualScale(targetVal)}
              class={`rounded py-0.5 font-mono text-[10px] transition ${
                Math.abs(manualZoomScalePct - targetVal) < 0.6
                  ? "bg-amber-500 font-semibold text-zinc-950"
                  : "bg-[#141416] text-zinc-400 hover:bg-[#242429] hover:text-zinc-200"
              }`}
            >
              +{delta}%
            </button>
          {/each}
        </div>
      {/if}
    </div>

    <!-- Ramp & Ease -->
    <div class="grid grid-cols-12 items-center gap-2 pt-0.5">
      <div class="col-span-7">
        <div class="mb-1 flex justify-between text-[10px]">
          <span class="text-zinc-500">Ramp</span>
          <span class="font-mono text-zinc-300">{cameraConfig.transitionSec.toFixed(2)}s</span>
        </div>
        <input
          type="range"
          min="0.15"
          max="1.2"
          step="0.01"
          disabled={busy}
          value={cameraConfig.transitionSec}
          oninput={(e) =>
            update({ transitionSec: Number((e.currentTarget as HTMLInputElement).value) })
          }
          class="w-full cursor-pointer"
        />
      </div>

      <div class="col-span-5">
        <span class="mb-1 block text-right text-[10px] text-zinc-500">Ease</span>
        <div class="grid grid-cols-2 rounded bg-[#141416] p-0.5">
          {#each ["smooth", "snappy"] as ease (ease)}
            <button
              type="button"
              disabled={busy}
              onclick={() => update({ defaultEase: ease as EaseStyle })}
              class={`rounded-[3px] py-0.5 text-[10px] font-medium capitalize transition ${
                cameraConfig.defaultEase === ease
                  ? "bg-[#2c2c32] text-zinc-100"
                  : "text-zinc-500 hover:text-zinc-300"
              }`}
            >
              {ease}
            </button>
          {/each}
        </div>
      </div>
    </div>

    <!-- Clean Actions -->
    <div class="space-y-1.5 pt-1">
      <div class="flex gap-1.5">
        {#if subMode === "manual"}
          <button
            type="button"
            disabled={busy || !hasValidIo || !canApplyManualZoom}
            title={
              !hasValidIo
                ? "Mark In (I) & Out (O) on timeline first"
                : canApplyManualZoom
                  ? "Apply zoom across In/Out toward Anchor Point"
                  : `Increase scale above ${formatScale(clipBaseScale)} to zoom`
            }
            onclick={() =>
              onRunManualZoom(
                anchorNormX,
                anchorNormY,
                manualZoomScalePct,
                cameraConfig.transitionSec,
                cameraConfig.defaultEase,
                false,
                sortedPanStops.length > 0 ? sortedPanStops : undefined
              )
            }
            class="flex-1 rounded bg-amber-500 py-2 text-[11px] font-semibold text-zinc-950 transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-35"
          >
            {busy
              ? "Applying..."
              : !hasValidIo
                ? "Mark I / O to Zoom"
                : !canApplyManualZoom
                  ? `Scale > ${formatScale(clipBaseScale)} to Zoom`
                  : sortedPanStops.length > 0
                    ? `Apply Zoom + ${sortedPanStops.length} Pan`
                    : `Apply Zoom (${formatScale(manualZoomScalePct)})`}
          </button>
        {:else}
          <button
            type="button"
            disabled={busy}
            onclick={onRunAutoCamera}
            class="flex-1 rounded bg-amber-500 py-2 text-[11px] font-semibold text-zinc-950 transition hover:bg-amber-400 disabled:opacity-35"
          >
            {busy ? "Tracking..." : "Run Auto Camera"}
          </button>
        {/if}

        <button
          type="button"
          disabled={busy}
          onclick={onResetClip}
          title="Reset clip Motion"
          class="flex h-8 w-8 shrink-0 items-center justify-center rounded border border-[#303036] bg-[#242428] text-zinc-300 hover:bg-[#2f2f36] disabled:opacity-35"
        >
          <RotateCcw class="h-3.5 w-3.5" />
        </button>
      </div>

      {#if subMode === "manual"}
        <button
          type="button"
          disabled={busy || !ctx}
          onclick={handleSlidePanAtPlayhead}
          title="Slide smoothly to Anchor Point while staying zoomed at current playhead"
          class={`flex w-full items-center justify-center gap-1.5 rounded border py-1.5 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-35 ${
            isZoomedAtPlayhead
              ? "border-amber-500/70 bg-[#27241e] text-amber-200 hover:bg-[#312c22]"
              : "border-[#303036] bg-[#222226] text-zinc-300 hover:bg-[#2c2c32]"
          }`}
        >
          <Move class="h-3 w-3" />
          <span>
            {isZoomedAtPlayhead
              ? `Slide Here (Stay ${formatScale(canApplyManualZoom ? manualZoomScalePct : livePlayheadScale)})`
              : "Slide / Pan at Playhead"}
          </span>
        </button>
      {/if}
    </div>
  </section>

  <!-- Collapsible: Multi-Stop Pan Path inside I/O -->
  {#if subMode === "manual"}
    <section class="px-3 py-2">
      <div class="flex items-center justify-between gap-2">
        <button
          type="button"
          onclick={() => (showPanStops = !showPanStops)}
          class="flex items-center gap-1 py-0.5 text-[11px] font-medium text-zinc-300"
        >
          {#if showPanStops}
            <ChevronDown class="h-3.5 w-3.5 text-zinc-500" />
          {:else}
            <ChevronRight class="h-3.5 w-3.5 text-zinc-500" />
          {/if}
          <span>Pan Stops</span>
          {#if panStops.length > 0}
            <span class="font-mono text-[10px] text-zinc-500">({panStops.length})</span>
          {/if}
        </button>

        <div class="flex items-center gap-1">
          {#if panStops.length > 0}
            <button
              type="button"
              disabled={busy}
              onclick={() => {
                panStops = [];
                activeStopId = null;
              }}
              class="rounded px-1.5 py-0.5 text-[10px] text-zinc-500 hover:text-zinc-200"
            >
              Clear
            </button>
          {/if}
          <button
            type="button"
            disabled={busy}
            onclick={addPanStop}
            class="flex items-center gap-0.5 rounded border border-[#303036] bg-[#242428] px-1.5 py-0.5 text-[10px] text-zinc-200 hover:bg-[#2f2f36]"
          >
            <Plus class="h-3 w-3" />
            <span>Add</span>
          </button>
        </div>
      </div>

      {#if showPanStops && sortedPanStops.length > 0}
        <div class="mt-2 space-y-1">
          {#each sortedPanStops as st, idx (st.id)}
            {@const isEditing = activeStopId === st.id}
            <div
              class={`flex items-center gap-1.5 rounded px-2 py-1 text-[10px] ${
                isEditing ? "bg-[#27241e] ring-1 ring-amber-500/60" : "bg-[#141416]"
              }`}
            >
              <button
                type="button"
                onclick={() => (activeStopId = isEditing ? null : st.id)}
                class="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                <span class="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-amber-500 text-[9px] font-bold text-zinc-950">
                  {idx + 2}
                </span>
                <span class="font-mono text-zinc-300">
                  {Math.round(st.targetNormX * 100)}%, {Math.round(st.targetNormY * 100)}%
                </span>
              </button>

              <input
                type="number"
                step="0.1"
                min="0"
                aria-label={`Pan stop ${idx + 2} time`}
                value={st.tlSec}
                oninput={(e) => updatePanStopTime(st.id, Number((e.currentTarget as HTMLInputElement).value))}
                class="h-5 w-14 rounded border border-[#303036] bg-[#1c1c1e] px-1 text-right font-mono text-[10px] text-zinc-100"
              />
              <span class="text-zinc-600">s</span>
              {#if ctx}
                <button
                  type="button"
                  title="Use playhead time"
                  onclick={() => updatePanStopTime(st.id, ctx.playheadSec)}
                  class="rounded bg-[#242428] px-1.5 py-0.5 text-[9px] text-zinc-300 hover:bg-[#303036]"
                >
                  Now
                </button>
              {/if}
              <button
                type="button"
                title="Remove stop"
                onclick={() => removePanStop(st.id)}
                class="rounded p-0.5 text-zinc-500 hover:text-red-400"
              >
                <Trash2 class="h-3 w-3" />
              </button>
            </div>
          {/each}
        </div>
      {/if}
    </section>
  {/if}
</div>
