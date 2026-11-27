export type KineticStyle = "clean-rise" | "pop-bounce" | "kinetic-stack" | "slide-whip";
export type TextChunkMode = "word" | "chunk" | "card";
export type SubtitleDisplayMode = "cue" | "word";
export type SubtitleLanguage = "bn" | "en" | "banglish" | "auto";
export type SubtitleScope = "full" | "io";
export type GridPosition = "auto" | "TL" | "TC" | "TR" | "ML" | "MC" | "MR" | "BL" | "BC" | "BR";
export type CutMode = "ai" | "silence";
export type LanguageHint = "bn" | "en" | "auto";
export type PacingPreset = "natural" | "tight" | "custom";
export type AutoTrackMode = "red-pen" | "motion";
export type EaseStyle = "smooth" | "snappy";
export type CameraFocusSource = "anchor" | "pad";
export type EaseDirection = "in" | "out" | "inout";
export type FlowEaseScope = "all" | "io" | "playhead";

export interface FlowCurveSpec {
  kind: "linear" | "bezier" | "hold" | "bounce" | "elastic";
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  direction?: EaseDirection;
  label?: string;
}

export interface ClipKeyframedParamInfo {
  componentMatchName: string;
  componentName: string;
  paramName: string;
  paramIndex: number;
  keyframeCount: number;
}

export interface SelectedClipKeyframesInfo {
  trackNum: number;
  startTicks: string;
  endTicks: string;
  name: string;
  params: ClipKeyframedParamInfo[];
}

export interface SelectedClipsKeyframesResult {
  ok: boolean;
  usedPlayheadFallback: boolean;
  clips: SelectedClipKeyframesInfo[];
}

export interface FontOption {
  postScript: string;
  displayName: string;
  isBangla?: boolean;
}

export interface CutPresetConfig {
  mode: CutMode;
  language: LanguageHint;
  pacing: PacingPreset;
  thresholdDb: number;
  minPauseSec: number;
  padSec: number;
  colorizeClips: boolean;
}

export interface TextPresetConfig {
  style: KineticStyle;
  chunkMode?: TextChunkMode;
  fontPostScript: string;
  fontSize: number;
  colorHex: string;
  positionMode: GridPosition;
  lineGap: number;
  wordSpacingPx: number;
}

export interface CameraPresetConfig {
  zoomScalePct: number;
  transitionSec: number;
  autoTrackMode: AutoTrackMode;
  defaultEase: EaseStyle;
  focusSource?: CameraFocusSource;
}

export interface SubtitlePresetConfig {
  language: SubtitleLanguage;
  scope: SubtitleScope;
  maxWordsPerCue: number;
  displayMode: SubtitleDisplayMode;
  style: KineticStyle;
  fontPostScript: string;
  fontSize: number;
  colorHex: string;
  accentColorHex: string;
  positionMode: GridPosition;
  lineGap: number;
  wordSpacingPx: number;
}

export interface PresetProfile {
  id: string;
  name: string;
  isBuiltIn: boolean;
  cut: CutPresetConfig;
  text: TextPresetConfig;
  camera: CameraPresetConfig;
  subtitle?: SubtitlePresetConfig;
}

export interface KahamaticSettings {
  geminiApiKey: string;
  geminiModel: string;
  githubRepo: string;
  githubToken: string;
  activePresetId: string;
  customPresets: PresetProfile[];
}

export interface V1ClipInfo {
  idx: number;
  name: string;
  mediaPath: string;
  startTicks: string;
  endTicks: string;
  inTicks: string;
  outTicks: string;
  startSec: number;
  endSec: number;
  inSec: number;
  outSec: number;
}

export interface TransitionSpan {
  startTicks: number;
  endTicks: number;
  name?: string;
}

export interface ActiveAnchorInfo {
  x: number;
  y: number;
  posX: number;
  posY: number;
  scale: number;
  baseScale?: number;
  isTimeVarying?: boolean;
}

export interface CameraPanStop {
  id: string;
  tlSec: number;
  targetNormX: number;
  targetNormY: number;
  scalePct?: number;
}

