import { z } from "zod";
import { isCepEnvironment, nodeRequire } from "./cep-node";
import type { KahamaticSettings, PresetProfile, SubtitlePresetConfig } from "./types";

export const DEFAULT_SUBTITLE_CONFIG: SubtitlePresetConfig = {
  language: "bn",
  scope: "full",
  maxWordsPerCue: 4,
  displayMode: "cue",
  style: "clean-rise",
  fontPostScript: "BanglaMN-Bold",
  fontSize: 68,
  colorHex: "#F4AD00",
  accentColorHex: "#FFFFFF",
  positionMode: "BC",
  lineGap: 1.22,
  wordSpacingPx: 18,
};

export const BUILT_IN_PRESETS: PresetProfile[] = [
  {
    id: "bullet-crash-course",
    name: "Bullet Crash Course (16:9)",
    isBuiltIn: true,
    cut: {
      mode: "ai",
      language: "bn",
      pacing: "natural",
      thresholdDb: -38,
      minPauseSec: 0.42,
      padSec: 0.08,
      colorizeClips: true,
    },
    text: {
      style: "clean-rise",
      chunkMode: "word",
      fontPostScript: "BanglaMN-Bold",
      fontSize: 80,
      colorHex: "#F4AD00",
      positionMode: "auto",
      lineGap: 1.25,
      wordSpacingPx: 20,
    },
    camera: {
      zoomScalePct: 145,
      transitionSec: 0.433,
      autoTrackMode: "red-pen",
      defaultEase: "smooth",
      focusSource: "anchor",
    },
    subtitle: {
      ...DEFAULT_SUBTITLE_CONFIG,
    },
  },
  {
    id: "reels-shorts-kinetic",
    name: "Reels / Shorts Kinetic (9:16)",
    isBuiltIn: true,
    cut: {
      mode: "ai",
      language: "auto",
      pacing: "tight",
      thresholdDb: -35,
      minPauseSec: 0.25,
      padSec: 0.05,
      colorizeClips: true,
    },
    text: {
      style: "pop-bounce",
      chunkMode: "word",
      fontPostScript: "BanglaMN-Bold",
      fontSize: 88,
      colorHex: "#FACC15",
      positionMode: "BC",
      lineGap: 1.22,
      wordSpacingPx: 22,
    },
    camera: {
      zoomScalePct: 122,
      transitionSec: 0.3,
      autoTrackMode: "motion",
      defaultEase: "snappy",
      focusSource: "anchor",
    },
    subtitle: {
      ...DEFAULT_SUBTITLE_CONFIG,
      language: "auto",
      maxWordsPerCue: 3,
      displayMode: "word",
      style: "pop-bounce",
      fontSize: 82,
      colorHex: "#FACC15",
      accentColorHex: "#FFFFFF",
      positionMode: "BC",
    },
  },
  {
    id: "talking-head-clean",
    name: "Talking Head Clean (YouTube)",
    isBuiltIn: true,
    cut: {
      mode: "silence",
      language: "auto",
      pacing: "natural",
      thresholdDb: -38,
      minPauseSec: 0.45,
      padSec: 0.09,
      colorizeClips: true,
    },
    text: {
      style: "slide-whip",
      chunkMode: "chunk",
      fontPostScript: "Helvetica-Bold",
      fontSize: 72,
      colorHex: "#F59E0B",
      positionMode: "BL",
      lineGap: 1.2,
      wordSpacingPx: 18,
    },
    camera: {
      zoomScalePct: 118,
      transitionSec: 0.4,
      autoTrackMode: "motion",
      defaultEase: "smooth",
      focusSource: "anchor",
    },
    subtitle: {
      ...DEFAULT_SUBTITLE_CONFIG,
      language: "en",
      maxWordsPerCue: 5,
      displayMode: "cue",
      style: "slide-whip",
      fontPostScript: "Helvetica-Bold",
      fontSize: 64,
      colorHex: "#FFFFFF",
      accentColorHex: "#F59E0B",
      positionMode: "BC",
    },
  },
];

export const CutPresetSchema = z.object({
  mode: z.enum(["ai", "silence"]).catch("ai"),
  language: z.enum(["bn", "en", "auto"]).catch("bn"),
  pacing: z.enum(["natural", "tight", "custom"]).catch("natural"),
  thresholdDb: z.number().finite().min(-60).max(-10).catch(-38),
  minPauseSec: z.number().finite().min(0.1).max(2.0).catch(0.42),
  padSec: z.number().finite().min(0).max(0.5).catch(0.08),
  colorizeClips: z.boolean().catch(true),
});

export const TextPresetSchema = z.object({
  style: z.enum(["clean-rise", "pop-bounce", "kinetic-stack", "slide-whip"]).catch("clean-rise"),
  chunkMode: z.enum(["word", "chunk", "card"]).optional(),
  fontPostScript: z.string().min(1).catch("BanglaMN-Bold"),
  fontSize: z.number().finite().min(12).max(240).catch(80),
  colorHex: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .catch("#F4AD00"),
  positionMode: z.enum(["auto", "TL", "TC", "TR", "ML", "MC", "MR", "BL", "BC", "BR"]).catch("auto"),
  lineGap: z.number().finite().min(0.8).max(2.5).catch(1.25),
  wordSpacingPx: z.number().finite().min(0).max(120).catch(20),
});

