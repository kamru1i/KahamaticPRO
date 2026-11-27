<script lang="ts">
  import { AlertTriangle, ChevronDown, ChevronRight, X } from "@lucide/svelte";
  import type {
    FontOption,
    GridPosition,
    KineticStyle,
    ProjectContext,
    TextChunkMode,
    TextPresetConfig,
  } from "../lib/types";
  import { detectBanglaMnTofu, sanitizeBanglaMnTofu, splitPhraseTokens } from "../lib/workflows";

  interface Props {
    ctx: ProjectContext | null;
    textConfig: TextPresetConfig;
    fonts: FontOption[];
    loadingFonts: boolean;
    busy: boolean;
    onChangeConfig: (next: TextPresetConfig) => void;
    onLoadFonts: () => Promise<void>;
    onInsertText: (phrase: string) => Promise<void>;
  }

  let {
    ctx,
    textConfig,
    fonts,
    loadingFonts,
    busy,
    onChangeConfig,
    onLoadFonts,
    onInsertText,
  }: Props = $props();

  let phraseText = $state("");
  let showPlacement = $state(false);

  const DEFAULT_FONTS: FontOption[] = [
    { postScript: "BanglaMN-Bold", displayName: "Bangla MN Bold", isBangla: true },
    { postScript: "BanglaSangamMN-Bold", displayName: "Bangla Sangam MN", isBangla: true },
    { postScript: "KohinoorBangla-Bold", displayName: "Kohinoor Bangla", isBangla: true },
    { postScript: "Helvetica-Bold", displayName: "Helvetica Bold", isBangla: false },
    { postScript: "HelveticaNeue-Bold", displayName: "Helvetica Neue", isBangla: false },
    { postScript: "Arial-BoldMT", displayName: "Arial Bold", isBangla: false },
  ];

  const STYLES: Array<{ id: KineticStyle; title: string; badge?: string }> = [
    { id: "static", title: "Static", badge: "No FX" },
    { id: "soft-fade", title: "Soft Fade" },
    { id: "smooth-scale", title: "Smooth Scale" },
    { id: "mask-wipe", title: "Mask Wipe" },
    { id: "word-punch", title: "Word Punch" },
    { id: "clean-rise", title: "Clean Rise" },
    { id: "pop-bounce", title: "Pop Bounce" },
    { id: "slide-whip", title: "Slide Whip" },
    { id: "kinetic-stack", title: "Kinetic Stack" },
  ];

  const CHUNK_MODES: Array<{ id: TextChunkMode; label: string }> = [
    { id: "word", label: "Word" },
    { id: "chunk", label: "Chunk" },
    { id: "card", label: "Card" },
  ];

  const GRID_CELLS: Exclude<GridPosition, "auto">[] = ["TL", "TC", "TR", "ML", "MC", "MR", "BL", "BC", "BR"];

  let mergedFonts = $derived.by(() => {
    const map = new Map<string, FontOption>();
    for (const f of DEFAULT_FONTS) map.set(f.postScript, f);
    for (const f of fonts) {
      if (!map.has(f.postScript)) map.set(f.postScript, f);
    }
    if (textConfig.fontPostScript && !map.has(textConfig.fontPostScript)) {
      map.set(textConfig.fontPostScript, {
        postScript: textConfig.fontPostScript,
        displayName: textConfig.fontPostScript,
      });
    }
    return Array.from(map.values());
  });

  let activeChunkMode = $derived<TextChunkMode>(textConfig.chunkMode ?? "word");
  let defaultDurationSec = $derived(textConfig.defaultDurationSec ?? 4);
  let defaultDurLabel = $derived(
    Number.isInteger(defaultDurationSec) ? `${defaultDurationSec}s` : `${defaultDurationSec.toFixed(1)}s`
  );
  let tokenCount = $derived(splitPhraseTokens(phraseText, activeChunkMode).length);
  let tofuIssues = $derived(
    textConfig.fontPostScript === "BanglaMN-Bold" ? detectBanglaMnTofu(phraseText) : []
  );
  let hasValidIo = $derived(
    Boolean(ctx && ctx.inSec !== null && ctx.outSec !== null && ctx.outSec > ctx.inSec)
  );

  function update(patch: Partial<TextPresetConfig>) {
    onChangeConfig({ ...textConfig, ...patch });
  }

  function handlePhraseKeydown(e: KeyboardEvent) {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !busy && ctx && phraseText.trim()) {
      e.preventDefault();
      onInsertText(phraseText);
    }
  }