export interface ProjectContext {
  ok: boolean;
  error?: string;
  projectPath: string;
  projectName: string;
  projectDir: string;
  sequenceId: string;
  sequenceName: string;
  frameWidth: number;
  frameHeight: number;
  fps: number;
  fpsExact?: number;
  isDropFrame?: boolean;
  frameTicks: string;
  seqEndTicks: string;
  inTicks: string | null;
  outTicks: string | null;
  inSec: number | null;
  outSec: number | null;
  playheadTicks: string;
  playheadSec: number;
  videoTrackCount: number;
  audioTrackCount: number;
  v1ClipCount?: number;
  v1Clips: V1ClipInfo[];
  v1Transitions?: TransitionSpan[];
  activeAnchor?: ActiveAnchorInfo | null;
}

export interface AudioPackManifestItem {
  seg_id: string;
  file_idx: number;
  src_start: number;
  src_end: number;
  tl_start: number;
  tl_end: number;
  dur: number;
  rms: number;
  peak_rms: number;
  micros: Array<{
    micro_idx: number;
    src_t: number;
    tl_t: number;
    gap_dur: number;
  }>;
}

export interface Phase1AnalyzeResult {
  fps: number;
  sequenceTotalFrames: number;
  silences: Array<{
    tl_start_frame: number;
    tl_end_frame: number;
    tl_start_sec: number;
    tl_end_sec: number;
    dur_sec: number;
  }>;
  segments: AudioPackManifestItem[];
  packs: Array<{
    pack_idx: number;
    m4a_path: string;
    dur_sec: number;
    segments: AudioPackManifestItem[];
  }>;
}

export interface Phase1CutPlanItem {
  seq_clip_idx: number;
  start_frame: number;
  end_frame: number;
  category: "KEEP" | "SILENCE" | "BAD_TAKE";
  clip_label: string;
  reason?: string;
}

export interface Phase1CutPlan {
  sequenceId: string;
  fps: number;
  fpsExact?: number;
  isDropFrame?: boolean;
  razor_frames: number[];
  clips: Phase1CutPlanItem[];
}

export interface AlignedWordBox {
  word: string;
  startSec: number;
  endSec: number;
  posX: number;
  posY: number;
  centerX?: number;
  centerY?: number;
  lineIdx?: number;
  fontSize?: number;
  colorHex?: string;
  widthPx: number;
  heightPx: number;
}

export interface CameraSegmentSpec {
  tlFrame: number;
  useClipBase?: boolean;
  usePremiereAnchor?: boolean;
  scale?: number;
  posX?: number;
  posY?: number;
  targetViewportX?: number;
  targetViewportY?: number;
  targetSrcX?: number;
  targetSrcY?: number;
}

export interface CameraClipMove {
  clipIdx: number;
  segments: CameraSegmentSpec[];
  mergeExisting?: boolean;
}

export interface SubtitleWordTiming {
  word: string;
  startSec: number;
  endSec: number;
}

export interface SubtitleCue {
  id: string;
  startSec: number;
  endSec: number;
  text: string;
  words?: SubtitleWordTiming[];
}

export interface HistoryEntrySummary {
  id: string;
  label: string;
  createdAt: string;
}

export interface ProjectHistoryStatus {
  canUndo: boolean;
  canRedo: boolean;
  undoCount: number;
  redoCount: number;
  nextUndoLabel: string | null;
  nextRedoLabel: string | null;
  undoEntries: HistoryEntrySummary[];
}

export interface TranscriptVoicedSpan {
  local_start: number;
  local_end: number;
}

export interface TranscriptChunkOut {
  chunk_idx: number;
  m4a_path: string;
  tl_start_sec: number;
  tl_end_sec: number;
  dur_sec: number;
  voiced_spans: TranscriptVoicedSpan[];
}

export interface ExtractTranscriptChunksResult {
  chunks: TranscriptChunkOut[];
  scope_start_sec: number;
  scope_end_sec: number;
}