export const CameraPresetSchema = z.object({
  zoomScalePct: z.number().finite().min(100).max(300).catch(145),
  transitionSec: z.number().finite().min(0.1).max(2.0).catch(0.433),
  autoTrackMode: z.enum(["red-pen", "motion"]).catch("red-pen"),
  defaultEase: z.enum(["smooth", "snappy"]).catch("smooth"),
  focusSource: z.enum(["anchor", "pad"]).optional(),
});

export const SubtitlePresetSchema = z.object({
  language: z.enum(["bn", "en", "banglish", "auto"]).catch("bn"),
  scope: z.enum(["full", "io"]).catch("full"),
  maxWordsPerCue: z.number().int().min(1).max(10).catch(4),
  displayMode: z.enum(["cue", "word"]).catch("cue"),
  style: z.enum(["clean-rise", "pop-bounce", "kinetic-stack", "slide-whip"]).catch("clean-rise"),
  fontPostScript: z.string().min(1).catch("BanglaMN-Bold"),
  fontSize: z.number().finite().min(16).max(220).catch(68),
  colorHex: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .catch("#F4AD00"),
  accentColorHex: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .catch("#FFFFFF"),
  positionMode: z.enum(["auto", "TL", "TC", "TR", "ML", "MC", "MR", "BL", "BC", "BR"]).catch("BC"),
  lineGap: z.number().finite().min(0.8).max(2.5).catch(1.22),
  wordSpacingPx: z.number().finite().min(0).max(120).catch(18),
});

export const PresetProfileSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  isBuiltIn: z.boolean().catch(false),
  cut: CutPresetSchema.catch(BUILT_IN_PRESETS[0].cut),
  text: TextPresetSchema.catch(BUILT_IN_PRESETS[0].text),
  camera: CameraPresetSchema.catch(BUILT_IN_PRESETS[0].camera),
  subtitle: SubtitlePresetSchema.catch(DEFAULT_SUBTITLE_CONFIG),
});

export const SettingsSchema = z.object({
  geminiApiKey: z.string().catch(""),
  geminiModel: z.string().catch("gemini-3.5-transcribe"),
  githubRepo: z.string().catch(""),
  githubToken: z.string().catch(""),
  activePresetId: z.string().catch(BUILT_IN_PRESETS[0].id),
  customPresets: z.array(PresetProfileSchema).catch([]),
});

export function normalizeGeminiModel(_model?: string): string {
  // KahamaticPRO exclusively uses Gemini 3.5 Transcribe for speech-to-text subtitles
  return "gemini-3.5-transcribe";
}

export const DEFAULT_SETTINGS: KahamaticSettings = {
  geminiApiKey: "",
  geminiModel: "gemini-3.5-transcribe",
  githubRepo: "",
  githubToken: "",
  activePresetId: BUILT_IN_PRESETS[0].id,
  customPresets: [],
};

const STORAGE_KEY = "kahamatic_pro_settings_v1";

export function sanitizeSettings(raw: unknown): KahamaticSettings {
  if (!raw || typeof raw !== "object") {
    return structuredClone(DEFAULT_SETTINGS);
  }
  const obj = raw as Record<string, unknown>;
  const rawCustoms = Array.isArray(obj.customPresets) ? obj.customPresets : [];
  const validCustoms: PresetProfile[] = [];
  for (const item of rawCustoms) {
    const parsedPreset = PresetProfileSchema.safeParse(item);
    if (parsedPreset.success) {
      validCustoms.push(parsedPreset.data);
    }
  }
  const parsed = SettingsSchema.safeParse({
    ...DEFAULT_SETTINGS,
    ...obj,
    geminiModel: normalizeGeminiModel(typeof obj.geminiModel === "string" ? obj.geminiModel : ""),
    customPresets: validCustoms,
  });
  if (parsed.success) {
    return {
      ...parsed.data,
      geminiModel: normalizeGeminiModel(parsed.data.geminiModel),
    };
  }
  return structuredClone(DEFAULT_SETTINGS);
}

export function getSettingsFilePath(): string {
  const os = nodeRequire<typeof import("node:os")>("os");
  const path = nodeRequire<typeof import("node:path")>("path");
  return path.join(os.homedir(), ".kahamatic-pro", "settings.json");
}

export function loadSettings(): KahamaticSettings {
  if (isCepEnvironment()) {
    try {
      const fs = nodeRequire<typeof import("node:fs")>("fs");
      const filePath = getSettingsFilePath();
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        return sanitizeSettings(parsed);
      }
    } catch {
      // fall through
    }
  } else if (typeof localStorage !== "undefined") {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        return sanitizeSettings(JSON.parse(raw));
      }
    } catch {
      // ignore
    }
  }
  return structuredClone(DEFAULT_SETTINGS);
}

export function saveSettings(settings: KahamaticSettings): void {
  const clean = sanitizeSettings(settings);
  if (isCepEnvironment()) {
    const fs = nodeRequire<typeof import("node:fs")>("fs");
    const path = nodeRequire<typeof import("node:path")>("path");
    const filePath = getSettingsFilePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(clean, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, filePath);
    return;
  }
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
  }
}

export function getAllPresets(settings: KahamaticSettings): PresetProfile[] {
  return [...BUILT_IN_PRESETS, ...settings.customPresets];
}

export function resolveActivePreset(settings: KahamaticSettings): PresetProfile {
  const all = getAllPresets(settings);
  return all.find((p) => p.id === settings.activePresetId) || all[0];
}
