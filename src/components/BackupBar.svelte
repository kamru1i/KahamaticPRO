<script lang="ts">
  import { Save, X } from "@lucide/svelte";
  import type { ProjectContext } from "../lib/types";
  import { createNamedBackup, suggestNextBackupLabel } from "../lib/workflows";

  interface Props {
    ctx: ProjectContext | null;
    busy: boolean;
    onClose: () => void;
    onLog: (msg: string, isError?: boolean) => void;
  }

  let { ctx, busy, onClose, onLog }: Props = $props();

  let versionName = $state("v1");
  let lastProjectPath = "";
  let saving = $state(false);
  let lastSavedFile = $state<string | null>(null);
  let errMsg = $state<string | null>(null);

  $effect(() => {
    const projPath = ctx?.projectPath || "";
    if (ctx && projPath && projPath !== lastProjectPath) {
      lastProjectPath = projPath;
      versionName = suggestNextBackupLabel(ctx);
      errMsg = null;
    }
  });

  let cleanPreview = $derived.by(() => {
    const clean = versionName.trim().replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
    const base = ctx?.projectName ? ctx.projectName.replace(/\.prproj$/i, "") : "Project";
    return clean ? `${base}_${clean}.prproj` : "";
  });

  async function handleSaveBackup() {
    if (!ctx) {
      errMsg = "No active Premiere Pro project.";
      return;
    }
    saving = true;
    errMsg = null;
    lastSavedFile = null;
    try {
      const res = await createNamedBackup(ctx, versionName);
      lastSavedFile = res.fileName;
      onLog(`Backup saved: ${res.fileName}`);
      versionName = suggestNextBackupLabel(ctx);
    } catch (e: any) {
      const msg = e?.message || String(e);
      errMsg = msg;
      onLog(`Backup failed: ${msg}`, true);
    } finally {
      saving = false;
    }
  }
</script>

<div class="border-b border-[#2e2e34] bg-[#161618] px-3 py-2 text-[11px]">
  <div class="mb-1.5 flex items-center justify-between">
    <span class="font-medium text-zinc-300">Version Backup</span>
    <button
      type="button"
      onclick={onClose}
      class="rounded p-0.5 text-zinc-500 hover:bg-[#27272c] hover:text-zinc-200"
    >
      <X class="h-3 w-3" />
    </button>
  </div>

  <div class="flex items-center gap-1.5">
    <input
      type="text"
      bind:value={versionName}
      placeholder="v1"
      disabled={saving || busy}
      onkeydown={(e) => e.key === "Enter" && handleSaveBackup()}
      class="h-7 min-w-0 flex-1 rounded border border-[#323238] bg-[#111113] px-2 text-[11px] text-zinc-100 outline-none focus:border-amber-500"
    />
    <button
      type="button"
      onclick={handleSaveBackup}
      disabled={!ctx || saving || busy || !cleanPreview}
      class="flex h-7 shrink-0 items-center gap-1 rounded bg-amber-500 px-2.5 text-[11px] font-semibold text-zinc-950 hover:bg-amber-400 disabled:opacity-40"
    >
      <Save class="h-3 w-3" />
      <span>{saving ? "Saving..." : "Save Copy"}</span>
    </button>
  </div>

  {#if cleanPreview}
    <div class="mt-1 truncate font-mono text-[10px] text-zinc-500" title={ctx?.projectDir || ""}>
      {cleanPreview}
    </div>
  {/if}

  {#if lastSavedFile}
    <div class="mt-1 text-[10px] text-zinc-300">Saved {lastSavedFile}</div>
  {/if}

  {#if errMsg}
    <div class="mt-1 text-[10px] text-red-400">{errMsg}</div>
  {/if}
</div>
