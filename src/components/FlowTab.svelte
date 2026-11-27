<script lang="ts">
  import { onDestroy } from "svelte";
  import { Play, SlidersHorizontal } from "@lucide/svelte";
  import {
    buildFlowCurveSvgPath,
    evaluateFlowCurve,
    FLOW_PRESETS,
    resolveFlowPresetCurve,
  } from "../lib/easing";
  import type { EasingParamFilter } from "../lib/prproj-xml";
  import type {
    EaseDirection,
    FlowCurveSpec,
    FlowEaseScope,
    ProjectContext,
    SelectedClipsKeyframesResult,
  } from "../lib/types";

  interface Props {
    ctx: ProjectContext | null;
    busy: boolean;
    onScanKeyframes: () => Promise<SelectedClipsKeyframesResult | null>;
    onApplyEase: (opts: {
      curve: FlowCurveSpec;
      scope: FlowEaseScope;
      paramFilters?: EasingParamFilter[];
    }) => Promise<void>;
  }

  let { ctx, busy, onScanKeyframes, onApplyEase }: Props = $props();

  const SVG_W = 260;
  const SVG_H = 148;
  const PAD_X = 24;
  const PAD_Y = 24;
  const INNER_W = SVG_W - PAD_X * 2;
  const INNER_H = SVG_H - PAD_Y * 2;

  let selectedPresetId = $state<string>("easy-ease");
  let direction = $state<EaseDirection>("inout");
  let isCustomCurve = $state(false);
  let customX1 = $state(0.33);
  let customY1 = $state(0.0);
  let customX2 = $state(0.67);
  let customY2 = $state(1.0);
  let scope = $state<FlowEaseScope>("all");

  let svgEl = $state<SVGSVGElement | null>(null);
  let draggingHandle = $state<null | "p1" | "p2">(null);

  let scanning = $state(false);
  let scanResult = $state<SelectedClipsKeyframesResult | null>(null);
  let selectedParamKeys = $state<Record<string, boolean>>({});

  let previewProgress = $state(0);
  let previewPlaying = $state(false);
  let rafId: number | null = null;

  let activePresetDef = $derived(FLOW_PRESETS.find((p) => p.id === selectedPresetId) ?? FLOW_PRESETS[0]);

  let activeCurve = $derived.by<FlowCurveSpec>(() => {
    if (isCustomCurve) {
      return {
        kind: "bezier",
        x1: customX1,
        y1: customY1,
        x2: customX2,
        y2: customY2,
        direction,
        label: `Custom`,
      };
    }
    return resolveFlowPresetCurve(selectedPresetId, direction);
  });

  let curvePathD = $derived(buildFlowCurveSvgPath(activeCurve, SVG_W, SVG_H, PAD_X, PAD_Y, 48));
  let previewEasedX = $derived(
    Math.max(-0.08, Math.min(1.08, evaluateFlowCurve(activeCurve, previewProgress)))
  );
  let hasValidIo = $derived(
    Boolean(ctx && ctx.inSec !== null && ctx.outSec !== null && ctx.outSec > ctx.inSec)
  );

  let scannedParams = $derived.by(() => {
    if (!scanResult || !scanResult.clips) return [];
    const map = new Map<
      string,
      { key: string; componentMatchName: string; componentName: string; paramName: string; totalKfs: number }
    >();
    for (const c of scanResult.clips) {
      for (const p of c.params) {
        const key = `${p.componentMatchName}::${p.paramName}`;
        const existing = map.get(key);
        if (existing) existing.totalKfs += p.keyframeCount;
        else {
          map.set(key, {
            key,
            componentMatchName: p.componentMatchName,
            componentName: p.componentName,
            paramName: p.paramName,
            totalKfs: p.keyframeCount,
          });
        }
      }
    }
    return Array.from(map.values());
  });

  let checkedParamFilters = $derived.by<EasingParamFilter[] | undefined>(() => {
    if (scannedParams.length === 0) return undefined;
    const checked = scannedParams.filter((p) => selectedParamKeys[p.key] !== false);
    if (checked.length === scannedParams.length) return undefined;
    return checked.map((p) => ({
      componentMatchName: p.componentMatchName,
      paramName: p.paramName,
    }));
  });

  function mapX(normX: number): number {
    return PAD_X + normX * INNER_W;
  }

  function mapY(normY: number): number {
    return PAD_Y + (1 - normY) * INNER_H;
  }

  function triggerPreviewOnce() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    previewPlaying = true;
    const startMs = performance.now();
    const durationMs = 1100;
    const step = (now: number) => {
      const u = Math.min(1, (now - startMs) / durationMs);
      previewProgress = u;
      if (u < 1) {
        rafId = requestAnimationFrame(step);
      } else {
        previewPlaying = false;
        rafId = null;
      }
    };
    rafId = requestAnimationFrame(step);
  }

  onDestroy(() => {
    stopHandleDrag();
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  });

  function selectPreset(presetId: string) {
    selectedPresetId = presetId;
    isCustomCurve = false;
    const resolved = resolveFlowPresetCurve(presetId, direction);
    customX1 = resolved.x1;
    customY1 = resolved.y1;
    customX2 = resolved.x2;
    customY2 = resolved.y2;
    triggerPreviewOnce();
  }

  function selectDirection(nextDir: EaseDirection) {
    direction = nextDir;
    if (!isCustomCurve) {
      const resolved = resolveFlowPresetCurve(selectedPresetId, nextDir);
      customX1 = resolved.x1;
      customY1 = resolved.y1;
      customX2 = resolved.x2;
      customY2 = resolved.y2;
    }
    triggerPreviewOnce();
  }

  function updateHandleFromClient(clientX: number, clientY: number) {
    if (!svgEl || !draggingHandle) return;
    const rect = svgEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const svgX = ((clientX - rect.left) / rect.width) * SVG_W;
    const svgY = ((clientY - rect.top) / rect.height) * SVG_H;
    const nx = Math.max(0.01, Math.min(0.99, (svgX - PAD_X) / INNER_W));
    const ny = Math.max(-0.5, Math.min(1.5, 1 - (svgY - PAD_Y) / INNER_H));

    if (!isCustomCurve) {
      const cur = activeCurve;
      customX1 = cur.x1;
      customY1 = cur.y1;
      customX2 = cur.x2;
      customY2 = cur.y2;
      isCustomCurve = true;
    }

    if (draggingHandle === "p1") {
      customX1 = Number(nx.toFixed(2));
      customY1 = Number(ny.toFixed(2));
    } else {
      customX2 = Number(nx.toFixed(2));
      customY2 = Number(ny.toFixed(2));
    }
  }

  function onWindowMouseMove(e: MouseEvent) {
    if (!draggingHandle) return;
    if (e.buttons === 0) {
      stopHandleDrag();
      return;
    }
    e.preventDefault();
    updateHandleFromClient(e.clientX, e.clientY);
  }

  function onWindowMouseUp(e: MouseEvent) {
    if (!draggingHandle) return;
    updateHandleFromClient(e.clientX, e.clientY);
    stopHandleDrag();
    triggerPreviewOnce();
  }

  function stopHandleDrag() {
    draggingHandle = null;
    window.removeEventListener("mousemove", onWindowMouseMove, true);
    window.removeEventListener("mouseup", onWindowMouseUp, true);
    window.removeEventListener("blur", stopHandleDrag);
  }

  function startHandleDrag(handle: "p1" | "p2", e: MouseEvent) {
    if (busy || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    draggingHandle = handle;
    window.addEventListener("mousemove", onWindowMouseMove, true);
    window.addEventListener("mouseup", onWindowMouseUp, true);
    window.addEventListener("blur", stopHandleDrag);
  }

  async function handleScanClips() {
    scanning = true;
    try {
      const res = await onScanKeyframes();
      scanResult = res;
      if (res && res.clips) {
        const nextMap: Record<string, boolean> = {};
        for (const c of res.clips) {
          for (const p of c.params) {
            nextMap[`${p.componentMatchName}::${p.paramName}`] = true;
          }
        }
        selectedParamKeys = nextMap;
      }
    } finally {
      scanning = false;
    }
  }

  async function handleApplyClick() {
    if (scannedParams.length > 0 && checkedParamFilters && checkedParamFilters.length === 0) return;
    await onApplyEase({
      curve: activeCurve,
      scope,
      paramFilters: checkedParamFilters,
    });
  }
</script>

<div class="divide-y divide-[#2a2a2e] text-[11px]">
  <!-- Bezier Graph Canvas -->
  <section class="space-y-2 px-3 py-2.5">
    <div class="flex items-center justify-between gap-2">
      <span class="font-mono text-[10px] text-zinc-400">
        {#if activeCurve.kind === "bezier"}
          {activeCurve.x1.toFixed(2)}, {activeCurve.y1.toFixed(2)}, {activeCurve.x2.toFixed(2)}, {activeCurve.y2.toFixed(2)}
        {:else}
          {activeCurve.label}
        {/if}
      </span>

      <div class="grid grid-cols-3 rounded bg-[#141416] p-0.5">
        {#each [
          { id: "in", label: "In" },
          { id: "out", label: "Out" },
          { id: "inout", label: "In & Out" },
        ] as d (d.id)}
          <button
            type="button"
            disabled={busy || (!isCustomCurve && !activePresetDef.directional)}
            onclick={() => selectDirection(d.id as EaseDirection)}
            class={`rounded-[3px] px-1.5 py-0.5 text-[10px] font-medium transition disabled:opacity-30 ${
              direction === d.id ? "bg-[#2c2c32] text-zinc-100" : "text-zinc-500 hover:text-zinc-300"
            }`}
          >
            {d.label}
          </button>
        {/each}
      </div>
    </div>

    <div class="overflow-hidden rounded border border-[#2c2c32] bg-[#121214]">
      <svg
        bind:this={svgEl}
        role="application"
        aria-label="Cubic-bezier easing curve editor"
        viewBox={`0 0 ${SVG_W} ${SVG_H}`}
        class={`h-[144px] w-full select-none ${draggingHandle ? "cursor-grabbing" : ""}`}
      >
        <rect
          x={PAD_X}
          y={PAD_Y}
          width={INNER_W}
          height={INNER_H}
          fill="#121214"
          stroke="#26262b"
          stroke-width="1"
        />

        {#each [0.25, 0.5, 0.75] as g (g)}
          <line x1={mapX(g)} y1={PAD_Y} x2={mapX(g)} y2={PAD_Y + INNER_H} stroke="#1c1c20" stroke-width="1" />
          <line x1={PAD_X} y1={mapY(g)} x2={PAD_X + INNER_W} y2={mapY(g)} stroke="#1c1c20" stroke-width="1" />
        {/each}

        <line
          x1={mapX(0)}
          y1={mapY(0)}
          x2={mapX(1)}
          y2={mapY(1)}
          stroke="#27272d"
          stroke-width="1"
          stroke-dasharray="3 3"
        />

        {#if activeCurve.kind === "bezier"}
          <line
            x1={mapX(0)}
            y1={mapY(0)}
            x2={mapX(activeCurve.x1)}
            y2={mapY(activeCurve.y1)}
            stroke="#a1a1aa"
            stroke-opacity="0.55"
            stroke-width="1.2"
          />
          <line
            x1={mapX(1)}
            y1={mapY(1)}
            x2={mapX(activeCurve.x2)}
            y2={mapY(activeCurve.y2)}
            stroke="#f59e0b"
            stroke-opacity="0.65"
            stroke-width="1.2"
          />
        {/if}

        <path
          d={curvePathD}
          fill="none"
          stroke="#f59e0b"
          stroke-width="2.2"
          stroke-linecap="round"
          stroke-linejoin="round"
        />

        <circle cx={mapX(0)} cy={mapY(0)} r="3" fill="#52525b" />
        <circle cx={mapX(1)} cy={mapY(1)} r="3" fill="#52525b" />

        {#if activeCurve.kind === "bezier"}
          <circle
            cx={mapX(activeCurve.x1)}
            cy={mapY(activeCurve.y1)}
            r={draggingHandle === "p1" ? "7" : "6"}
            fill="#e4e4e7"
            stroke="#121214"
            stroke-width="1.8"
            role="slider"
            tabindex="0"
            aria-label="Handle P1"
            aria-valuenow={Math.round(activeCurve.x1 * 100)}
            class="cursor-grab active:cursor-grabbing"
            onmousedown={(e) => startHandleDrag("p1", e)}
          />
          <circle
            cx={mapX(activeCurve.x2)}
            cy={mapY(activeCurve.y2)}
            r={draggingHandle === "p2" ? "7" : "6"}
            fill="#f59e0b"
            stroke="#121214"
            stroke-width="1.8"
            role="slider"
            tabindex="0"
            aria-label="Handle P2"
            aria-valuenow={Math.round(activeCurve.x2 * 100)}
            class="cursor-grab active:cursor-grabbing"
            onmousedown={(e) => startHandleDrag("p2", e)}
          />
        {/if}
      </svg>

      <!-- Minimal Motion Preview Strip -->
      <div class="flex items-center gap-2 border-t border-[#222226] bg-[#161619] px-2 py-1">
        <button
          type="button"
          onclick={triggerPreviewOnce}
          title="Play speed preview"
          class="flex h-5 w-5 shrink-0 items-center justify-center rounded text-zinc-400 hover:bg-[#27272c] hover:text-amber-400"
        >
          <Play class={`h-3 w-3 ${previewPlaying ? "text-amber-400" : ""}`} />
        </button>

        <div class="relative h-3.5 flex-1">
          <div class="absolute inset-x-2 top-1/2 h-px bg-[#2d2d34]" style="transform: translateY(-50%);"></div>
          <div
            style={`left: calc(8% + ${(previewEasedX * 84).toFixed(2)}%); transform: translate(-50%, -50%);`}
            class="absolute top-1/2 h-2.5 w-2.5 rounded-full bg-amber-400"
          ></div>
        </div>
      </div>
    </div>
  </section>

  <!-- Preset Grid -->
  <section class="px-3 py-2.5">
    <div class="grid grid-cols-3 gap-1">
      {#each FLOW_PRESETS as preset (preset.id)}
        {@const thumbCurve = resolveFlowPresetCurve(preset.id, direction)}
        {@const isActive = !isCustomCurve && selectedPresetId === preset.id}
        <button
          type="button"
          disabled={busy}
          onclick={() => selectPreset(preset.id)}
          class={`flex flex-col items-center gap-0.5 rounded border px-1 py-1.5 transition ${
            isActive
              ? "border-amber-500/70 bg-[#27241e] text-zinc-100"
              : "border-[#2a2a30] bg-[#151518] text-zinc-400 hover:border-[#3a3a42] hover:text-zinc-200"
          }`}
        >
          <svg viewBox="0 0 42 26" class="h-4 w-7">
            <path
              d={buildFlowCurveSvgPath(thumbCurve, 42, 26, 4, 5, 16)}
              fill="none"
              stroke={isActive ? "#f59e0b" : "#71717a"}
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
          <span class="truncate text-[9px] font-medium leading-tight">{preset.name}</span>
        </button>
      {/each}
    </div>
  </section>

  <!-- Scope & Apply -->
  <section class="space-y-2 px-3 py-2.5">
    <div class="flex items-center gap-1.5">
      <div class="grid flex-1 grid-cols-3 rounded bg-[#141416] p-0.5">
        {#each [
          { id: "all", label: "All Keys" },
          { id: "io", label: "In / Out" },
          { id: "playhead", label: "Playhead" },
        ] as sc (sc.id)}
          <button
            type="button"
            disabled={busy}
            onclick={() => (scope = sc.id as FlowEaseScope)}
            class={`rounded-[3px] py-1 text-[10px] font-medium transition ${
              scope === sc.id ? "bg-[#2c2c32] text-zinc-100" : "text-zinc-500 hover:text-zinc-300"
            }`}
          >
            {sc.label}
          </button>
        {/each}
      </div>

      <button
        type="button"
        disabled={busy || scanning}
        onclick={handleScanClips}
        title="Filter specific keyframed properties on selected clip"
        class="flex h-6 shrink-0 items-center gap-1 rounded border border-[#303036] bg-[#242428] px-2 text-[10px] text-zinc-300 hover:bg-[#2f2f36] disabled:opacity-40"
      >
        <SlidersHorizontal class="h-3 w-3" />
        <span>{scanning ? "..." : "Props"}</span>
      </button>
    </div>

    {#if scanResult && scannedParams.length > 0}
      <div class="flex flex-wrap gap-1">
        {#each scannedParams as p (p.key)}
          {@const checked = selectedParamKeys[p.key] !== false}
          <button
            type="button"
            onclick={() => (selectedParamKeys = { ...selectedParamKeys, [p.key]: !checked })}
            class={`rounded border px-1.5 py-0.5 text-[10px] transition ${
              checked
                ? "border-amber-500/60 bg-[#27241e] text-zinc-100"
                : "border-[#2a2a30] bg-[#141416] text-zinc-600"
            }`}
          >
            {p.paramName} <span class="font-mono opacity-65">({p.totalKfs})</span>
          </button>
        {/each}
      </div>
    {:else if scanResult}
      <div class="text-[10px] text-zinc-500">No animated properties with 2+ keyframes found.</div>
    {/if}

    <button
      type="button"
      disabled={
        busy ||
        !ctx ||
        (scope === "io" && !hasValidIo) ||
        (scannedParams.length > 0 && checkedParamFilters !== undefined && checkedParamFilters.length === 0)
      }
      onclick={handleApplyClick}
      class="w-full rounded bg-amber-500 py-2 text-[11px] font-semibold text-zinc-950 transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-35"
    >
      {busy ? "Applying..." : `Apply ${activeCurve.label}`}
    </button>
  </section>
</div>
