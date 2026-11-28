<script lang="ts">
  import { onDestroy } from "svelte";
  import { ArrowLeft, Check, ClipboardPaste, Download, Eye, EyeOff, Save } from "@lucide/svelte";
  import { isCepEnvironment, readSystemClipboardText } from "../lib/cep-node";
  import { GEMINI_TRANSCRIBE_MODEL, testGeminiApiKey } from "../lib/gemini";
  import type { KahamaticSettings } from "../lib/types";
  import { getInstalledVersion, type UpdateCheckResult } from "../lib/updater";

  interface Props {
    settings: KahamaticSettings;
    updateInfo: UpdateCheckResult | null;
    checkingUpdate: boolean;
    installingUpdate: boolean;
    busy: boolean;
    onSave: (next: KahamaticSettings) => void;
    onCheckUpdate: () => Promise<void>;
    onInstallUpdate: () => Promise<void>;
    onClose: () => void;
    onLog: (msg: string, isError?: boolean) => void;
  }

  let {
    settings,
    updateInfo,
    checkingUpdate,
    installingUpdate,
    busy,
    onSave,
    onCheckUpdate,
    onInstallUpdate,
    onClose,
    onLog,
  }: Props = $props();

  let initialized = false;
  let geminiApiKey = $state("");
  let githubRepo = $state("");
  let githubToken = $state("");
  let showKey = $state(false);
  let testingKey = $state(false);
  let keyStatus = $state<{ ok: boolean; msg: string } | null>(null);
  let savedBanner = $state(false);
  let savedTimer: ReturnType<typeof setTimeout> | null = null;

  const installedVersion = getInstalledVersion();

  $effect(() => {
    if (!initialized) {
      initialized = true;
      geminiApiKey = settings.geminiApiKey;
      githubRepo = settings.githubRepo;
      githubToken = settings.githubToken;
    }
  });

  onDestroy(() => {
    if (savedTimer) {
      clearTimeout(savedTimer);
      savedTimer = null;
    }
  });

  function persistDraft() {
    onSave({
      ...settings,
      geminiApiKey: geminiApiKey.trim(),
      geminiModel: GEMINI_TRANSCRIBE_MODEL,
      githubRepo: githubRepo.trim(),
      githubToken: githubToken.trim(),
    });
    savedBanner = true;
    if (savedTimer) clearTimeout(savedTimer);
    savedTimer = setTimeout(() => {
      savedBanner = false;
      savedTimer = null;
    }, 1600);
  }

  async function handlePasteKey() {
    try {
      let clip = "";
      if (isCepEnvironment()) {
        clip = readSystemClipboardText();
      } else if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
        clip = await navigator.clipboard.readText();
      }
      const clean = clip.trim();
      if (!clean) {
        keyStatus = { ok: false, msg: "Clipboard is empty." };
        return;
      }
      geminiApiKey = clean;
      keyStatus = null;
    } catch (e: any) {
      keyStatus = { ok: false, msg: `Clipboard failed: ${e?.message || e}` };
    }
  }

  async function handleTestGemini() {
    if (!geminiApiKey.trim()) {
      keyStatus = { ok: false, msg: "Enter Gemini API Key first." };
      return;
    }
    testingKey = true;
    keyStatus = null;
    try {
      const reply = await testGeminiApiKey(geminiApiKey, GEMINI_TRANSCRIBE_MODEL);
      keyStatus = { ok: true, msg: `Connected: ${reply.slice(0, 64)}` };
      onLog(`API key verified (${GEMINI_TRANSCRIBE_MODEL}).`);
      persistDraft();
    } catch (e: any) {
      const msg = e?.message || String(e);
      keyStatus = { ok: false, msg };
      onLog(`API key check failed: ${msg}`, true);
    } finally {
      testingKey = false;
    }
  }
</script>

