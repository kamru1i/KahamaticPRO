<script lang="ts">
  import { Check, Plus, Trash2, X } from "@lucide/svelte";
  import type { PresetProfile } from "../lib/types";

  interface Props {
    presets: PresetProfile[];
    activePresetId: string;
    isModified: boolean;
    busy: boolean;
    onSelect: (id: string) => void;
    onSaveCustom: (name: string) => void;
    onDeleteCustom: (id: string) => void;
  }

  let {
    presets,
    activePresetId,
    isModified,
    busy,
    onSelect,
    onSaveCustom,
    onDeleteCustom,
  }: Props = $props();

  let creating = $state(false);
  let newName = $state("");

  let activePreset = $derived(presets.find((p) => p.id === activePresetId) || presets[0]);

  function submitNewPreset() {
    const trimmed = newName.trim();
    if (!trimmed) return;
    onSaveCustom(trimmed);
    newName = "";
    creating = false;
  }
</script>

<div class="border-b border-[#2a2a2e] bg-[#1a1a1d] px-3 py-1.5">
  <div class="flex items-center gap-1.5">
    <select
      aria-label="Active preset"
      value={activePresetId}
      disabled={busy}
      onchange={(e) => onSelect((e.currentTarget as HTMLSelectElement).value)}
      class="h-6 min-w-0 flex-1 truncate rounded border border-[#2f2f35] bg-[#141416] px-2 text-[11px] text-zinc-200 outline-none focus:border-zinc-500"
    >
      {#each presets as preset (preset.id)}
        <option value={preset.id}>
          {preset.isBuiltIn ? preset.name : `${preset.name} (Custom)`}
        </option>
      {/each}
    </select>

    {#if isModified}
      <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" title="Modified from preset"></span>
    {/if}

    <button
      type="button"
      onclick={() => (creating = !creating)}
      disabled={busy}
      title={creating ? "Cancel" : "Save custom preset"}
      class="flex h-6 w-6 shrink-0 items-center justify-center rounded border border-[#2f2f35] bg-[#242428] text-zinc-300 hover:bg-[#2f2f35] hover:text-white disabled:opacity-40"
    >
      {#if creating}
        <X class="h-3 w-3" />
      {:else}
        <Plus class="h-3 w-3" />
      {/if}
    </button>

    {#if activePreset && !activePreset.isBuiltIn}
      <button
        type="button"
        onclick={() => onDeleteCustom(activePreset.id)}
        disabled={busy}
        title="Delete custom preset"
        class="flex h-6 w-6 shrink-0 items-center justify-center rounded border border-[#2f2f35] bg-[#242428] text-zinc-400 hover:text-red-400 disabled:opacity-40"
      >
        <Trash2 class="h-3 w-3" />
      </button>
    {/if}
  </div>

  {#if creating}
    <div class="mt-1.5 flex items-center gap-1.5">
      <input
        type="text"
        bind:value={newName}
        placeholder="Preset name..."
        onkeydown={(e) => e.key === "Enter" && submitNewPreset()}
        class="h-6 min-w-0 flex-1 rounded border border-[#3a3a42] bg-[#141416] px-2 text-[11px] text-zinc-100 outline-none focus:border-amber-500"
      />
      <button
        type="button"
        onclick={submitNewPreset}
        disabled={!newName.trim()}
        class="flex h-6 items-center gap-1 rounded bg-amber-500 px-2 text-[11px] font-semibold text-zinc-950 hover:bg-amber-400 disabled:opacity-40"
      >
        <Check class="h-3 w-3" />
        <span>Save</span>
      </button>
    </div>
  {/if}
</div>
