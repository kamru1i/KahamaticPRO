import { callHostFn, createAbortError, isAbortError, nodeRequire, spawnHelper } from "./cep-node";
import {
  classifyAudioPackWithGemini,
  GEMINI_TRANSCRIBE_MODEL,
  transcribeAudioChunkWithGemini,
  type GeminiSegmentDecision,
} from "./gemini";
import {
  commitRedoTransition,
  commitUndoSnapshot,
  commitUndoTransition,
  discardStagedSnapshot,
  peekRedoEntry,
  peekUndoEntry,
  stageSnapshotFile,
  type StagedSnapshot,
} from "./history";
import {
  applyEasingToClipKeyframes,
  colorizePhase1Clips,
  injectCameraMoves,
  injectKineticTextPhrase,
  injectZoomedPanMove,
  loadPrprojFromBuffer,
  PrprojDocument,
  removeExistingTextClips,
  resetClipCamera,
  restyleExistingTextClips,
  savePrprojAtomic,
  secToFrameTicks,
  TICKS_PER_SEC,
  type EasingParamFilter,
  type RestyleClipTarget,
} from "./prproj-xml";
import type {
  AlignedWordBox,
  CameraClipMove,
  CameraPanStop,
  CameraPresetConfig,
  CameraSegmentSpec,
  CutPresetConfig,
  ExtractTranscriptChunksResult,
  FlowCurveSpec,
  FlowEaseScope,
  KahamaticSettings,
  Phase1AnalyzeResult,
  Phase1CutPlan,
  Phase1CutPlanItem,
  ProjectContext,
  ProjectHistoryStatus,
  SelectedClipsKeyframesResult,
  SubtitleCue,
  SubtitlePresetConfig,
  SubtitleWordTiming,
  TextChunkMode,
  TextPresetConfig,
  TranscriptVoicedSpan,
} from "./types";

export function detectBanglaMnTofu(text: string): string[] {
  const m = text.match(/[\u0985-\u0994]\u09cd[\u09af\u09be-\u09cc]*/g);
  return m ? Array.from(new Set(m)) : [];
}

export function sanitizeBanglaMnTofu(text: string): { text: string; replacements: number } {
  let replacements = 0;
  const fixed = text.replace(/\u0985\u09cd\u09af\u09be?/g, () => {
    replacements += 1;
    return "এ";
  });
  return { text: fixed, replacements };
}

export function splitPhraseTokens(phrase: string, mode: TextChunkMode = "word"): string[] {
  const trimmed = phrase.trim();
  if (!trimmed) return [];
  if (trimmed.includes("|")) {
    return trimmed
      .split("|")
      .map((s) => s.trim().replace(/\s+/g, " "))
      .filter(Boolean);
  }
  const normalized = trimmed.replace(/\s+/g, " ");
  if (mode === "card") {
    return [normalized];
  }
  const words = normalized.split(" ").filter(Boolean);
  if (mode === "word" || words.length <= 1) {
    return words;
  }
  // Balanced smart chunks (2-3 words / <= 18 chars each)
  const chunks: string[] = [];
  let cur: string[] = [];
  let curLen = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const nextLen = curLen + (cur.length > 0 ? 1 : 0) + w.length;
    if (cur.length >= 3 || (cur.length >= 2 && nextLen > 18)) {
      chunks.push(cur.join(" "));
      cur = [w];
      curLen = w.length;
    } else {
      cur.push(w);
      curLen = nextLen;
    }
  }
  if (cur.length > 0) {
    // Avoid an orphan single tiny word at the end if previous chunk can hold it
    if (cur.length === 1 && cur[0].length <= 6 && chunks.length > 0 && chunks[chunks.length - 1].length <= 14) {
      chunks[chunks.length - 1] += ` ${cur[0]}`;
    } else {
      chunks.push(cur.join(" "));
    }
  }
  return chunks;
}

export function suggestNextBackupLabel(ctx: ProjectContext): string {
  try {
    const fs = nodeRequire<typeof import("node:fs")>("fs");
    const path = nodeRequire<typeof import("node:path")>("path");
    const base = path.basename(ctx.projectPath, ".prproj");
    const files = fs.readdirSync(ctx.projectDir);
    let maxN = 0;
    const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`^${escaped}[._-]v(\\d+)\\.prproj$`, "i");
    for (const f of files) {
      const m = f.match(re);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n > maxN) maxN = n;
      }
    }
    return `v${maxN + 1}`;
  } catch {
    return "v1";
  }
}

export async function createNamedBackup(
  ctx: ProjectContext,
  versionName: string
): Promise<{ backupPath: string; fileName: string }> {
  const fs = nodeRequire<typeof import("node:fs")>("fs");
  const path = nodeRequire<typeof import("node:path")>("path");

  const cleanLabel = versionName.trim().replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  if (!cleanLabel) {
    throw new Error("Backup version name cannot be empty.");
  }
  const base = path.basename(ctx.projectPath, ".prproj");
  const fileName = `${base}_${cleanLabel}.prproj`;
  const backupPath = path.join(ctx.projectDir, fileName);

  if (fs.existsSync(backupPath)) {
    throw new Error(`Backup "${fileName}" already exists in project folder. Use a new name.`);
  }

  await callHostFn("saveCurrentProject", ctx.projectPath);
  fs.copyFileSync(ctx.projectPath, backupPath);
  return { backupPath, fileName };
}

