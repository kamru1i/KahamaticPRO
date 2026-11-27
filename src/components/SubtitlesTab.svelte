<script lang="ts">
  import {
    AlertTriangle,
    ChevronDown,
    ChevronRight,
    Copy,
    Download,
    KeyRound,
    Plus,
    RefreshCw,
    Trash2,
    X,
  } from "@lucide/svelte";
  import type {
    FontOption,
    GridPosition,
    KahamaticSettings,
    KineticStyle,
    ProjectContext,
    SubtitleCue,
    SubtitleDisplayMode,
    SubtitleLanguage,
    SubtitlePresetConfig,
    SubtitleScope,
  } from "../lib/types";
  import {
    detectBanglaMnTofu,
    rechunkSubtitleCues,
    sanitizeBanglaMnTofu,
  } from "../lib/workflows";

  interface Props {
    ctx: ProjectContext | null;
    subtitleConfig: SubtitlePresetConfig;
    settings: KahamaticSettings;
    cues: SubtitleCue[];
    fonts: FontOption[];
    loadingFonts: boolean;
    busy: boolean;
    transcribing: boolean;
    onChangeConfig: (next: SubtitlePresetConfig) => void;
    onChangeCues: (next: SubtitleCue[]) => void;
    onLoadFonts: () => Promise<void>;
    onOpenSettings: () => void;
    onGenerateSubtitles: () => Promise<void>;
    onCancelTranscribe: () => void;
    onInjectSubtitles: () => Promise<void>;
    onRestyleTimelineText: (opts: {
      scope: "all" | "selected";
      applyFont: boolean;
      applySize: boolean;
      applyColor: boolean;
    }) => Promise<void>;
    onClearTimelineText: (scope: "all" | "selected") => Promise<void>;
    onSeekToSec: (sec: number) => Promise<void>;
    onExportSubtitles: (format: "srt" | "txt") => void;
    onCopyTranscript: () => void;
  }

  let {
    ctx,
    subtitleConfig,
    settings,
    cues,
    fonts,
    loadingFonts,
    busy,
    transcribing,
    onChangeConfig,
    onChangeCues,
    onLoadFonts,
    onOpenSettings,
    onGenerateSubtitles,
    onCancelTranscribe,
    onInjectSubtitles,
    onRestyleTimelineText,
    onClearTimelineText,
    onSeekToSec,
    onExportSubtitles,
    onCopyTranscript,
  }: Props = $props();

  let showStyle = $state(false);
  let showAppliedTools = $state(false);
  let restyleFont = $state(true);
  let restyleSize = $state(true);
  let restyleColor = $state(true);
  let confirmClearAll = $state(false);

  const DEFAULT_FONTS: FontOption[] = [
    { postScript: "BanglaMN-Bold", displayName: "Bangla MN Bold", isBangla: true },
    { postScript: "BanglaSangamMN-Bold", displayName: "Bangla Sangam MN", isBangla: true },
    { postScript: "KohinoorBangla-Bold", displayName: "Kohinoor Bangla", isBangla: true },
    { postScript: "Helvetica-Bold", displayName: "Helvetica Bold", isBangla: false },
    { postScript: "HelveticaNeue-Bold", displayName: "Helvetica Neue", isBangla: false },
    { postScript: "Arial-BoldMT", displayName: "Arial Bold", isBangla: false },
  ];

  const LANGUAGES: Array<{ id: SubtitleLanguage; label: string }> = [
    { id: "bn", label: "বাংলা" },
    { id: "en", label: "EN" },
    { id: "auto", label: "Auto" },
  ];

  const WORD_CAPS = [2, 3, 4, 6] as const;

  const STYLES: Array<{ id: KineticStyle; title: string }> = [
    { id: "clean-rise", title: "Clean Rise" },
    { id: "pop-bounce", title: "Pop Bounce" },
    { id: "kinetic-stack", title: "Kinetic Stack" },
    { id: "slide-whip", title: "Slide Whip" },
  ];

  const GRID_CELLS: Exclude<GridPosition, "auto">[] = ["TL", "TC", "TR", "ML", "MC", "MR", "BL", "BC", "BR"];

  let mergedFonts = $derived.by(() => {
    const map = new Map<string, FontOption>();
    for (const f of DEFAULT_FONTS) map.set(f.postScript, f);
    for (const f of fonts) {
      if (!map.has(f.postScript)) map.set(f.postScript, f);
    }
    if (subtitleConfig.fontPostScript && !map.has(subtitleConfig.fontPostScript)) {
      map.set(subtitleConfig.fontPostScript, {
        postScript: subtitleConfig.fontPostScript,
        displayName: subtitleConfig.fontPostScript,
      });
    }
    return Array.from(map.values());
  });

  let needsApiKey = $derived(!settings.geminiApiKey.trim());
  let tofuCount = $derived.by(() => {
    if (subtitleConfig.fontPostScript !== "BanglaMN-Bold") return 0;
    let total = 0;
    for (const c of cues) total += detectBanglaMnTofu(c.text).length;
    return total;
  });

  let activeStyleTitle = $derived(
    STYLES.find((s) => s.id === subtitleConfig.style)?.title ?? "Clean Rise"
  );
  let styleSummary = $derived(
    `${subtitleConfig.displayMode === "word" ? "Word" : "Cue"} · ${activeStyleTitle} · ${subtitleConfig.fontSize}px · ${subtitleConfig.positionMode.toUpperCase()}`
  );

  function update(patch: Partial<SubtitlePresetConfig>) {
    onChangeConfig({ ...subtitleConfig, ...patch });
  }

  function fmtTc(sec: number): string {
    const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
    const m = Math.floor(safe / 60);
    const s = (safe % 60).toFixed(1).padStart(4, "0");
    return `${String(m).padStart(2, "0")}:${s}`;
  }

  function handleEditCueText(id: string, nextText: string) {
    const nextTokens = nextText.trim().replace(/\s+/g, " ").split(" ").filter(Boolean);
    onChangeCues(
      cues.map((c) => {
        if (c.id !== id) return c;
        const keepWords =
          c.words && c.words.length === nextTokens.length
            ? c.words.map((w, i) => ({ ...w, word: nextTokens[i] }))
            : undefined;
        return { ...c, text: nextText, words: keepWords };
      })
    );
  }

  function handleAddManualCue() {
    const startSec = cues.length > 0 ? cues[cues.length - 1].endSec : ctx?.playheadSec ?? 0;
    onChangeCues([
      ...cues,
      { id: `cue_${Date.now()}`, startSec, endSec: startSec + 2.0, text: "নতুন সাবটাইটেল" },
    ]);
  }

  function handleFixAllTofu() {
    onChangeCues(cues.map((c) => ({ ...c, text: sanitizeBanglaMnTofu(c.text).text })));
  }

  function handleRechunkExisting() {
    if (cues.length === 0) return;
    onChangeCues(rechunkSubtitleCues(cues, subtitleConfig.maxWordsPerCue));
  }