</script>

<div class="divide-y divide-[#2a2a2e] text-[11px]">
  <!-- Text Input & Action -->
  <section class="space-y-2.5 px-3 py-3">
    <div>
      <div class="mb-1 flex items-center justify-between gap-2">
        <label class="text-[10px] text-zinc-500" for="kinetic-phrase-box">
          Text {#if tokenCount > 0}<span class="font-mono text-zinc-400">· {tokenCount}</span>{/if}
        </label>
        <div class="flex items-center gap-1">
          <div class="flex rounded bg-[#141416] p-0.5">
            {#each CHUNK_MODES as cm (cm.id)}
              <button
                type="button"
                disabled={busy}
                onclick={() => update({ chunkMode: cm.id })}
                class={`rounded-[3px] px-1.5 py-0.5 text-[10px] font-medium transition ${
                  activeChunkMode === cm.id
                    ? "bg-[#2c2c32] text-zinc-100"
                    : "text-zinc-500 hover:text-zinc-300"
                }`}
              >
                {cm.label}
              </button>
            {/each}
          </div>
          {#if phraseText.trim()}
            <button
              type="button"
              disabled={busy}
              onclick={() => (phraseText = "")}
              title="Clear"
              class="rounded p-0.5 text-zinc-500 hover:text-zinc-200"
            >
              <X class="h-3 w-3" />
            </button>
          {/if}
        </div>
      </div>

      <textarea
        id="kinetic-phrase-box"
        rows="3"
        disabled={busy}
        bind:value={phraseText}
        onkeydown={handlePhraseKeydown}
        placeholder="Type phrase (| for split, Cmd+Enter to insert)"
        class="w-full resize-y rounded border border-[#303036] bg-[#141416] p-2 text-[13px] text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-zinc-500"
      ></textarea>

      {#if tofuIssues.length > 0}
        <div class="mt-1.5 flex items-center justify-between gap-2 rounded bg-[#25221a] px-2 py-1 text-[10px] text-amber-200">
          <span class="flex items-center gap-1 truncate">
            <AlertTriangle class="h-3 w-3 shrink-0 text-amber-400" />
            <span>BanglaMN glyph "{tofuIssues[0]}"</span>
          </span>
          <button
            type="button"
            onclick={() => (phraseText = sanitizeBanglaMnTofu(phraseText).text)}
            class="shrink-0 rounded bg-amber-500 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-950 hover:bg-amber-400"
          >
            Fix এ
          </button>
        </div>
      {/if}
    </div>

    <!-- Styles (Static + 4 Kinetic Animations) -->
    <div class="grid grid-cols-2 gap-1">
      {#each STYLES as st (st.id)}
        <button
          type="button"
          disabled={busy}
          onclick={() => update({ style: st.id })}
          class={`flex items-center justify-between rounded border px-2 py-1.5 text-left text-[10px] font-medium transition ${
            st.id === "static" ? "col-span-2" : ""
          } ${
            textConfig.style === st.id
              ? "border-amber-500/70 bg-[#27241e] text-zinc-100"
              : "border-[#2c2c32] bg-[#161619] text-zinc-400 hover:border-[#3b3b43] hover:text-zinc-200"
          }`}
        >
          <span>{st.title}</span>
          {#if st.badge}
            <span class="font-mono text-[9px] text-zinc-500">{st.badge}</span>
          {/if}
        </button>
      {/each}
    </div>

    <!-- Font / Size / Color -->
    <div class="grid grid-cols-12 gap-1.5">
      <div class="col-span-6">
        <div class="mb-1 flex items-center justify-between">
          <span class="text-[10px] text-zinc-500">Font</span>
          <button
            type="button"
            disabled={loadingFonts || busy}
            onclick={onLoadFonts}
            class="text-[9px] text-zinc-400 hover:text-zinc-200 disabled:opacity-45"
          >
            {loadingFonts ? "..." : "Scan"}
          </button>
        </div>
        <select
          value={textConfig.fontPostScript}
          disabled={busy}
          onchange={(e) => update({ fontPostScript: (e.currentTarget as HTMLSelectElement).value })}
          class="h-6 w-full rounded border border-[#303036] bg-[#141416] px-1.5 text-[10px] text-zinc-100 outline-none focus:border-zinc-500"
        >
          {#each mergedFonts as f (f.postScript)}
            <option value={f.postScript}>{f.displayName}</option>
          {/each}
        </select>
      </div>

      <div class="col-span-3">
        <label class="mb-1 block text-[10px] text-zinc-500" for="text-font-size">Size</label>
        <input
          id="text-font-size"
          type="number"
          min="20"
          max="240"
          disabled={busy}
          value={textConfig.fontSize}
          oninput={(e) => {
            const v = Number((e.currentTarget as HTMLInputElement).value);
            if (Number.isFinite(v) && v >= 20 && v <= 240) update({ fontSize: v });
          }}
          onchange={(e) => {
            const el = e.currentTarget as HTMLInputElement;
            const v = Math.max(20, Math.min(240, Number(el.value) || 80));
            el.value = String(v);
            update({ fontSize: v });
          }}
          class="h-6 w-full rounded border border-[#303036] bg-[#141416] px-1 text-center font-mono text-[10px] text-zinc-100 outline-none focus:border-zinc-500"
        />
      </div>

      <div class="col-span-3">
        <label class="mb-1 block text-[10px] text-zinc-500" for="text-color-input">Color</label>
        <div class="flex h-6 items-center gap-1 rounded border border-[#303036] bg-[#141416] px-1">
          <input
            id="text-color-input"
            type="color"
            disabled={busy}
            value={textConfig.colorHex}
            oninput={(e) => update({ colorHex: (e.currentTarget as HTMLInputElement).value.toUpperCase() })}
            class="h-4 w-4 shrink-0 cursor-pointer border-0 bg-transparent p-0"
          />
          <span class="truncate font-mono text-[9px] text-zinc-400">{textConfig.colorHex.slice(1)}</span>
        </div>
      </div>
    </div>

    <button
      type="button"
      disabled={busy || !ctx || !phraseText.trim()}
      title={
        hasValidIo
          ? "Insert text across marked In/Out (Cmd+Enter)"
          : `No I/O marked — inserts ${defaultDurLabel} starting at current Playhead (Cmd+Enter)`
      }
      onclick={() => onInsertText(phraseText)}
      class="w-full rounded bg-amber-500 py-2 text-[11px] font-semibold text-zinc-950 transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-35"
    >
      {busy
        ? "Inserting..."
        : hasValidIo
          ? "Insert Text (I/O)"
          : `Insert at Playhead (${defaultDurLabel})`}
    </button>
  </section>

  <!-- Collapsible: Placement & Spacing -->
  <section class="px-3 py-2">
    <button
      type="button"
      onclick={() => (showPlacement = !showPlacement)}
      class="flex w-full items-center justify-between gap-2 py-0.5 text-left"
    >
      <span class="flex items-center gap-1 text-[11px] font-medium text-zinc-300">
        {#if showPlacement}
          <ChevronDown class="h-3.5 w-3.5 text-zinc-500" />
        {:else}
          <ChevronRight class="h-3.5 w-3.5 text-zinc-500" />
        {/if}
        <span>Placement &amp; Spacing</span>
      </span>
      <span class="font-mono text-[10px] text-zinc-500">
        {textConfig.positionMode.toUpperCase()} · {defaultDurLabel}
      </span>
    </button>

    {#if showPlacement}
      <div class="mt-2.5 flex items-center gap-3">
        <div class="grid grid-cols-3 gap-1">
          {#each GRID_CELLS as cell (cell)}
            <button
              type="button"
              disabled={busy}
              onclick={() => update({ positionMode: cell })}
              class={`h-5 w-8 rounded font-mono text-[9px] transition ${
                textConfig.positionMode === cell
                  ? "bg-amber-500 font-semibold text-zinc-950"
                  : "bg-[#141416] text-zinc-500 hover:bg-[#27272c] hover:text-zinc-200"
              }`}
            >
              {cell}
            </button>
          {/each}
        </div>

        <div class="flex flex-1 flex-col gap-1.5 text-[10px]">
          <button
            type="button"
            disabled={busy}
            onclick={() => update({ positionMode: textConfig.positionMode === "auto" ? "BC" : "auto" })}
            class={`rounded border py-1 text-[10px] font-medium transition ${
              textConfig.positionMode === "auto"
                ? "border-amber-500/70 bg-[#27241e] text-zinc-100"
                : "border-[#2f2f35] bg-[#161619] text-zinc-400 hover:text-zinc-200"
            }`}
          >
            {textConfig.positionMode === "auto" ? "Auto Empty-Space: On" : "Auto Empty-Space"}
          </button>

          <div class="flex items-center justify-between gap-1">
            <span class="text-zinc-500">Playhead Dur</span>
            <div class="flex items-center gap-0.5">
              <input
                type="number"
                min="0.5"
                max="30"
                step="0.5"
                disabled={busy}
                value={defaultDurationSec}
                oninput={(e) => {
                  const v = Number((e.currentTarget as HTMLInputElement).value);
                  if (Number.isFinite(v) && v >= 0.5 && v <= 30) update({ defaultDurationSec: v });
                }}
                onchange={(e) => {
                  const el = e.currentTarget as HTMLInputElement;
                  const v = Math.max(0.5, Math.min(30, Number(el.value) || 4));
                  el.value = String(v);
                  update({ defaultDurationSec: v });
                }}
                class="h-5 w-12 rounded border border-[#303036] bg-[#141416] px-1 text-right font-mono text-zinc-200"
              />
              <span class="font-mono text-[9px] text-zinc-500">s</span>
            </div>
          </div>

          <div class="flex items-center justify-between gap-1">
            <span class="text-zinc-500">Line Gap</span>
            <input
              type="number"
              min="0.9"
              max="2.0"
              step="0.05"
              disabled={busy}
              value={textConfig.lineGap}
              oninput={(e) => {
                const v = Number((e.currentTarget as HTMLInputElement).value);
                if (Number.isFinite(v) && v >= 0.9 && v <= 2.5) update({ lineGap: v });
              }}
              onchange={(e) => {
                const el = e.currentTarget as HTMLInputElement;
                const v = Math.max(0.9, Math.min(2.5, Number(el.value) || 1.25));
                el.value = String(v);
                update({ lineGap: v });
              }}
              class="h-5 w-14 rounded border border-[#303036] bg-[#141416] px-1 text-right font-mono text-zinc-200"
            />
          </div>

          <div class="flex items-center justify-between gap-1">
            <span class="text-zinc-500">Word Space</span>
            <input
              type="number"
              min="4"
              max="80"
              step="2"
              disabled={busy}
              value={textConfig.wordSpacingPx}
              oninput={(e) => {
                const v = Number((e.currentTarget as HTMLInputElement).value);
                if (Number.isFinite(v) && v >= 4 && v <= 120) update({ wordSpacingPx: v });
              }}
              onchange={(e) => {
                const el = e.currentTarget as HTMLInputElement;
                const v = Math.max(4, Math.min(120, Number(el.value) || 20));
                el.value = String(v);
                update({ wordSpacingPx: v });
              }}
              class="h-5 w-14 rounded border border-[#303036] bg-[#141416] px-1 text-right font-mono text-zinc-200"
            />
          </div>
        </div>
      </div>
    {/if}
  </section>
</div>