export async function applyXmlEditAndHotSwap<T>(
  ctx: ProjectContext,
  mutateFn: (doc: PrprojDocument) => T,
  restorePlayheadTicks?: string,
  actionLabel?: string
): Promise<T> {
  const fs = nodeRequire<typeof import("node:fs")>("fs");

  await callHostFn("saveCurrentProject", ctx.projectPath);
  const rawBuf = fs.readFileSync(ctx.projectPath);
  const doc = loadPrprojFromBuffer(rawBuf);
  const res = mutateFn(doc);
  const stagingPath = savePrprojAtomic(doc, ctx.projectDir);

  let stagedUndo: StagedSnapshot | null = null;
  try {
    stagedUndo = stageSnapshotFile(ctx.projectPath, rawBuf, {
      label: actionLabel || "KahamaticPRO Edit",
      sequenceId: ctx.sequenceId,
      playheadTicks: ctx.playheadTicks,
    });
  } catch {
    stagedUndo = null;
  }

  let keepStagingOnError = false;
  try {
    await callHostFn(
      "hotSwapEditedProject",
      ctx.projectPath,
      stagingPath,
      ctx.sequenceId,
      restorePlayheadTicks ?? ctx.playheadTicks
    );
    if (stagedUndo) {
      try {
        commitUndoSnapshot(ctx.projectPath, stagedUndo.entry);
      } catch {
        // Non-fatal: edit already succeeded in Premiere Pro
      }
    }
  } catch (err: any) {
    discardStagedSnapshot(stagedUndo);
    if (String(err?.message || err).includes("saveAs failed")) {
      keepStagingOnError = true;
    }
    throw err;
  } finally {
    if (!keepStagingOnError) {
      try {
        fs.rmSync(stagingPath, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }
  return res;
}

export async function runUndoWorkflow(params: {
  ctx: ProjectContext;
  onProgress: (pct: number, msg: string) => void;
}): Promise<{ restoredLabel: string; history: ProjectHistoryStatus }> {
  const { ctx, onProgress } = params;
  const fs = nodeRequire<typeof import("node:fs")>("fs");
  const path = nodeRequire<typeof import("node:path")>("path");

  const target = peekUndoEntry(ctx.projectPath);
  if (!target) {
    throw new Error("Nothing to undo for this project yet.");
  }

  onProgress(20, `Validating snapshot before "${target.entry.label}"...`);
  const snapBuf = fs.readFileSync(target.filePath);
  // Verify snapshot integrity BEFORE closing or modifying the active project
  loadPrprojFromBuffer(snapBuf);

  onProgress(40, "Saving current Premiere Pro state to Redo stack...");
  await callHostFn("saveCurrentProject", ctx.projectPath);
  const currentBuf = fs.readFileSync(ctx.projectPath);
  const stagedRedo = stageSnapshotFile(ctx.projectPath, currentBuf, {
    label: target.entry.label,
    sequenceId: ctx.sequenceId,
    playheadTicks: ctx.playheadTicks,
  });

  const stagingPath = path.join(ctx.projectDir, `.kahamatic_staging_undo_${Date.now()}.prproj`);
  fs.writeFileSync(stagingPath, snapBuf);

  let keepStagingOnError = false;
  try {
    onProgress(72, `Reverting "${target.entry.label}" in Premiere Pro...`);
    await callHostFn(
      "hotSwapEditedProject",
      ctx.projectPath,
      stagingPath,
      target.entry.sequenceId || ctx.sequenceId,
      target.entry.playheadTicks || ctx.playheadTicks
    );
    const history = commitUndoTransition(ctx.projectPath, target.entry.id, stagedRedo.entry);
    onProgress(100, `Reverted "${target.entry.label}".`);
    return { restoredLabel: target.entry.label, history };
  } catch (err: any) {
    discardStagedSnapshot(stagedRedo);
    if (String(err?.message || err).includes("saveAs failed")) {
      keepStagingOnError = true;
    }
    throw err;
  } finally {
    if (!keepStagingOnError) {
      try {
        fs.rmSync(stagingPath, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }
}

export async function runRedoWorkflow(params: {
  ctx: ProjectContext;
  onProgress: (pct: number, msg: string) => void;
}): Promise<{ restoredLabel: string; history: ProjectHistoryStatus }> {
  const { ctx, onProgress } = params;
  const fs = nodeRequire<typeof import("node:fs")>("fs");
  const path = nodeRequire<typeof import("node:path")>("path");

  const target = peekRedoEntry(ctx.projectPath);
  if (!target) {
    throw new Error("Nothing to redo for this project.");
  }

  onProgress(20, `Validating redo snapshot for "${target.entry.label}"...`);
  const snapBuf = fs.readFileSync(target.filePath);
  loadPrprojFromBuffer(snapBuf);

  onProgress(40, "Saving current Premiere Pro state to Undo stack...");
  await callHostFn("saveCurrentProject", ctx.projectPath);
  const currentBuf = fs.readFileSync(ctx.projectPath);
  const stagedUndo = stageSnapshotFile(ctx.projectPath, currentBuf, {
    label: target.entry.label,
    sequenceId: ctx.sequenceId,
    playheadTicks: ctx.playheadTicks,
  });

  const stagingPath = path.join(ctx.projectDir, `.kahamatic_staging_redo_${Date.now()}.prproj`);
  fs.writeFileSync(stagingPath, snapBuf);

  let keepStagingOnError = false;
  try {
    onProgress(72, `Re-applying "${target.entry.label}" in Premiere Pro...`);
    await callHostFn(
      "hotSwapEditedProject",
      ctx.projectPath,
      stagingPath,
      target.entry.sequenceId || ctx.sequenceId,
      target.entry.playheadTicks || ctx.playheadTicks
    );
    const history = commitRedoTransition(ctx.projectPath, target.entry.id, stagedUndo.entry);
    onProgress(100, `Redid "${target.entry.label}".`);
    return { restoredLabel: target.entry.label, history };
  } catch (err: any) {
    discardStagedSnapshot(stagedUndo);
    if (String(err?.message || err).includes("saveAs failed")) {
      keepStagingOnError = true;
    }
    throw err;
  } finally {
    if (!keepStagingOnError) {
      try {
        fs.rmSync(stagingPath, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }
}

export function normalizeAlignedWordsToIo(params: {
  words: AlignedWordBox[];
  inSec: number;
  outSec: number;
  frameTicks: bigint;
  inTicks?: string | null;
  outTicks?: string | null;
}): AlignedWordBox[] {
  const { words, inSec, outSec, frameTicks, inTicks, outTicks } = params;
  if (words.length === 0) return [];
  const safeFrameTicks = frameTicks > 0n ? frameTicks : TICKS_PER_SEC / 30n;
  const ticksPerSecNum = Number(TICKS_PER_SEC);

  const snapTicks = (rawTicks: bigint): bigint => {
    const rem = rawTicks % safeFrameTicks;
    if (rem === 0n) return rawTicks;
    return rem * 2n >= safeFrameTicks ? rawTicks + (safeFrameTicks - rem) : rawTicks - rem;
  };

  const ioStartTicks =
    inTicks && /^\d+$/.test(inTicks) ? snapTicks(BigInt(inTicks)) : secToFrameTicks(inSec, safeFrameTicks);
  let ioEndTicks =
    outTicks && /^\d+$/.test(outTicks) ? snapTicks(BigInt(outTicks)) : secToFrameTicks(outSec, safeFrameTicks);
  if (ioEndTicks <= ioStartTicks) {
    ioEndTicks = ioStartTicks + safeFrameTicks;
  }

  const ioStartSec = Number(ioStartTicks) / ticksPerSecNum;
  const ioEndSec = Number(ioEndTicks) / ticksPerSecNum;
  const ioDurSec = Math.max(0.01, ioEndSec - ioStartSec);
  const maxStartTicks = ioEndTicks - safeFrameTicks;

  // Cap aggressive lead-in silence trimming on short/tight I/O marks so clips match user's I/O range
  const maxFirstLeadSec = ioDurSec > 1.2 ? Math.min(ioDurSec * 0.25, 0.45) : Math.min(ioDurSec * 0.15, 0.15);
  const maxFirstStartTicks = snapTicks(
    ioStartTicks + BigInt(Math.round(maxFirstLeadSec * ticksPerSecNum))
  );

  const out: AlignedWordBox[] = [];
  let prevStartTicks = ioStartTicks;

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    let stTicks = secToFrameTicks(w.startSec, safeFrameTicks);
    if (stTicks < ioStartTicks) stTicks = ioStartTicks;
    if (i === 0 && stTicks > maxFirstStartTicks) {
      stTicks = maxFirstStartTicks;
    }
    if (i > 0) {
      const minNext =
        prevStartTicks + safeFrameTicks <= maxStartTicks ? prevStartTicks + safeFrameTicks : prevStartTicks;
      if (stTicks < minNext) stTicks = minNext;
    }
    if (stTicks > maxStartTicks) stTicks = maxStartTicks;
    prevStartTicks = stTicks;

    out.push({
      ...w,
      startSec: Number(stTicks) / ticksPerSecNum,
      endSec: ioEndSec,
    });
  }
  return out;
}

export function buildCutPlanFromAnalysis(
  sequenceId: string,
  analysis: Phase1AnalyzeResult,
  decisions: Map<string, GeminiSegmentDecision>,
  isDropFrame = false,
  fpsExact?: number
): Phase1CutPlan {
  const fps = analysis.fps;
  const effFps = fpsExact && fpsExact > 0 ? fpsExact : fps;
  const totalFrames = analysis.sequenceTotalFrames;

  const intervals: Array<{
    startFrame: number;
    endFrame: number;
    category: "KEEP" | "SILENCE" | "BAD_TAKE";
    tag: string;
    reason?: string;
  }> = [];

  for (const sil of analysis.silences) {
    if (sil.tl_end_frame > sil.tl_start_frame) {
      intervals.push({
        startFrame: sil.tl_start_frame,
        endFrame: sil.tl_end_frame,
        category: "SILENCE",
        tag: "SILENCE",
      });
    }
  }

  for (const seg of analysis.segments) {
    const sf = Math.max(0, Math.round(seg.tl_start * effFps));
    const ef = Math.min(totalFrames, Math.round(seg.tl_end * effFps));
    if (ef <= sf) continue;

    const dec = decisions.get(seg.seg_id);
    if (!dec || dec.decision === "KEEP") {
      intervals.push({
        startFrame: sf,
        endFrame: ef,
        category: "KEEP",
        tag: seg.seg_id,
      });
    } else if (dec.decision === "BAD_TAKE") {
      intervals.push({
        startFrame: sf,
        endFrame: ef,
        category: "BAD_TAKE",
        tag: "BAD TAKE",
        reason: dec.reason,
      });
    } else if (dec.decision === "SPLIT") {
      const micro = seg.micros.find((m) => m.micro_idx === dec.split_micro_idx) ?? seg.micros[0];
      const splitFrame = micro ? Math.round(micro.tl_t * effFps) : -1;
      if (splitFrame > sf + 3 && splitFrame < ef - 3) {
        intervals.push({
          startFrame: sf,
          endFrame: splitFrame,
          category: "BAD_TAKE",
          tag: "BAD TAKE",
          reason: dec.reason || "split false start",
        });
        intervals.push({
          startFrame: splitFrame,
          endFrame: ef,
          category: "KEEP",
          tag: seg.seg_id,
        });
      } else {
        intervals.push({
          startFrame: sf,
          endFrame: ef,
          category: "BAD_TAKE",
          tag: "BAD TAKE",
          reason: dec.reason,
        });
      }
    }
  }

  intervals.sort((a, b) => a.startFrame - b.startFrame || a.endFrame - b.endFrame);
  const fullClips: Phase1CutPlanItem[] = [];
  let cursor = 0;

  for (const iv of intervals) {
    const st = Math.max(cursor, iv.startFrame);
    const en = Math.min(totalFrames, iv.endFrame);
    if (en <= st) continue;
    if (st > cursor) {
      fullClips.push({
        seq_clip_idx: fullClips.length,
        start_frame: cursor,
        end_frame: st,
        category: "KEEP",
        clip_label: `KEEP - SEG_${fullClips.length + 1}`,
      });
    }
    const label =
      iv.category === "KEEP"
        ? `KEEP - ${iv.tag}`
        : `REMOVE [${iv.tag}] (${((en - st) / effFps).toFixed(2)}s)`;
    fullClips.push({
      seq_clip_idx: fullClips.length,
      start_frame: st,
      end_frame: en,
      category: iv.category,
      clip_label: label,
      reason: iv.reason,
    });
    cursor = en;
  }

  if (cursor < totalFrames) {
    fullClips.push({
      seq_clip_idx: fullClips.length,
      start_frame: cursor,
      end_frame: totalFrames,
      category: "KEEP",
      clip_label: `KEEP - END`,
    });
  }

  const merged: Phase1CutPlanItem[] = [];
  for (const item of fullClips) {
    const prev = merged[merged.length - 1];
    if (prev && prev.category === "KEEP" && item.category === "KEEP" && prev.end_frame === item.start_frame) {
      prev.end_frame = item.end_frame;
    } else {
      merged.push({ ...item, seq_clip_idx: merged.length });
    }
  }

  const razorSet = new Set<number>();
  for (const c of merged) {
    if (c.start_frame > 0 && c.start_frame < totalFrames) razorSet.add(c.start_frame);
  }
  const razor_frames = Array.from(razorSet).sort((a, b) => b - a);

  return {
    sequenceId,
    fps,
    fpsExact: effFps,
    isDropFrame,
    razor_frames,
    clips: merged,
  };
}

export async function runPhase1CutWorkflow(params: {
  ctx: ProjectContext;
  cutConfig: CutPresetConfig;
  settings: KahamaticSettings;
  onProgress: (pct: number, msg: string) => void;
}): Promise<{ razorCount: number; silenceCount: number; badTakeCount: number }> {
  const { ctx, cutConfig, settings, onProgress } = params;
  if (ctx.v1Clips.length === 0) {
    throw new Error("Active sequence V1 track has no video clips.");
  }
  if (cutConfig.mode === "ai" && !settings.geminiApiKey.trim()) {
    throw new Error(
      "Gemini API Key is required for AI Bad-Take detection. Add it in Settings or switch to Silence Only mode."
    );
  }

  const fs = nodeRequire<typeof import("node:fs")>("fs");
  const os = nodeRequire<typeof import("node:os")>("os");
  const path = nodeRequire<typeof import("node:path")>("path");
  const tmpWorkDir = path.join(os.tmpdir(), `kahamatic_p1_${Date.now()}`);
  fs.mkdirSync(tmpWorkDir, { recursive: true });

  const exactFps = ctx.fpsExact || ctx.fps;

  try {
    onProgress(12, "Extracting audio waveforms via Apple Silicon vDSP engine...");
    const analysis = await spawnHelper<Phase1AnalyzeResult>(
      "analyze-phase1",
      {
        clips: ctx.v1Clips,
        fps: ctx.fps,
        fpsExact: exactFps,
        thresholdDb: cutConfig.thresholdDb,
        minPauseSec: cutConfig.minPauseSec,
        padSec: cutConfig.padSec,
        packAudio: cutConfig.mode === "ai",
        tempDir: tmpWorkDir,
      },
      { onProgress: (line) => onProgress(25, line), timeoutMs: 300000 }
    );

    const decisionMap = new Map<string, GeminiSegmentDecision>();
    const failedPacks: string[] = [];
    let activeGeminiModel = settings.geminiModel;
    if (cutConfig.mode === "ai" && analysis.packs.length > 0) {
      onProgress(40, `Analyzing ${analysis.packs.length} audio pack(s) with Gemini AI (${activeGeminiModel})...`);
      // Sequential execution avoids Free-Tier RPM bursts and lets model failover stick for all subsequent packs
      for (let i = 0; i < analysis.packs.length; i++) {
        const pack = analysis.packs[i];
        const basePct = 40 + Math.round((i / analysis.packs.length) * 35);
        try {
          const decisions = await classifyAudioPackWithGemini({
            apiKey: settings.geminiApiKey,
            model: activeGeminiModel,
            m4aPath: pack.m4a_path,
            segments: pack.segments,
            languageHint: cutConfig.language,
            onStatus: (statusLine) => onProgress(basePct, `Pack ${i + 1}/${analysis.packs.length}: ${statusLine}`),
            onModelSwitch: (nextModel) => {
              activeGeminiModel = nextModel;
            },
          });
          for (const d of decisions) decisionMap.set(d.seg_id, d);
        } catch (err: any) {
          const msg = String(err?.message || err);
          if (msg.includes("HTTP 401") || msg.includes("HTTP 403") || msg.includes("API_KEY_INVALID")) {
            throw err;
          }
          failedPacks.push(`pack_${pack.pack_idx}: ${msg}`);
        }
        onProgress(
          40 + Math.round(((i + 1) / analysis.packs.length) * 35),
          `Gemini (${activeGeminiModel}) analyzed ${i + 1}/${analysis.packs.length} pack(s)...`
        );
      }
      if (failedPacks.length > 0 && decisionMap.size === 0) {
        throw new Error(`Gemini AI classification failed on all packs (${failedPacks[0]})`);
      }
    }

    onProgress(78, "Building non-destructive cut plan...");
    const plan = buildCutPlanFromAnalysis(ctx.sequenceId, analysis, decisionMap, Boolean(ctx.isDropFrame), exactFps);
    const silenceCount = plan.clips.filter((c) => c.category === "SILENCE").length;
    const badTakeCount = plan.clips.filter((c) => c.category === "BAD_TAKE").length;

    onProgress(85, `Placing ${plan.razor_frames.length} razor cuts in Premiere Pro...`);
    const hostPlanPayload = {
      sequenceId: plan.sequenceId,
      fps: plan.fps,
      fpsExact: plan.fpsExact,
      isDropFrame: plan.isDropFrame,
      razor_frames: plan.razor_frames,
      clips: plan.clips.map((c) => ({
        start_frame: c.start_frame,
        end_frame: c.end_frame,
        clip_label: c.clip_label,
      })),
    };
    await callHostFn("applyPhase1RazorAndNames", JSON.stringify(hostPlanPayload));

    if (cutConfig.colorizeClips && plan.clips.length > 0) {
      onProgress(93, "Color-coding KEEP / SILENCE / BAD TAKE clips on timeline...");
      const updatedCtx = await callHostFn<ProjectContext>("getProjectContext");
      const fpsForAlign = updatedCtx.fpsExact || updatedCtx.fps;
      const alignedItems = updatedCtx.v1Clips.map((c, idx) => {
        const cMidFrame = ((c.startSec + c.endSec) / 2) * fpsForAlign;
        const matched =
          plan.clips.find((p) => cMidFrame >= p.start_frame && cMidFrame <= p.end_frame) ||
          plan.clips.find((p) => Math.abs(p.start_frame - Math.round(c.startSec * fpsForAlign)) <= 1) ||
          plan.clips[idx];
        return {
          seq_clip_idx: idx,
          start_frame: Math.round(c.startSec * fpsForAlign),
          end_frame: Math.round(c.endSec * fpsForAlign),
          category: matched?.category || "KEEP",
          clip_label: matched?.clip_label || c.name,
        } satisfies Phase1CutPlanItem;
      });
      await applyXmlEditAndHotSwap(
        updatedCtx,
        (doc) => colorizePhase1Clips(doc, updatedCtx.sequenceId, alignedItems),
        "0"
      );
    }

    const warnNote = failedPacks.length > 0 ? ` (${failedPacks.length} pack fallback to KEEP)` : "";
    onProgress(100, `Phase 1 cuts applied${warnNote}!`);
    return {
      razorCount: plan.razor_frames.length,
      silenceCount,
      badTakeCount,
    };
  } finally {
    try {
      fs.rmSync(tmpWorkDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export async function runInsertKineticTextWorkflow(params: {
  ctx: ProjectContext;
  phraseText: string;
  textConfig: TextPresetConfig;
  onProgress: (pct: number, msg: string) => void;
}): Promise<{ wordsInserted: number; tracksUsed: number[] }> {
  const { ctx, phraseText, textConfig, onProgress } = params;
  const words = splitPhraseTokens(phraseText, textConfig.chunkMode ?? "word");
  if (words.length === 0) {
    throw new Error("Enter at least 1 keyword or phrase in the text box.");
  }
  if (ctx.inSec === null || ctx.outSec === null || ctx.outSec <= ctx.inSec) {
    throw new Error("Set valid In (I) and Out (O) points on the Premiere timeline first.");
  }

  const fs = nodeRequire<typeof import("node:fs")>("fs");
  const os = nodeRequire<typeof import("node:os")>("os");
  const path = nodeRequire<typeof import("node:path")>("path");

  let framePngPath: string | null = null;
  try {
    if (textConfig.positionMode === "auto" && ctx.inTicks && ctx.outTicks) {
      onProgress(20, "Capturing frame for collision-free placement...");
      try {
        const midTicks = ((BigInt(ctx.inTicks) + BigInt(ctx.outTicks)) / 2n).toString();
        const base = path.join(os.tmpdir(), `kahamatic_frame_${Date.now()}`);
        const exported = await callHostFn<string>("exportFrameAtTicks", midTicks, base, ctx.sequenceId);
        if (exported && fs.existsSync(exported)) {
          framePngPath = exported;
        }
      } catch {
        framePngPath = null;
      }
    }

    const exactFps = ctx.fpsExact || ctx.fps;
    const frameTicksBig = BigInt(ctx.frameTicks);

    onProgress(50, `Aligning ${words.length} text token(s) & computing ${textConfig.style} layout...`);
    const aligned = await spawnHelper<{ words: AlignedWordBox[]; usedPosMode: string }>("align-io-words", {
      clips: ctx.v1Clips,
      inSec: ctx.inSec,
      outSec: ctx.outSec,
      fps: ctx.fps,
      fpsExact: exactFps,
      words,
      style: textConfig.style,
      fontPostScript: textConfig.fontPostScript,
      fontSize: textConfig.fontSize,
      colorHex: textConfig.colorHex,
      positionMode: textConfig.positionMode,
      lineGap: textConfig.lineGap,
      wordSpacingPx: textConfig.wordSpacingPx,
      frameWidth: ctx.frameWidth,
      frameHeight: ctx.frameHeight,
      framePngPath,
    });

    const normalizedWords = normalizeAlignedWordsToIo({
      words: aligned.words,
      inSec: ctx.inSec,
      outSec: ctx.outSec,
      frameTicks: frameTicksBig,
      inTicks: ctx.inTicks,
      outTicks: ctx.outTicks,
    });

    onProgress(78, "Injecting animated graphic tracks & reloading sequence...");
    const labelPreview = phraseText.trim().replace(/\s+/g, " ").slice(0, 26);
    const result = await applyXmlEditAndHotSwap(
      ctx,
      (doc) =>
        injectKineticTextPhrase(doc, {
          sequenceId: ctx.sequenceId,
          frameWidth: ctx.frameWidth,
          frameHeight: ctx.frameHeight,
          frameTicks: frameTicksBig,
          style: textConfig.style,
          fontPostScript: textConfig.fontPostScript,
          defaultFontSize: textConfig.fontSize,
          defaultColorHex: textConfig.colorHex,
          words: normalizedWords,
        }),
      ctx.inTicks || ctx.playheadTicks,
      `Insert Text ("${labelPreview}")`
    );

    onProgress(100, `Inserted ${result.insertedCount} animated token(s) on V${result.tracksUsed.join(",V")}.`);
    return { wordsInserted: result.insertedCount, tracksUsed: result.tracksUsed };
  } finally {
    if (framePngPath) {
      try {
        fs.rmSync(framePngPath, { force: true });
      } catch {
        // ignore
      }
    }
  }
}

export async function runAutoCameraWorkflow(params: {
  ctx: ProjectContext;
  cameraConfig: CameraPresetConfig;
  onProgress: (pct: number, msg: string) => void;
  signal?: AbortSignal;
}): Promise<{ clipsAnimated: number }> {
  const { ctx, cameraConfig, onProgress, signal } = params;
  onProgress(15, `Scanning V1 footage (${cameraConfig.autoTrackMode}) via vImage NEON engine...`);
  const res = await spawnHelper<{ moves: CameraClipMove[] }>(
    "track-red-pen",
    {
      clips: ctx.v1Clips,
      fps: ctx.fps,
      fpsExact: ctx.fpsExact || ctx.fps,
      zoomScalePct: cameraConfig.zoomScalePct,
      transitionSec: cameraConfig.transitionSec,
      trackMode: cameraConfig.autoTrackMode,
    },
    { onProgress: (line) => onProgress(45, line), timeoutMs: 360000, signal }
  );
  if (signal?.aborted) throw createAbortError("Auto camera cancelled");

  if (res.moves.length === 0) {
    onProgress(100, "No zoom/pan regions detected.");
    return { clipsAnimated: 0 };
  }

  onProgress(75, `Writing crop-safe Hermite keyframes to ${res.moves.length} clip(s)...`);
  const applied = await applyXmlEditAndHotSwap(
    ctx,
    (doc) =>
      injectCameraMoves(doc, {
        sequenceId: ctx.sequenceId,
        frameTicks: BigInt(ctx.frameTicks),
        moves: res.moves,
        easeStyle: cameraConfig.defaultEase,
      }),
    undefined,
    `Auto Camera (${res.moves.length} clip${res.moves.length === 1 ? "" : "s"})`
  );

  onProgress(100, `Applied smooth camera animation to ${applied} clip(s).`);
  return { clipsAnimated: applied };
}

export function buildManualIoMoves(params: {
  ctx: Pick<ProjectContext, "v1Clips" | "inSec" | "outSec" | "fps" | "fpsExact" | "frameTicks" | "v1Transitions">;
  targetNormX: number;
  targetNormY: number;
  zoomScalePct: number;
  transitionSec: number;
  usePremiereAnchor?: boolean;
  panStops?: CameraPanStop[];
}): CameraClipMove[] {
  const { ctx, targetNormX, targetNormY, zoomScalePct, transitionSec, usePremiereAnchor } = params;
  if (ctx.inSec === null || ctx.outSec === null || ctx.outSec <= ctx.inSec) {
    throw new Error("Set valid In (I) and Out (O) points for the zoom range first.");
  }

  const fps = ctx.fpsExact || ctx.fps;
  const frameTicks = Number(ctx.frameTicks) || Math.round(254016000000 / fps);
  const inFrame = Math.round(ctx.inSec * fps);
  const outFrame = Math.round(ctx.outSec * fps);
  const rampFrames = Math.max(4, Math.round(transitionSec * fps));

  const transRanges = (ctx.v1Transitions || []).map((t) => ({
    startF: Math.round(t.startTicks / frameTicks),
    endF: Math.round(t.endTicks / frameTicks),
  }));

  const overlapping = ctx.v1Clips
    .map((clip) => {
      const cs = Math.round(clip.startSec * fps);
      const ce = Math.round(clip.endSec * fps);
      let ovStart = Math.max(cs, inFrame);
      let ovEnd = Math.min(ce, outFrame);
      // Respect V1 transitions near clip boundaries
      for (const tr of transRanges) {
        if (ovStart >= tr.startF && ovStart < tr.endF && ovStart === cs) {
          ovStart = Math.min(ovEnd - 6, tr.endF + 1);
        }
        if (ovEnd > tr.startF && ovEnd <= tr.endF && ovEnd === ce) {
          ovEnd = Math.max(ovStart + 6, tr.startF - 1);
        }
      }
      return { clip, cs, ce, ovStart, ovEnd };
    })
    .filter((o) => o.ovEnd - o.ovStart >= 6);

  if (overlapping.length === 0) {
    throw new Error("No V1 clip overlaps the selected In/Out range.");
  }

  const sortedStops = (params.panStops || [])
    .filter((s) => Number.isFinite(s.tlSec))
    .map((s) => ({
      frame: Math.round(s.tlSec * fps),
      target: {
        scale: s.scalePct && s.scalePct > 100 ? s.scalePct : zoomScalePct,
        targetViewportX: Math.max(0, Math.min(1, s.targetNormX)),
        targetViewportY: Math.max(0, Math.min(1, s.targetNormY)),
      },
    }))
    .sort((a, b) => a.frame - b.frame);

  const initialZoomTarget: Omit<CameraSegmentSpec, "tlFrame"> = usePremiereAnchor
    ? {
        scale: zoomScalePct,
        usePremiereAnchor: true,
      }
    : {
        scale: zoomScalePct,
        targetViewportX: targetNormX,
        targetViewportY: targetNormY,
      };

  const moves: CameraClipMove[] = [];
  let runningTarget: Omit<CameraSegmentSpec, "tlFrame"> = initialZoomTarget;

  for (let i = 0; i < overlapping.length; i++) {
    const { clip, cs, ce, ovStart, ovEnd } = overlapping[i];
    const isFirst = i === 0;
    const isLast = i === overlapping.length - 1;

    const segs: CameraSegmentSpec[] = [];
    const effRamp = Math.max(4, Math.min(rampFrames, Math.floor((ovEnd - ovStart) / (isFirst && isLast ? 3 : 2))));

    const appendPanStopsInWindow = (
      winStartFrame: number,
      winEndFrame: number,
      curTarget: Omit<CameraSegmentSpec, "tlFrame">
    ): Omit<CameraSegmentSpec, "tlFrame"> => {
      let cur = curTarget;
      let cursorF = winStartFrame;
      for (const st of sortedStops) {
        if (st.frame <= cursorF + 2 || st.frame >= winEndFrame - 4) continue;
        const panStart = st.frame;
        const panEnd = Math.min(winEndFrame - 2, panStart + Math.max(4, effRamp));
        if (panEnd <= panStart) continue;
        segs.push({ tlFrame: panStart, ...cur });
        segs.push({ tlFrame: panEnd, ...st.target });
        cur = st.target;
        cursorF = panEnd;
      }
      return cur;
    };

    if (isFirst && isLast) {
      // Single clip: emit ONLY [ovStart..ovEnd] zoom+pan envelope so multiple I/O zooms on the
      // same long clip merge cleanly without overwriting earlier zooms!
      const zoomInEnd = Math.min(ovEnd - effRamp - 1, ovStart + effRamp);
      const zoomOutStart = Math.max(zoomInEnd + 1, ovEnd - effRamp);
      segs.push({ tlFrame: ovStart, useClipBase: true });
      if (zoomInEnd > ovStart) {
        segs.push({ tlFrame: zoomInEnd, ...runningTarget });
      }
      runningTarget = appendPanStopsInWindow(zoomInEnd, zoomOutStart, runningTarget);
      if (zoomOutStart > (segs[segs.length - 1]?.tlFrame ?? zoomInEnd)) {
        segs.push({ tlFrame: zoomOutStart, ...runningTarget });
      }
      segs.push({ tlFrame: ovEnd, useClipBase: true });
    } else if (isFirst) {
      const zoomInEnd = Math.min(ce - 2, ovStart + effRamp);
      segs.push({ tlFrame: ovStart, useClipBase: true });
      if (zoomInEnd > ovStart) {
        segs.push({ tlFrame: zoomInEnd, ...runningTarget });
      }
      runningTarget = appendPanStopsInWindow(zoomInEnd, ce, runningTarget);
      if (ce > (segs[segs.length - 1]?.tlFrame ?? zoomInEnd)) {
        segs.push({ tlFrame: ce, ...runningTarget });
      }
    } else if (isLast) {
      const zoomOutStart = Math.max(ovStart + 2, ovEnd - effRamp);
      segs.push({ tlFrame: cs, ...runningTarget });
      runningTarget = appendPanStopsInWindow(cs, zoomOutStart, runningTarget);
      if (zoomOutStart > (segs[segs.length - 1]?.tlFrame ?? cs)) {
        segs.push({ tlFrame: zoomOutStart, ...runningTarget });
      }
      segs.push({ tlFrame: ovEnd, useClipBase: true });
    } else {
      segs.push({ tlFrame: cs, ...runningTarget });
      runningTarget = appendPanStopsInWindow(cs, ce, runningTarget);
      if (ce > (segs[segs.length - 1]?.tlFrame ?? cs)) {
        segs.push({ tlFrame: ce, ...runningTarget });
      }
    }

    if (segs.length >= 2) {
      moves.push({ clipIdx: clip.idx, segments: segs, mergeExisting: true });
    }
  }

  return moves;
}

export async function runManualIoCameraWorkflow(params: {
  ctx: ProjectContext;
  targetNormX: number;
  targetNormY: number;
  zoomScalePct: number;
  transitionSec: number;
  easeStyle: "smooth" | "snappy";
  usePremiereAnchor?: boolean;
  panStops?: CameraPanStop[];
  onProgress: (pct: number, msg: string) => void;
}): Promise<{ clipsAnimated: number }> {
  const {
    ctx,
    targetNormX,
    targetNormY,
    zoomScalePct,
    transitionSec,
    easeStyle,
    usePremiereAnchor,
    panStops,
    onProgress,
  } = params;
  const moves = buildManualIoMoves({
    ctx,
    targetNormX,
    targetNormY,
    zoomScalePct,
    transitionSec,
    usePremiereAnchor,
    panStops,
  });

  const stopCount = (panStops || []).length;
  onProgress(
    60,
    stopCount > 0
      ? `Keyframing smooth zoom (${zoomScalePct}%) + ${stopCount} pan slide(s)...`
      : usePremiereAnchor
        ? `Keyframing smooth punch-in (${zoomScalePct}%) to Premiere Anchor Point...`
        : `Keyframing smooth punch-in (${zoomScalePct}%) across ${moves.length} clip(s)...`
  );
  const applied = await applyXmlEditAndHotSwap(
    ctx,
    (doc) =>
      injectCameraMoves(doc, {
        sequenceId: ctx.sequenceId,
        frameTicks: BigInt(ctx.frameTicks),
        moves,
        easeStyle,
      }),
    ctx.inTicks || ctx.playheadTicks,
    stopCount > 0
      ? `Camera Zoom + ${stopCount} Pan (${zoomScalePct}%)`
      : usePremiereAnchor
        ? `Camera Zoom to Anchor (${zoomScalePct}%)`
        : `Camera Zoom (${zoomScalePct}%)`
  );
  onProgress(
    100,
    stopCount > 0
      ? `Applied smooth I/O zoom + ${stopCount} pan slide(s) on ${applied} clip(s).`
      : `Applied smooth I/O zoom on ${applied} clip(s).`
  );
  return { clipsAnimated: applied };
}

export async function runZoomedPanWorkflow(params: {
  ctx: ProjectContext;
  targetNormX: number;
  targetNormY: number;
  transitionSec: number;
  easeStyle: "smooth" | "snappy";
  usePremiereAnchor?: boolean;
  targetScalePct?: number;
  onProgress: (pct: number, msg: string) => void;
}): Promise<{ panScale: number }> {
  const {
    ctx,
    targetNormX,
    targetNormY,
    transitionSec,
    easeStyle,
    usePremiereAnchor,
    targetScalePct,
    onProgress,
  } = params;

  const ph = ctx.playheadSec;
  const clip = ctx.v1Clips.find((c) => ph >= c.startSec - 0.005 && ph <= c.endSec + 0.005);
  if (!clip) {
    throw new Error("Move the playhead onto a zoomed V1 clip to insert a smooth Slide / Pan.");
  }

  const fps = ctx.fpsExact || ctx.fps;
  const panStartTlFrame = Math.max(0, Math.round(ph * fps));

  onProgress(55, `Splicing smooth zoomed Slide / Pan at ${ph.toFixed(2)}s...`);
  const res = await applyXmlEditAndHotSwap(
    ctx,
    (doc) =>
      injectZoomedPanMove(doc, {
        sequenceId: ctx.sequenceId,
        clipIdx: clip.idx,
        frameTicks: BigInt(ctx.frameTicks),
        panStartTlFrame,
        transitionSec,
        targetViewportX: targetNormX,
        targetViewportY: targetNormY,
        usePremiereAnchor,
        targetScalePct,
        easeStyle,
      }),
    ctx.playheadTicks,
    `Zoomed Pan / Slide (${ph.toFixed(1)}s)`
  );

  onProgress(100, `Applied smooth zoomed Slide / Pan at ${ph.toFixed(2)}s (${res.panScale.toFixed(0)}%).`);
  return { panScale: res.panScale };
}

export async function runResetClipCameraWorkflow(ctx: ProjectContext): Promise<boolean> {
  const ph = ctx.playheadSec;
  const clip = ctx.v1Clips.find((c) => ph >= c.startSec && ph < c.endSec);
  if (!clip) {
    throw new Error("Move the playhead onto a V1 clip to reset its camera keyframes.");
  }
  return applyXmlEditAndHotSwap(
    ctx,
    (doc) => resetClipCamera(doc, ctx.sequenceId, clip.idx),
    undefined,
    "Reset Clip Camera"
  );
}

export async function runApplyFlowEasingWorkflow(params: {
  ctx: ProjectContext;
  curve: FlowCurveSpec;
  scope: FlowEaseScope;
  paramFilters?: EasingParamFilter[];
  onProgress: (pct: number, msg: string) => void;
}): Promise<{ updatedParams: number; updatedSegments: number; updatedClips: number }> {
  const { ctx, curve, scope, paramFilters, onProgress } = params;

  if (scope === "io" && (ctx.inSec === null || ctx.outSec === null || ctx.outSec <= ctx.inSec)) {
    throw new Error("Set valid In (I) and Out (O) points on the Premiere timeline first, or switch Scope to All Keyframes.");
  }

  onProgress(20, "Reading selected clip(s) & keyframed effects from Premiere Pro...");
  const scan = await callHostFn<SelectedClipsKeyframesResult>("getSelectedClipsKeyframes", ctx.sequenceId);
  if (!scan || !scan.ok || !Array.isArray(scan.clips) || scan.clips.length === 0) {
    throw new Error("Select a clip on the timeline (or place playhead on a V1 clip) with at least 2 keyframes first.");
  }

  const targetClips: RestyleClipTarget[] = scan.clips.map((c) => ({
    trackNum: c.trackNum,
    startTicks: c.startTicks,
    endTicks: c.endTicks,
  }));

  const curveName = curve.label || (curve.kind === "bezier" ? "Custom Bezier" : curve.kind);
  onProgress(60, `Applying ${curveName} easing across ${targetClips.length} clip(s)...`);

  const res = await applyXmlEditAndHotSwap(
    ctx,
    (doc) => {
      const out = applyEasingToClipKeyframes(doc, {
        sequenceId: ctx.sequenceId,
        targetClips,
        curve,
        scope,
        inTicks: ctx.inTicks,
        outTicks: ctx.outTicks,
        playheadTicks: ctx.playheadTicks,
        paramFilters,
      });
      if (out.updatedParams === 0 || out.updatedSegments === 0) {
        throw new Error(
          scope === "io"
            ? "No keyframe transitions found inside the In/Out range on the selected clip(s). Try 'All Keyframes'."
            : "No animated parameters with 2+ keyframes were found on the selected clip(s)."
        );
      }
      return out;
    },
    ctx.playheadTicks,
    `Flow Ease: ${curveName}`
  );

  onProgress(
    100,
    `Applied ${curveName} to ${res.updatedSegments} keyframe transition(s) across ${res.updatedParams} property(s).`
  );
  return res;
}

// =========================================================================
// 4. Auto Subtitle / Transcript Generation & Kinetic Subtitle Injection
// =========================================================================

export function formatSrtTimestamp(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const pad3 = (n: number) => String(n).padStart(3, "0");
  return `${pad2(h)}:${pad2(m)}:${pad2(s)},${pad3(ms)}`;
}

export function formatSubtitlesAsSrt(cues: SubtitleCue[]): string {
  const valid = cues.filter((c) => c.text.trim().length > 0 && c.endSec > c.startSec);
  return (
    valid
      .map(
        (c, idx) =>
          `${idx + 1}\n${formatSrtTimestamp(c.startSec)} --> ${formatSrtTimestamp(c.endSec)}\n${c.text.trim()}`
      )
      .join("\n\n") + (valid.length > 0 ? "\n" : "")
  );
}

export function formatSubtitlesAsPlainText(cues: SubtitleCue[]): string {
  const valid = cues.filter((c) => c.text.trim().length > 0);
  return valid
    .map((c) => {
      const m = Math.floor(Math.max(0, c.startSec) / 60);
      const s = (Math.max(0, c.startSec) % 60).toFixed(1).padStart(4, "0");
      return `[${String(m).padStart(2, "0")}:${s}] ${c.text.trim()}`;
    })
    .join("\n");
}

export function snapChunkCuesToVoicedSpans(params: {
  rawCues: Array<{ start_sec: number; end_sec: number; text: string }>;
  chunkStartSec: number;
  chunkDurSec: number;
  voicedSpans: TranscriptVoicedSpan[];
  minCueSec?: number;
}): Array<{ startSec: number; endSec: number; text: string }> {
  const { rawCues, chunkStartSec, chunkDurSec, voicedSpans } = params;
  const minCueSec = params.minCueSec ?? 0.12;
  const maxSnapSec = 0.24;

  const snapEdge = (val: number, edges: number[]): number => {
    let best = val;
    let bestDist = maxSnapSec + 1e-6;
    for (const e of edges) {
      const d = Math.abs(e - val);
      if (d < bestDist) {
        bestDist = d;
        best = e;
      }
    }
    return best;
  };

  const starts = voicedSpans.map((v) => v.local_start);
  const ends = voicedSpans.map((v) => v.local_end);
  const out: Array<{ startSec: number; endSec: number; text: string }> = [];

  for (const rc of rawCues) {
    const cleanText = rc.text.trim().replace(/\s+/g, " ");
    if (!cleanText) continue;
    let ls = Math.max(0, Math.min(chunkDurSec - minCueSec, rc.start_sec));
    let le = Math.max(ls + minCueSec, Math.min(chunkDurSec, rc.end_sec));
    if (starts.length > 0) {
      const snappedS = snapEdge(ls, starts);
      const snappedE = snapEdge(le, ends);
      if (snappedE - snappedS >= minCueSec) {
        ls = snappedS;
        le = snappedE;
      }
    }
    out.push({
      startSec: chunkStartSec + ls,
      endSec: chunkStartSec + le,
      text: cleanText,
    });
  }
  return out;
}

export function normalizeSubtitleCueList(cues: SubtitleCue[], frameTicks: bigint): SubtitleCue[] {
  const safeFrameTicks = frameTicks > 0n ? frameTicks : TICKS_PER_SEC / 30n;
  const tps = Number(TICKS_PER_SEC);
  const sorted = cues
    .map((c) => ({ ...c, text: c.text.trim().replace(/\s+/g, " ") }))
    .filter((c) => c.text.length > 0 && Number.isFinite(c.startSec) && Number.isFinite(c.endSec))
    .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);

  const out: SubtitleCue[] = [];
  let prevEndTicks = 0n;

  for (let i = 0; i < sorted.length; i++) {
    const c = sorted[i];
    let stTicks = secToFrameTicks(Math.max(0, c.startSec), safeFrameTicks);
    let enTicks = secToFrameTicks(Math.max(0, c.endSec), safeFrameTicks);
    if (out.length > 0 && stTicks < prevEndTicks) {
      stTicks = prevEndTicks;
    }
    if (enTicks <= stTicks) {
      enTicks = stTicks + safeFrameTicks * 2n;
    }
    prevEndTicks = enTicks;
    const cueStartSec = Number(stTicks) / tps;
    const cueEndSec = Number(enTicks) / tps;
    let normWords: SubtitleWordTiming[] | undefined;
    if (Array.isArray(c.words) && c.words.length > 0) {
      normWords = c.words.map((w) => {
        const wst = Math.max(cueStartSec, Math.min(cueEndSec, w.startSec));
        const wen = Math.max(wst, Math.min(cueEndSec, w.endSec));
        return { word: w.word, startSec: wst, endSec: wen };
      });
    }
    out.push({
      id: c.id || `cue_${i + 1}`,
      startSec: cueStartSec,
      endSec: cueEndSec,
      text: c.text,
      ...(normWords ? { words: normWords } : {}),
    });
  }
  return out;
}

export function rechunkSubtitleCues(cues: SubtitleCue[], maxWordsPerCue: number): SubtitleCue[] {
  const maxW = Math.max(1, Math.min(10, Math.round(maxWordsPerCue || 4)));
  const out: SubtitleCue[] = [];
  let seq = 0;

  for (const c of cues) {
    const clean = c.text.trim().replace(/\s+/g, " ");
    if (!clean || c.endSec <= c.startSec) continue;
    const words = clean.split(" ").filter(Boolean);
    if (words.length <= maxW) {
      out.push({ ...c, id: `cue_${++seq}`, text: clean });
      continue;
    }

    const hasNativeWords = Array.isArray(c.words) && c.words.length === words.length;
    const groups: number[][] = [];
    for (let i = 0; i < words.length; i += maxW) {
      const idxs: number[] = [];
      for (let j = i; j < Math.min(words.length, i + maxW); j++) idxs.push(j);
      groups.push(idxs);
    }
    // Avoid 1-word trailing orphan when maxW >= 3
    if (groups.length >= 2 && maxW >= 3) {
      const last = groups[groups.length - 1];
      const prev = groups[groups.length - 2];
      if (last.length === 1 && prev.length >= 3) {
        const moved = prev.pop()!;
        last.unshift(moved);
      }
    }

    if (hasNativeWords && c.words) {
      for (const idxs of groups) {
        const subWords = idxs.map((idx) => c.words![idx]);
        const st = subWords[0].startSec;
        const en = Math.max(st + 0.08, subWords[subWords.length - 1].endSec);
        out.push({
          id: `cue_${++seq}`,
          startSec: st,
          endSec: en,
          text: idxs.map((idx) => words[idx]).join(" "),
          words: subWords,
        });
      }
      continue;
    }

    const groupTexts = groups.map((idxs) => idxs.map((idx) => words[idx]).join(" "));
    const weights = groupTexts.map((g) => Math.max(2, g.length));
    const totalW = weights.reduce((a, b) => a + b, 0);
    const dur = c.endSec - c.startSec;
    let curT = c.startSec;
    for (let gIdx = 0; gIdx < groupTexts.length; gIdx++) {
      const nextT = gIdx === groupTexts.length - 1 ? c.endSec : curT + (dur * weights[gIdx]) / totalW;
      out.push({
        id: `cue_${++seq}`,
        startSec: curT,
        endSec: Math.max(curT + 0.08, nextT),
        text: groupTexts[gIdx],
      });
      curT = nextT;
    }
  }
  return out;
}

export async function runGenerateSubtitlesWorkflow(params: {
  ctx: ProjectContext;
  subtitleConfig: SubtitlePresetConfig;
  settings: KahamaticSettings;
  onProgress: (pct: number, msg: string) => void;
  signal?: AbortSignal;
}): Promise<{ cues: SubtitleCue[]; usedModel: string; chunkCount: number }> {
  const { ctx, subtitleConfig, settings, onProgress, signal } = params;
  if (signal?.aborted) throw createAbortError("Transcription cancelled");
  if (ctx.v1Clips.length === 0) {
    throw new Error("Active sequence V1 track has no video clips.");
  }
  if (!settings.geminiApiKey.trim()) {
    throw new Error("Gemini API Key is required for Auto Subtitle / Transcript generation. Add it in Settings.");
  }
  if (subtitleConfig.scope === "io" && (ctx.inSec === null || ctx.outSec === null || ctx.outSec <= ctx.inSec)) {
    throw new Error("Set valid In (I) and Out (O) points on the Premiere timeline first, or switch Scope to Full Timeline.");
  }

  const fs = nodeRequire<typeof import("node:fs")>("fs");
  const os = nodeRequire<typeof import("node:os")>("os");
  const path = nodeRequire<typeof import("node:path")>("path");
  const tmpWorkDir = path.join(os.tmpdir(), `kahamatic_sub_${Date.now()}`);
  fs.mkdirSync(tmpWorkDir, { recursive: true });

  try {
    onProgress(10, "Extracting timeline audio chunks via Apple Silicon vDSP engine...");
    const extracted = await spawnHelper<ExtractTranscriptChunksResult>(
      "export-transcript-chunks",
      {
        clips: ctx.v1Clips,
        scope: subtitleConfig.scope,
        inSec: ctx.inSec,
        outSec: ctx.outSec,
        targetChunkSec: 45,
        tempDir: tmpWorkDir,
      },
      { onProgress: (line) => onProgress(18, line), timeoutMs: 300000, signal }
    );
    if (signal?.aborted) throw createAbortError("Transcription cancelled");

    if (extracted.chunks.length === 0) {
      onProgress(100, "No audible speech detected in the selected range.");
      return { cues: [], usedModel: GEMINI_TRANSCRIBE_MODEL, chunkCount: 0 };
    }

    const rawTimelineCues: SubtitleCue[] = [];
    const failedChunks: string[] = [];
    let seqId = 0;

    for (let i = 0; i < extracted.chunks.length; i++) {
      if (signal?.aborted) throw createAbortError("Transcription cancelled");
      const ch = extracted.chunks[i];
      const basePct = 22 + Math.round((i / extracted.chunks.length) * 70);
      const startMin = Math.floor(ch.tl_start_sec / 60);
      const startSec = Math.floor(ch.tl_start_sec % 60);
      onProgress(
        basePct,
        `Transcribing chunk ${i + 1}/${extracted.chunks.length} (${String(startMin).padStart(2, "0")}:${String(startSec).padStart(2, "0")}) with ${GEMINI_TRANSCRIBE_MODEL}...`
      );
      try {
        const chunkCues = await transcribeAudioChunkWithGemini({
          apiKey: settings.geminiApiKey,
          m4aPath: ch.m4a_path,
          chunkDurSec: ch.dur_sec,
          language: subtitleConfig.language,
          maxWordsPerCue: subtitleConfig.maxWordsPerCue,
          voicedSpans: ch.voiced_spans || [],
          onStatus: (line) => onProgress(basePct, `Chunk ${i + 1}/${extracted.chunks.length}: ${line}`),
          signal,
        });

        const hasNativeWords = chunkCues.some((c) => Array.isArray(c.words) && c.words.length > 0);
        if (hasNativeWords) {
          for (const cc of chunkCues) {
            const st = ch.tl_start_sec + Math.max(0, Math.min(ch.dur_sec - 0.05, cc.start_sec));
            const en = ch.tl_start_sec + Math.max(cc.start_sec + 0.05, Math.min(ch.dur_sec, cc.end_sec));
            const tlWords: SubtitleWordTiming[] | undefined = cc.words?.map((w) => ({
              word: w.word,
              startSec: ch.tl_start_sec + Math.max(0, Math.min(ch.dur_sec - 0.04, w.start_sec)),
              endSec: ch.tl_start_sec + Math.max(w.start_sec + 0.04, Math.min(ch.dur_sec, w.end_sec)),
            }));
            rawTimelineCues.push({
              id: `cue_${++seqId}`,
              startSec: st,
              endSec: en,
              text: cc.text,
              ...(tlWords && tlWords.length > 0 ? { words: tlWords } : {}),
            });
          }
        } else {
          const snapped = snapChunkCuesToVoicedSpans({
            rawCues: chunkCues,
            chunkStartSec: ch.tl_start_sec,
            chunkDurSec: ch.dur_sec,
            voicedSpans: ch.voiced_spans || [],
          });
          for (const sc of snapped) {
            rawTimelineCues.push({
              id: `cue_${++seqId}`,
              startSec: sc.startSec,
              endSec: sc.endSec,
              text: sc.text,
            });
          }
        }
      } catch (err: any) {
        if (signal?.aborted || isAbortError(err)) {
          throw err;
        }
        const msg = String(err?.message || err);
        if (msg.includes("HTTP 401") || msg.includes("HTTP 403") || msg.includes("API_KEY_INVALID")) {
          throw err;
        }
        failedChunks.push(`chunk_${ch.chunk_idx}: ${msg}`);
      }
    }

    if (failedChunks.length > 0 && rawTimelineCues.length === 0) {
      throw new Error(`Subtitle transcription failed (${failedChunks[0]})`);
    }

    const normalized = normalizeSubtitleCueList(rawTimelineCues, BigInt(ctx.frameTicks));
    const warnNote = failedChunks.length > 0 ? ` (${failedChunks.length} chunk(s) skipped)` : "";
    onProgress(100, `Transcribed ${normalized.length} subtitle cue(s) via ${GEMINI_TRANSCRIBE_MODEL}${warnNote}.`);
    return {
      cues: normalized,
      usedModel: GEMINI_TRANSCRIBE_MODEL,
      chunkCount: extracted.chunks.length,
    };
  } finally {
    try {
      fs.rmSync(tmpWorkDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

export async function runInjectKineticSubtitlesWorkflow(params: {
  ctx: ProjectContext;
  cues: SubtitleCue[];
  subtitleConfig: SubtitlePresetConfig;
  onProgress: (pct: number, msg: string) => void;
}): Promise<{ layersInserted: number; tracksUsed: number[] }> {
  const { ctx, cues, subtitleConfig, onProgress } = params;
  const frameTicksBig = BigInt(ctx.frameTicks);
  const cleanCues = normalizeSubtitleCueList(cues, frameTicksBig);
  if (cleanCues.length === 0) {
    throw new Error("Generate or add at least 1 subtitle cue before applying to the timeline.");
  }

  const fs = nodeRequire<typeof import("node:fs")>("fs");
  const os = nodeRequire<typeof import("node:os")>("os");
  const path = nodeRequire<typeof import("node:path")>("path");

  let framePngPath: string | null = null;
  try {
    if (subtitleConfig.positionMode === "auto") {
      onProgress(18, "Capturing frame for collision-free subtitle placement...");
      try {
        const sampleSec = (cleanCues[0].startSec + cleanCues[0].endSec) / 2;
        const sampleTicks = secToFrameTicks(sampleSec, frameTicksBig).toString();
        const base = path.join(os.tmpdir(), `kahamatic_subframe_${Date.now()}`);
        const exported = await callHostFn<string>("exportFrameAtTicks", sampleTicks, base, ctx.sequenceId);
        if (exported && fs.existsSync(exported)) {
          framePngPath = exported;
        }
      } catch {
        framePngPath = null;
      }
    }

    onProgress(45, `Computing CoreText ${subtitleConfig.style} layout for ${cleanCues.length} subtitle cue(s)...`);
    const layout = await spawnHelper<{ words: AlignedWordBox[] }>(
      "layout-subtitle-cues",
      {
        cues: cleanCues,
        clips: subtitleConfig.displayMode === "word" ? ctx.v1Clips : [],
        fps: ctx.fps,
        fpsExact: ctx.fpsExact || ctx.fps,
        displayMode: subtitleConfig.displayMode,
        style: subtitleConfig.style,
        fontPostScript: subtitleConfig.fontPostScript,
        fontSize: subtitleConfig.fontSize,
        colorHex: subtitleConfig.colorHex,
        accentColorHex: subtitleConfig.accentColorHex,
        positionMode: subtitleConfig.positionMode,
        lineGap: subtitleConfig.lineGap,
        wordSpacingPx: subtitleConfig.wordSpacingPx,
        frameWidth: ctx.frameWidth,
        frameHeight: ctx.frameHeight,
        framePngPath,
      },
      { timeoutMs: 180000 }
    );

    const frameSec = Number(frameTicksBig) / Number(TICKS_PER_SEC);
    const safeWords = layout.words
      .map((w) => {
        const st = secToFrameTicks(Math.max(0, w.startSec), frameTicksBig);
        let en = secToFrameTicks(Math.max(0, w.endSec), frameTicksBig);
        if (en <= st) en = st + frameTicksBig;
        return {
          ...w,
          startSec: Number(st) / Number(TICKS_PER_SEC),
          endSec: Number(en) / Number(TICKS_PER_SEC),
        };
      })
      .filter((w) => w.word.trim().length > 0 && w.endSec - w.startSec >= frameSec * 0.5);

    if (safeWords.length === 0) {
      throw new Error("CoreText layout produced no valid subtitle layers.");
    }

    onProgress(76, `Injecting ${safeWords.length} animated kinetic subtitle layer(s) into Premiere Pro...`);
    const firstCueTicks = secToFrameTicks(cleanCues[0].startSec, frameTicksBig).toString();
    const res = await applyXmlEditAndHotSwap(
      ctx,
      (doc) =>
        injectKineticTextPhrase(doc, {
          sequenceId: ctx.sequenceId,
          frameWidth: ctx.frameWidth,
          frameHeight: ctx.frameHeight,
          frameTicks: frameTicksBig,
          style: subtitleConfig.style,
          fontPostScript: subtitleConfig.fontPostScript,
          defaultFontSize: subtitleConfig.fontSize,
          defaultColorHex: subtitleConfig.colorHex,
          words: safeWords,
        }),
      firstCueTicks,
      `Apply Kinetic Subtitles (${cleanCues.length} cues)`
    );

    onProgress(100, `Applied ${res.insertedCount} kinetic subtitle layer(s) on V${res.tracksUsed.join(",V")}.`);
    return { layersInserted: res.insertedCount, tracksUsed: res.tracksUsed };
  } finally {
    if (framePngPath) {
      try {
        fs.rmSync(framePngPath, { force: true });
      } catch {
        // ignore
      }
    }
  }
}

export function exportSubtitlesToProjectFolder(
  ctx: ProjectContext,
  cues: SubtitleCue[],
  format: "srt" | "txt"
): { filePath: string; fileName: string } {
  const fs = nodeRequire<typeof import("node:fs")>("fs");
  const path = nodeRequire<typeof import("node:path")>("path");
  const safeBase = (ctx.sequenceName || ctx.projectName || "subtitles")
    .replace(/\.prproj$/i, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "") || "subtitles";
  const fileName = format === "srt" ? `${safeBase}_subtitles.srt` : `${safeBase}_transcript.txt`;
  const filePath = path.join(ctx.projectDir, fileName);
  const content = format === "srt" ? formatSubtitlesAsSrt(cues) : formatSubtitlesAsPlainText(cues);
  fs.writeFileSync(filePath, content, "utf8");
  return { filePath, fileName };
}

export async function runRestyleTimelineTextWorkflow(params: {
  ctx: ProjectContext;
  scope: "all" | "selected";
  fontPostScript?: string;
  fontSize?: number;
  colorHex?: string;
  onProgress: (pct: number, msg: string) => void;
}): Promise<{ updatedCount: number; skippedCount: number }> {
  const { ctx, scope, fontPostScript, fontSize, colorHex, onProgress } = params;
  if (!fontPostScript && fontSize === undefined && !colorHex) {
    throw new Error("Select at least one property (Font, Size, or Color) to restyle.");
  }

  let targetClips: RestyleClipTarget[] | undefined;
  if (scope === "selected") {
    onProgress(20, "Reading selected graphic clip(s) on timeline...");
    const selected = await callHostFn<RestyleClipTarget[]>("getSelectedVideoClips", ctx.sequenceId);
    if (!Array.isArray(selected) || selected.length === 0) {
      throw new Error("Select 1 or more text/subtitle clips on V2+ in Premiere Pro first, or choose 'All Text Clips'.");
    }
    targetClips = selected;
  }

  const propLabels: string[] = [];
  if (fontPostScript) propLabels.push("Font");
  if (fontSize !== undefined) propLabels.push("Size");
  if (colorHex) propLabels.push("Color");

  onProgress(60, scope === "selected" ? `Restyling ${targetClips!.length} selected graphic clip(s)...` : "Restyling all timeline text graphics...");
  const res = await applyXmlEditAndHotSwap(
    ctx,
    (doc) => {
      const out = restyleExistingTextClips(doc, {
        sequenceId: ctx.sequenceId,
        targetClips,
        fontPostScript,
        fontSize,
        colorHex,
      });
      if (out.updatedCount === 0) {
        throw new Error("No editable text graphics were found matching your selection.");
      }
      return out;
    },
    undefined,
    `Restyle ${scope === "selected" ? "Selected" : "All"} Text (${propLabels.join("/")})`
  );

  onProgress(100, `Updated style on ${res.updatedCount} text graphic(s).`);
  return res;
}

export async function runClearTimelineTextWorkflow(params: {
  ctx: ProjectContext;
  scope: "all" | "selected";
  onProgress: (pct: number, msg: string) => void;
}): Promise<{ removedCount: number; tracksTouched: number[] }> {
  const { ctx, scope, onProgress } = params;
  let targetClips: RestyleClipTarget[] | undefined;
  if (scope === "selected") {
    onProgress(20, "Reading selected text graphic clip(s) on timeline...");
    const selected = await callHostFn<RestyleClipTarget[]>("getSelectedVideoClips", ctx.sequenceId);
    if (!Array.isArray(selected) || selected.length === 0) {
      throw new Error("Select 1 or more text/subtitle clips on V2+ in Premiere Pro first, or choose Clear All.");
    }
    targetClips = selected;
  }

  onProgress(60, scope === "selected" ? "Removing selected text clip(s) from timeline..." : "Removing all subtitle/text graphics from V2+...");
  const res = await applyXmlEditAndHotSwap(
    ctx,
    (doc) => {
      const out = removeExistingTextClips(doc, {
        sequenceId: ctx.sequenceId,
        targetClips,
      });
      if (out.removedCount === 0) {
        throw new Error("No text/subtitle graphic clips were found on V2+ to remove.");
      }
      return out;
    },
    undefined,
    scope === "selected" ? "Remove Selected Text Clips" : "Clear All Subtitles / Text"
  );

  onProgress(
    100,
    `Removed ${res.removedCount} text graphic(s) from V${res.tracksTouched.join(",V")}. (Click Undo to restore)`
  );
  return res;
}