</script>

<div class="divide-y divide-[#2a2a2e] text-[11px]">
  <!-- Primary Workflow: Range, Language & Direct Actions -->
  <section class="space-y-2.5 px-3 py-3">
    <div class="grid grid-cols-12 gap-2">
      <div class="col-span-6">
        <span class="mb-1 block text-[10px] text-zinc-500">Range</span>
        <div class="grid grid-cols-2 rounded bg-[#141416] p-0.5">
          {#each [
            { id: "full", label: "Full" },
            { id: "io", label: "In / Out" },
          ] as opt (opt.id)}
            <button
              type="button"
              disabled={busy}
              onclick={() => update({ scope: opt.id as SubtitleScope })}
              class={`rounded-[3px] py-1 text-[10px] font-medium transition ${
                subtitleConfig.scope === opt.id
                  ? "bg-[#2c2c32] text-zinc-100"
                  : "text-zinc-500 hover:text-zinc-300"
              }`}
            >
              {opt.label}
            </button>
          {/each}
        </div>
      </div>

      <div class="col-span-6">
        <span class="mb-1 block text-[10px] text-zinc-500">Language</span>
        <div class="grid grid-cols-3 rounded bg-[#141416] p-0.5">
          {#each LANGUAGES as lang (lang.id)}
            <button
              type="button"
              disabled={busy}
              onclick={() => update({ language: lang.id })}
              class={`rounded-[3px] py-1 text-[10px] font-medium transition ${
                (subtitleConfig.language === "banglish" ? "auto" : subtitleConfig.language) === lang.id
                  ? "bg-[#2c2c32] text-zinc-100"
                  : "text-zinc-500 hover:text-zinc-300"
              }`}
            >
              {lang.label}
            </button>
          {/each}
        </div>
      </div>
    </div>

    {#if needsApiKey}
      <div class="flex items-center justify-between gap-2 rounded bg-[#25221a] px-2.5 py-1.5 text-[10px] text-amber-200">
        <span>API key not set</span>
        <button
          type="button"
          onclick={onOpenSettings}
          class="flex items-center gap-1 rounded bg-amber-500 px-2 py-0.5 font-semibold text-zinc-950 hover:bg-amber-400"
        >
          <KeyRound class="h-3 w-3" />
          <span>Settings</span>
        </button>
      </div>
    {/if}

    <!-- Clean 2-Button Action Bar (morphs Transcribe -> Cancel in-place while running) -->
    <div class="flex gap-1.5">
      {#if transcribing}
        <button
          type="button"
          onclick={onCancelTranscribe}
          title="Stop audio transcription immediately"
          class="flex flex-1 items-center justify-center gap-1.5 rounded border border-[#4a2629] bg-[#2a191b] px-3 py-2 text-[11px] font-semibold text-red-200 transition hover:bg-[#382023]"
        >
          <X class="h-3.5 w-3.5" />
          <span>Cancel Transcribe</span>
        </button>
      {:else}
        <button
          type="button"
          disabled={busy}
          onclick={onGenerateSubtitles}
          class={`flex items-center justify-center gap-1.5 rounded px-3 py-2 text-[11px] font-semibold transition disabled:cursor-not-allowed disabled:opacity-40 ${
            cues.length === 0
              ? "flex-1 bg-amber-500 text-zinc-950 hover:bg-amber-400"
              : "border border-[#34343b] bg-[#252529] text-zinc-200 hover:bg-[#2f2f36]"
          }`}
          title="Transcribe audio with Gemini 3.5 Transcribe"
        >
          {#if cues.length > 0}
            <RefreshCw class="h-3 w-3" />
            <span>Re-transcribe</span>
          {:else}
            <span>Transcribe</span>
          {/if}
        </button>
      {/if}

      <button
        type="button"
        disabled={busy || cues.length === 0}
        onclick={onInjectSubtitles}
        class={`flex items-center justify-center rounded px-3 py-2 text-[11px] font-semibold transition disabled:cursor-not-allowed disabled:opacity-35 ${
          cues.length > 0 && !transcribing
            ? "flex-1 bg-amber-500 text-zinc-950 hover:bg-amber-400"
            : "flex-1 border border-[#2f2f35] bg-[#222226] text-zinc-400"
        }`}
      >
        {busy && !transcribing && cues.length > 0
          ? "Applying..."
          : cues.length > 0
            ? `Apply Subtitle (${cues.length})`
            : "Apply Subtitle"}
      </button>
    </div>
  </section>

  <!-- Transcript Editor (appears cleanly once cues exist or user clicks +) -->
  {#if cues.length > 0}
    <section class="space-y-1.5 px-3 py-2.5">
      <div class="flex items-center justify-between gap-1">
        <span class="text-[10px] font-medium text-zinc-400">
          Cues <span class="font-mono text-zinc-500">({cues.length})</span>
        </span>
        <div class="flex items-center gap-1">
          <button
            type="button"
            disabled={busy}
            onclick={handleAddManualCue}
            title="Add cue"
            class="rounded p-1 text-zinc-400 hover:bg-[#2a2a2f] hover:text-zinc-100"
          >
            <Plus class="h-3 w-3" />
          </button>
          <button
            type="button"
            disabled={busy || !ctx}
            onclick={() => onExportSubtitles("srt")}
            title="Export .SRT"
            class="flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-zinc-400 hover:bg-[#2a2a2f] hover:text-zinc-100 disabled:opacity-35"
          >
            <Download class="h-2.5 w-2.5" />
            <span>SRT</span>
          </button>
          <button
            type="button"
            disabled={busy || !ctx}
            onclick={() => onExportSubtitles("txt")}
            title="Export .TXT"
            class="rounded px-1.5 py-0.5 text-[10px] text-zinc-400 hover:bg-[#2a2a2f] hover:text-zinc-100 disabled:opacity-35"
          >
            TXT
          </button>
          <button
            type="button"
            disabled={busy}
            onclick={onCopyTranscript}
            title="Copy transcript"
            class="rounded p-1 text-zinc-400 hover:bg-[#2a2a2f] hover:text-zinc-100"
          >
            <Copy class="h-3 w-3" />
          </button>
          <button
            type="button"
            disabled={busy}
            onclick={() => onChangeCues([])}
            title="Clear list"
            class="rounded p-1 text-zinc-500 hover:bg-[#2a2a2f] hover:text-red-400"
          >
            <Trash2 class="h-3 w-3" />
          </button>
        </div>
      </div>

      {#if tofuCount > 0}
        <div class="flex items-center justify-between gap-2 rounded bg-[#25221a] px-2 py-1 text-[10px] text-amber-200">
          <span class="flex items-center gap-1 truncate">
            <AlertTriangle class="h-3 w-3 shrink-0 text-amber-400" />
            <span>BanglaMN box glyph found</span>
          </span>
          <button
            type="button"
            onclick={handleFixAllTofu}
            class="shrink-0 rounded bg-amber-500 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-950 hover:bg-amber-400"
          >
            Fix এ
          </button>
        </div>
      {/if}

      <div class="max-h-52 space-y-1 overflow-y-auto pr-0.5">
        {#each cues as cue, idx (cue.id)}
          <div class="group flex items-center gap-1.5 rounded bg-[#141416] px-1.5 py-1">
            <button
              type="button"
              disabled={busy || !ctx}
              onclick={() => onSeekToSec(cue.startSec)}
              title={`Seek to ${fmtTc(cue.startSec)} (#${idx + 1})`}
              class="shrink-0 font-mono text-[9px] text-zinc-500 hover:text-amber-400"
            >
              {fmtTc(cue.startSec)}
            </button>
            <input
              type="text"
              disabled={busy}
              value={cue.text}
              oninput={(e) => handleEditCueText(cue.id, (e.currentTarget as HTMLInputElement).value)}
              class="min-w-0 flex-1 bg-transparent text-[11px] text-zinc-100 outline-none focus:text-amber-200"
            />
            <button
              type="button"
              disabled={busy}
              onclick={() => onChangeCues(cues.filter((c) => c.id !== cue.id))}
              title="Remove cue"
              class="shrink-0 rounded p-0.5 text-zinc-600 opacity-0 transition hover:text-red-400 group-hover:opacity-100"
            >
              <Trash2 class="h-2.5 w-2.5" />
            </button>
          </div>
        {/each}
      </div>
    </section>
  {/if}

  <!-- Collapsible: Style & Layout -->
  <section class="px-3 py-2">
    <button
      type="button"
      onclick={() => (showStyle = !showStyle)}
      class="flex w-full items-center justify-between gap-2 py-0.5 text-left"
    >
      <span class="flex items-center gap-1 text-[11px] font-medium text-zinc-300">
        {#if showStyle}
          <ChevronDown class="h-3.5 w-3.5 text-zinc-500" />
        {:else}
          <ChevronRight class="h-3.5 w-3.5 text-zinc-500" />
        {/if}
        <span>Style &amp; Layout</span>
      </span>
      <span class="truncate font-mono text-[10px] text-zinc-500">{styleSummary}</span>
    </button>

    {#if showStyle}
      <div class="mt-2.5 space-y-2.5">
        <!-- Mode & Words/Cue -->
        <div class="grid grid-cols-12 gap-2">
          <div class="col-span-6">
            <span class="mb-1 block text-[10px] text-zinc-500">Mode</span>
            <div class="grid grid-cols-2 rounded bg-[#141416] p-0.5">
              {#each [
                { id: "cue", label: "Cue" },
                { id: "word", label: "Word" },
              ] as mode (mode.id)}
                <button
                  type="button"
                  disabled={busy}
                  onclick={() => update({ displayMode: mode.id as SubtitleDisplayMode })}
                  class={`rounded-[3px] py-1 text-[10px] font-medium transition ${
                    subtitleConfig.displayMode === mode.id
                      ? "bg-[#2c2c32] text-zinc-100"
                      : "text-zinc-500 hover:text-zinc-300"
                  }`}
                >
                  {mode.label}
                </button>
              {/each}
            </div>
          </div>

          <div class="col-span-6">
            <div class="mb-1 flex items-center justify-between">
              <span class="text-[10px] text-zinc-500">Words/Cue</span>
              {#if cues.length > 0}
                <button
                  type="button"
                  disabled={busy}
                  onclick={handleRechunkExisting}
                  class="text-[10px] text-amber-400 hover:text-amber-300"
                >
                  Re-split
                </button>
              {/if}
            </div>
            <div class="grid grid-cols-4 rounded bg-[#141416] p-0.5">
              {#each WORD_CAPS as cap (cap)}
                <button
                  type="button"
                  disabled={busy}
                  onclick={() => update({ maxWordsPerCue: cap })}
                  class={`rounded-[3px] py-1 font-mono text-[10px] font-medium transition ${
                    subtitleConfig.maxWordsPerCue === cap
                      ? "bg-[#2c2c32] text-zinc-100"
                      : "text-zinc-500 hover:text-zinc-300"
                  }`}
                >
                  {cap}
                </button>
              {/each}
            </div>
          </div>
        </div>

        <!-- Animation Style -->
        <div>
          <span class="mb-1 block text-[10px] text-zinc-500">Animation</span>
          <div class="grid grid-cols-2 gap-1">
            {#each STYLES as st (st.id)}
              <button
                type="button"
                disabled={busy}
                onclick={() => update({ style: st.id })}
                class={`rounded border px-2 py-1.5 text-left text-[10px] font-medium transition ${
                  subtitleConfig.style === st.id
                    ? "border-amber-500/70 bg-[#27241e] text-zinc-100"
                    : "border-[#2c2c32] bg-[#161619] text-zinc-400 hover:border-[#3b3b43] hover:text-zinc-200"
                }`}
              >
                {st.title}
              </button>
            {/each}
          </div>
        </div>

        <!-- Typography Row -->
        <div class="grid grid-cols-12 gap-1.5">
          <div class="col-span-5">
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
              value={subtitleConfig.fontPostScript}
              disabled={busy}
              onchange={(e) => update({ fontPostScript: (e.currentTarget as HTMLSelectElement).value })}
              class="h-6 w-full rounded border border-[#303036] bg-[#141416] px-1 text-[10px] text-zinc-100 outline-none focus:border-zinc-500"
            >
              {#each mergedFonts as f (f.postScript)}
                <option value={f.postScript}>{f.displayName}</option>
              {/each}
            </select>
          </div>

          <div class="col-span-3">
            <label class="mb-1 block text-[10px] text-zinc-500" for="sub-font-size">Size</label>
            <input
              id="sub-font-size"
              type="number"
              min="20"
              max="200"
              disabled={busy}
              value={subtitleConfig.fontSize}
              oninput={(e) => {
                const v = Number((e.currentTarget as HTMLInputElement).value);
                if (Number.isFinite(v) && v >= 20 && v <= 200) update({ fontSize: v });
              }}
              onchange={(e) => {
                const el = e.currentTarget as HTMLInputElement;
                const v = Math.max(20, Math.min(200, Number(el.value) || 68));
                el.value = String(v);
                update({ fontSize: v });
              }}
              class="h-6 w-full rounded border border-[#303036] bg-[#141416] px-1 text-center font-mono text-[10px] text-zinc-100 outline-none focus:border-zinc-500"
            />
          </div>

          <div class="col-span-2">
            <label class="mb-1 block text-[10px] text-zinc-500" for="sub-color-main">Text</label>
            <div class="flex h-6 items-center justify-center rounded border border-[#303036] bg-[#141416] p-0.5">
              <input
                id="sub-color-main"
                type="color"
                disabled={busy}
                value={subtitleConfig.colorHex}
                oninput={(e) => update({ colorHex: (e.currentTarget as HTMLInputElement).value.toUpperCase() })}
                class="h-4 w-full cursor-pointer border-0 bg-transparent p-0"
              />
            </div>
          </div>

          <div class="col-span-2">
            <label class="mb-1 block text-[10px] text-zinc-500" for="sub-color-accent">Accent</label>
            <div class="flex h-6 items-center justify-center rounded border border-[#303036] bg-[#141416] p-0.5">
              <input
                id="sub-color-accent"
                type="color"
                disabled={busy}
                value={subtitleConfig.accentColorHex}
                oninput={(e) => update({ accentColorHex: (e.currentTarget as HTMLInputElement).value.toUpperCase() })}
                class="h-4 w-full cursor-pointer border-0 bg-transparent p-0"
              />
            </div>
          </div>
        </div>

        <!-- Position Grid -->
        <div class="flex items-center justify-between gap-2">
          <div class="grid grid-cols-3 gap-1">
            {#each GRID_CELLS as cell (cell)}
              <button
                type="button"
                disabled={busy}
                onclick={() => update({ positionMode: cell })}
                class={`h-5 w-8 rounded font-mono text-[9px] transition ${
                  subtitleConfig.positionMode === cell
                    ? "bg-amber-500 font-semibold text-zinc-950"
                    : "bg-[#141416] text-zinc-500 hover:bg-[#27272c] hover:text-zinc-200"
                }`}
              >
                {cell}
              </button>
            {/each}
          </div>

          <button
            type="button"
            disabled={busy}
            onclick={() => update({ positionMode: subtitleConfig.positionMode === "auto" ? "BC" : "auto" })}
            class={`flex-1 rounded border py-1.5 text-[10px] font-medium transition ${
              subtitleConfig.positionMode === "auto"
                ? "border-amber-500/70 bg-[#27241e] text-zinc-100"
                : "border-[#2f2f35] bg-[#161619] text-zinc-400 hover:text-zinc-200"
            }`}
          >
            {subtitleConfig.positionMode === "auto" ? "Auto Empty-Space: On" : "Auto Empty-Space"}
          </button>
        </div>
      </div>
    {/if}
  </section>

  <!-- Collapsible: Edit / Remove Applied Subtitles -->
  <section class="px-3 py-2">
    <button
      type="button"
      onclick={() => (showAppliedTools = !showAppliedTools)}
      class="flex w-full items-center justify-between gap-2 py-0.5 text-left"
    >
      <span class="flex items-center gap-1 text-[11px] font-medium text-zinc-300">
        {#if showAppliedTools}
          <ChevronDown class="h-3.5 w-3.5 text-zinc-500" />
        {:else}
          <ChevronRight class="h-3.5 w-3.5 text-zinc-500" />
        {/if}
        <span>Applied Timeline Text</span>
      </span>
      <span class="text-[10px] text-zinc-500">Restyle · Clear</span>
    </button>

    {#if showAppliedTools}
      <div class="mt-2.5 space-y-2.5">
        <!-- Restyle -->
        <div class="space-y-1.5">
          <div class="flex items-center justify-between">
            <span class="text-[10px] text-zinc-500">Update Properties</span>
            <div class="flex gap-1">
              {#each [
                { key: "font", label: "Font", active: restyleFont, toggle: () => (restyleFont = !restyleFont) },
                { key: "size", label: "Size", active: restyleSize, toggle: () => (restyleSize = !restyleSize) },
                { key: "color", label: "Color", active: restyleColor, toggle: () => (restyleColor = !restyleColor) },
              ] as prop (prop.key)}
                <button
                  type="button"
                  disabled={busy}
                  onclick={prop.toggle}
                  class={`rounded px-1.5 py-0.5 text-[9px] font-medium transition ${
                    prop.active
                      ? "bg-[#2e2e35] text-zinc-100"
                      : "bg-[#141416] text-zinc-600"
                  }`}
                >
                  {prop.label}
                </button>
              {/each}
            </div>
          </div>

          <div class="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              disabled={busy || (!restyleFont && !restyleSize && !restyleColor)}
              onclick={() =>
                onRestyleTimelineText({
                  scope: "selected",
                  applyFont: restyleFont,
                  applySize: restyleSize,
                  applyColor: restyleColor,
                })
              }
              class="rounded border border-[#303036] bg-[#242428] py-1.5 text-[10px] font-medium text-zinc-200 hover:bg-[#2d2d33] disabled:opacity-35"
            >
              Restyle Selected
            </button>
            <button
              type="button"
              disabled={busy || (!restyleFont && !restyleSize && !restyleColor)}
              onclick={() =>
                onRestyleTimelineText({
                  scope: "all",
                  applyFont: restyleFont,
                  applySize: restyleSize,
                  applyColor: restyleColor,
                })
              }
              class="rounded border border-[#303036] bg-[#242428] py-1.5 text-[10px] font-medium text-zinc-200 hover:bg-[#2d2d33] disabled:opacity-35"
            >
              Restyle All V2+
            </button>
          </div>
        </div>

        <!-- Remove -->
        <div class="border-t border-[#26262b] pt-2">
          {#if confirmClearAll}
            <div class="flex items-center justify-between gap-2 rounded bg-[#291b1c] px-2 py-1.5 text-[10px]">
              <span class="text-red-200">Remove all V2+ text?</span>
              <div class="flex gap-1">
                <button
                  type="button"
                  onclick={() => (confirmClearAll = false)}
                  class="rounded bg-[#2b2b31] px-2 py-0.5 text-zinc-200 hover:bg-[#36363e]"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={busy || !ctx}
                  onclick={async () => {
                    confirmClearAll = false;
                    await onClearTimelineText("all");
                  }}
                  class="rounded bg-red-600 px-2 py-0.5 font-semibold text-white hover:bg-red-500"
                >
                  Remove
                </button>
              </div>
            </div>
          {:else}
            <div class="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                disabled={busy || !ctx}
                onclick={() => onClearTimelineText("selected")}
                class="rounded border border-[#2f2f35] bg-[#18181b] py-1.5 text-[10px] text-zinc-400 hover:bg-[#25252a] hover:text-zinc-200 disabled:opacity-35"
              >
                Remove Selected
              </button>
              <button
                type="button"
                disabled={busy || !ctx}
                onclick={() => (confirmClearAll = true)}
                class="rounded border border-[#3a2426] bg-[#1e1516] py-1.5 text-[10px] text-red-300/90 hover:bg-[#2b1a1c] disabled:opacity-35"
              >
                Clear All V2+
              </button>
            </div>
          {/if}
        </div>
      </div>
    {/if}
  </section>
</div>