<div class="flex flex-1 flex-col divide-y divide-[#2a2a2e] overflow-y-auto text-[11px]">
  <div class="flex items-center justify-between px-3 py-2.5">
    <span class="font-semibold text-zinc-100">Settings</span>
    <button
      type="button"
      onclick={() => {
        persistDraft();
        onClose();
      }}
      class="flex items-center gap-1 rounded border border-[#303036] bg-[#242428] px-2 py-1 text-[10px] text-zinc-200 hover:bg-[#2f2f36]"
    >
      <ArrowLeft class="h-3 w-3" />
      <span>Back</span>
    </button>
  </div>

  <!-- Gemini Transcribe API -->
  <section class="space-y-2 px-3 py-3">
    <div class="flex items-center justify-between">
      <span class="font-medium text-zinc-200">Gemini API Key</span>
      <span class="font-mono text-[10px] text-zinc-500">{GEMINI_TRANSCRIBE_MODEL}</span>
    </div>

    <div class="flex gap-1">
      <input
        id="gemini-key-input"
        type={showKey ? "text" : "password"}
        bind:value={geminiApiKey}
        placeholder="AIza..."
        class="h-7 min-w-0 flex-1 rounded border border-[#303036] bg-[#141416] px-2 font-mono text-[11px] text-zinc-100 outline-none focus:border-zinc-500"
      />
      <button
        type="button"
        onclick={handlePasteKey}
        disabled={testingKey || busy}
        title="Paste"
        class="flex h-7 items-center justify-center rounded border border-[#303036] bg-[#242428] px-2 text-zinc-300 hover:bg-[#2f2f36] disabled:opacity-45"
      >
        <ClipboardPaste class="h-3 w-3" />
      </button>
      <button
        type="button"
        onclick={() => (showKey = !showKey)}
        title={showKey ? "Hide" : "Show"}
        class="flex h-7 items-center justify-center rounded border border-[#303036] bg-[#242428] px-2 text-zinc-300 hover:bg-[#2f2f36]"
      >
        {#if showKey}
          <EyeOff class="h-3 w-3" />
        {:else}
          <Eye class="h-3 w-3" />
        {/if}
      </button>
      <button
        type="button"
        onclick={handleTestGemini}
        disabled={testingKey || busy}
        class="h-7 rounded border border-[#303036] bg-[#242428] px-2.5 text-[10px] font-medium text-zinc-100 hover:bg-[#2f2f36] disabled:opacity-45"
      >
        {testingKey ? "..." : "Test"}
      </button>
    </div>

    {#if keyStatus}
      <div class={`text-[10px] ${keyStatus.ok ? "text-zinc-300" : "text-red-400"}`}>
        {keyStatus.msg}
      </div>
    {/if}
  </section>

  <!-- Updates -->
  <section class="space-y-2 px-3 py-3">
    <div class="flex items-center justify-between">
      <span class="font-medium text-zinc-200">Updates</span>
      <span class="font-mono text-[10px] text-zinc-500">v{installedVersion}</span>
    </div>

    <input
      id="gh-repo-input"
      type="text"
      bind:value={githubRepo}
      placeholder="kamru1i/KahamaticPRO"
      class="h-7 w-full rounded border border-[#303036] bg-[#141416] px-2 font-mono text-[11px] text-zinc-100 outline-none focus:border-zinc-500"
    />

    <input
      id="gh-token-input"
      type="password"
      bind:value={githubToken}
      placeholder="GitHub token (optional)"
      class="h-7 w-full rounded border border-[#303036] bg-[#141416] px-2 font-mono text-[11px] text-zinc-100 outline-none focus:border-zinc-500"
    />

    <div class="flex items-center gap-2">
      <button
        type="button"
        onclick={async () => {
          persistDraft();
          await onCheckUpdate();
        }}
        disabled={checkingUpdate || installingUpdate || !githubRepo.trim()}
        class="rounded border border-[#303036] bg-[#242428] px-2.5 py-1.5 text-[10px] font-medium text-zinc-200 hover:bg-[#2f2f36] disabled:opacity-40"
      >
        {checkingUpdate ? "Checking..." : "Check Updates"}
      </button>

      {#if updateInfo?.hasUpdate}
        <button
          type="button"
          onclick={onInstallUpdate}
          disabled={installingUpdate}
          class="flex flex-1 items-center justify-center gap-1 rounded bg-amber-500 px-2.5 py-1.5 text-[10px] font-semibold text-zinc-950 hover:bg-amber-400 disabled:opacity-45"
        >
          <Download class="h-3 w-3" />
          <span>{installingUpdate ? "Installing..." : `Install v${updateInfo.latestVersion}`}</span>
        </button>
      {:else if updateInfo}
        <span class="text-[10px] text-zinc-400">Up to date</span>
      {/if}
    </div>
  </section>

  <!-- Save Footer -->
  <div class="flex items-center justify-between px-3 py-2.5">
    {#if savedBanner}
      <span class="flex items-center gap-1 text-[10px] text-zinc-300">
        <Check class="h-3 w-3 text-amber-400" />
        <span>Saved</span>
      </span>
    {:else}
      <span class="font-mono text-[10px] text-zinc-600">~/.kahamatic-pro/settings.json</span>
    {/if}

    <button
      type="button"
      onclick={persistDraft}
      class="flex items-center gap-1 rounded bg-amber-500 px-3 py-1.5 text-[11px] font-semibold text-zinc-950 hover:bg-amber-400"
    >
      <Save class="h-3 w-3" />
      <span>Save</span>
    </button>
  </div>
</div>
