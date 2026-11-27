import { z } from "zod";
import { createAbortError, isAbortError, nodeRequire } from "./cep-node";
import type {
  AudioPackManifestItem,
  LanguageHint,
  SubtitleLanguage,
  TranscriptVoicedSpan,
} from "./types";

export const GEMINI_TRANSCRIBE_MODEL = "gemini-3.5-transcribe";

export interface GeminiSegmentDecision {
  seg_id: string;
  decision: "KEEP" | "BAD_TAKE" | "SPLIT";
  split_micro_idx?: number;
  reason?: string;
}

export interface GeminiTimedWord {
  word: string;
  start_sec: number;
  end_sec: number;
}

export interface GeminiTranscriptCue {
  start_sec: number;
  end_sec: number;
  text: string;
  words?: GeminiTimedWord[];
}

const GeminiTranscriptCueSchema = z.object({
  start_sec: z.number().finite().nonnegative(),
  end_sec: z.number().finite().nonnegative(),
  text: z.string(),
});

const GeminiTranscriptPayloadSchema = z.object({
  cues: z.array(GeminiTranscriptCueSchema),
});

const GeminiDecisionItemSchema = z.object({
  seg_id: z.string().min(1),
  decision: z.enum(["KEEP", "BAD_TAKE", "SPLIT"]).catch("KEEP"),
  split_micro_idx: z.number().int().nonnegative().nullable().optional(),
  reason: z.string().nullable().optional(),
});

const GeminiDecisionsPayloadSchema = z.object({
  decisions: z.array(GeminiDecisionItemSchema),
});

const GEMINI_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    decisions: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          seg_id: { type: "STRING" },
          decision: { type: "STRING", enum: ["KEEP", "BAD_TAKE", "SPLIT"] },
          split_micro_idx: { type: "INTEGER" },
          reason: { type: "STRING" },
        },
        required: ["seg_id", "decision"],
      },
    },
  },
  required: ["decisions"],
};

export function extractGeminiText(resp: any): string {
  const parts = resp?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts) || parts.length === 0) return "";
  const answer = parts
    .filter((p: any) => !p?.thought && typeof p?.text === "string")
    .map((p: any) => p.text)
    .join("");
  if (answer.trim()) return answer.trim();
  const transcriptionTexts = parts
    .map((p: any) => p?.audioTranscription?.text)
    .filter((t: any): t is string => typeof t === "string" && t.trim().length > 0)
    .join(" ");
  if (transcriptionTexts.trim()) return transcriptionTexts.trim();
  const fallback = parts
    .filter((p: any) => typeof p?.text === "string")
    .map((p: any) => p.text)
    .join("");
  return fallback.trim();
}

function stripJsonFence(raw: string): string {
  const t = raw.trim();
  const m = t.match(/^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i);
  return m ? m[1].trim() : t;
}

export function parseGeminiDecisionsJson(rawText: string): GeminiSegmentDecision[] {
  const clean = stripJsonFence(rawText || "{}");
  if (!clean) {
    throw new Error("Empty Gemini decision payload");
  }
  const rawParsed = JSON.parse(clean);
  const validated = GeminiDecisionsPayloadSchema.safeParse(rawParsed);
  if (!validated.success) {
    throw new Error(`Invalid Gemini decisions schema: ${validated.error.issues[0]?.message || "unknown schema error"}`);
  }
  return validated.data.decisions.map((d) => ({
    seg_id: d.seg_id,
    decision: d.decision,
    split_micro_idx: typeof d.split_micro_idx === "number" ? d.split_micro_idx : undefined,
    reason: typeof d.reason === "string" ? d.reason : "",
  }));
}

export function parseProtobufSeconds(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const m = trimmed.match(/^(-?\d+(?:\.\d+)?)s?$/i);
    if (m) {
      const v = parseFloat(m[1]);
      if (Number.isFinite(v)) return v;
    }
  }
  return null;
}

export function buildLanguageCodesForTranscribe(language: SubtitleLanguage): string[] | undefined {
  if (language === "bn") {
    return ["bn-BD", "en-US"];
  }
  if (language === "en") {
    return ["en-US"];
  }
  // Auto-detect across 85+ supported locales (with seamless code-switching)
  return undefined;
}

export function groupTimedWordsIntoCues(
  rawWords: GeminiTimedWord[],
  chunkDurSec: number,
  maxWordsPerCue: number
): GeminiTranscriptCue[] {
  const maxW = Math.max(1, Math.min(10, Math.round(maxWordsPerCue || 4)));
  const maxDur = Math.max(0.1, Number.isFinite(chunkDurSec) ? chunkDurSec : 600);
  const cleaned: GeminiTimedWord[] = [];

  for (const w of rawWords) {
    const token = String(w.word || "").trim().replace(/\s+/g, " ");
    if (!token) continue;
    let st = Math.max(0, Math.min(maxDur - 0.04, w.start_sec));
    let en = Math.max(st + 0.04, Math.min(maxDur, w.end_sec));
    if (cleaned.length > 0 && st < cleaned[cleaned.length - 1].start_sec) {
      st = cleaned[cleaned.length - 1].start_sec;
      if (en <= st) en = Math.min(maxDur, st + 0.05);
    }
    cleaned.push({ word: token, start_sec: st, end_sec: en });
  }

  if (cleaned.length === 0) return [];

  const PAUSE_SPLIT_SEC = 0.42;
  const HARD_PUNCT_RE = /[।?!]$/;
  const SOFT_PUNCT_RE = /[,;:]$/;

  const groups: GeminiTimedWord[][] = [];
  let cur: GeminiTimedWord[] = [];

  for (let i = 0; i < cleaned.length; i++) {
    const w = cleaned[i];
    if (cur.length > 0) {
      const prev = cur[cur.length - 1];
      const gap = w.start_sec - prev.end_sec;
      const hitHardPunct = HARD_PUNCT_RE.test(prev.word);
      const hitSoftPunct = SOFT_PUNCT_RE.test(prev.word) && cur.length >= Math.max(2, Math.floor(maxW / 2));
      if (cur.length >= maxW || gap >= PAUSE_SPLIT_SEC || hitHardPunct || hitSoftPunct) {
        groups.push(cur);
        cur = [];
      }
    }
    cur.push(w);
  }
  if (cur.length > 0) {
    groups.push(cur);
  }

  // Balance trailing 1-word orphan when maxW >= 3 and there is no hard pause or sentence stop
  if (maxW >= 3 && groups.length >= 2) {
    for (let g = 1; g < groups.length; g++) {
      if (groups[g].length === 1 && groups[g - 1].length >= 3) {
        const prevLast = groups[g - 1][groups[g - 1].length - 1];
        const orphan = groups[g][0];
        const gap = orphan.start_sec - prevLast.end_sec;
        if (gap < 0.35 && !HARD_PUNCT_RE.test(prevLast.word) && !SOFT_PUNCT_RE.test(prevLast.word)) {
          const moved = groups[g - 1].pop()!;
          groups[g].unshift(moved);
        }
      }
    }
  }

  return groups
    .filter((g) => g.length > 0)
    .map((g) => ({
      start_sec: g[0].start_sec,
      end_sec: Math.max(g[0].start_sec + 0.08, g[g.length - 1].end_sec),
      text: g.map((w) => w.word).join(" "),
      words: g,
    }));
}

export function alignTranscriptTextToVoicedSpans(
  transcriptText: string,
  chunkDurSec: number,
  maxWordsPerCue: number,
  voicedSpans?: TranscriptVoicedSpan[]
): GeminiTranscriptCue[] {
  const clean = (transcriptText || "").trim().replace(/\s+/g, " ");
  if (!clean) return [];
  const tokens = clean.split(" ").filter(Boolean);
  if (tokens.length === 0) return [];

  const safeDur = Math.max(0.2, Number.isFinite(chunkDurSec) ? chunkDurSec : 1);
  const validSpans = (voicedSpans || [])
    .map((s) => ({
      start: Math.max(0, Math.min(safeDur, s.local_start)),
      end: Math.max(0, Math.min(safeDur, s.local_end)),
    }))
    .filter((s) => s.end - s.start >= 0.04)
    .sort((a, b) => a.start - b.start);

  const spans = validSpans.length > 0 ? validSpans : [{ start: 0, end: safeDur }];
  const totalVoicedSec = spans.reduce((acc, s) => acc + (s.end - s.start), 0);
  if (totalVoicedSec <= 0.01) return [];

  const mapVoicedOffsetToSec = (voicedOffset: number): number => {
    let rem = Math.max(0, Math.min(totalVoicedSec, voicedOffset));
    for (let i = 0; i < spans.length; i++) {
      const spanDur = spans[i].end - spans[i].start;
      if (rem <= spanDur + 1e-6 || i === spans.length - 1) {
        return Math.min(spans[i].end, spans[i].start + Math.min(rem, spanDur));
      }
      rem -= spanDur;
    }
    return spans[spans.length - 1].end;
  };

  const weights = tokens.map((t) => Math.max(2, t.length));
  const totalW = weights.reduce((a, b) => a + b, 0);
  let accW = 0;
  const timedWords: GeminiTimedWord[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const startOff = (accW / totalW) * totalVoicedSec;
    accW += weights[i];
    const endOff = (accW / totalW) * totalVoicedSec;
    const st = mapVoicedOffsetToSec(startOff);
    const en = Math.max(st + 0.05, mapVoicedOffsetToSec(endOff));
    timedWords.push({ word: tokens[i], start_sec: st, end_sec: en });
  }

  return groupTimedWordsIntoCues(timedWords, safeDur, maxWordsPerCue);
}

export function parseGemini35TranscribeResponse(
  resp: any,
  chunkDurSec: number,
  maxWordsPerCue: number,
  voicedSpans?: TranscriptVoicedSpan[]
): GeminiTranscriptCue[] {
  const parts = resp?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts) || parts.length === 0) return [];

  const rawTimedWords: GeminiTimedWord[] = [];
  const textFragments: string[] = [];

  for (const part of parts) {
    const at = part?.audioTranscription;
    if (at && Array.isArray(at.words) && at.words.length > 0) {
      for (const w of at.words) {
        const wordStr = typeof w?.word === "string" ? w.word.trim() : "";
        const st = parseProtobufSeconds(w?.startOffset ?? w?.startTime ?? w?.start_sec);
        const en = parseProtobufSeconds(w?.endOffset ?? w?.endTime ?? w?.end_sec);
        if (wordStr && st !== null && en !== null) {
          rawTimedWords.push({
            word: wordStr,
            start_sec: Math.max(0, st),
            end_sec: Math.max(st + 0.04, en),
          });
        }
      }
    }
    const txt =
      typeof at?.text === "string"
        ? at.text.trim()
        : !part?.thought && typeof part?.text === "string"
          ? part.text.trim()
          : "";
    if (txt) textFragments.push(txt);
  }

  if (rawTimedWords.length > 0) {
    return groupTimedWordsIntoCues(rawTimedWords, chunkDurSec, maxWordsPerCue);
  }

  const combinedText = textFragments.join(" ").trim();
  if (!combinedText) return [];
  return alignTranscriptTextToVoicedSpans(combinedText, chunkDurSec, maxWordsPerCue, voicedSpans);
}

function requestGeminiJson(
  method: "GET" | "POST",
  pathStr: string,
  apiKey: string,
  bodyObj?: unknown,
  timeoutMs = 120000,
  signal?: AbortSignal
): Promise<any> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError("Gemini request cancelled"));
  }
  const https = nodeRequire<typeof import("node:https")>("https");
  const payload = bodyObj !== undefined ? JSON.stringify(bodyObj) : "";
  const headers: Record<string, string | number> = {
    "x-goog-api-key": apiKey.trim(),
  };
  if (method === "POST") {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = Buffer.byteLength(payload);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener("abort", onAbort);
      fn();
    };

    const req = https.request(
      {
        hostname: "generativelanguage.googleapis.com",
        path: pathStr,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if ((res.statusCode ?? 500) >= 400) {
            finish(() => reject(new Error(`Gemini HTTP ${res.statusCode}: ${text.slice(0, 400)}`)));
            return;
          }
          try {
            const parsed = JSON.parse(text);
            finish(() => resolve(parsed));
          } catch (e: any) {
            finish(() => reject(new Error(`Invalid Gemini JSON response: ${e?.message || e}`)));
          }
        });
      }
    );

    const onAbort = () => {
      const err = createAbortError("Gemini request cancelled");
      try {
        req.destroy(err);
      } catch {
        // ignore
      }
      finish(() => reject(err));
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    req.on("timeout", () => {
      req.destroy(new Error(`Gemini request timed out after ${timeoutMs}ms`));
    });
    req.on("error", (err) => finish(() => reject(err)));
    if (method === "POST") {
      req.write(payload);
    }
    req.end();
  });
}

function postGeminiJson(
  model: string,
  apiKey: string,
  bodyObj: unknown,
  timeoutMs = 120000,
  signal?: AbortSignal
): Promise<any> {
  const cleanModel = (model || GEMINI_TRANSCRIBE_MODEL).trim().replace(/^models\//, "");
  return requestGeminiJson(
    "POST",
    `/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`,
    apiKey,
    bodyObj,
    timeoutMs,
    signal
  );
}

export const GEMINI_AUDIO_FALLBACK_MODELS = [
  "gemini-3.6-flash",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-flash-lite-latest",
  "gemini-3.8-flash",
] as const;

export function parseGeminiTranscriptJson(rawText: string): GeminiTranscriptCue[] {
  const clean = stripJsonFence(rawText || "{}");
  if (!clean) {
    throw new Error("Empty Gemini transcript payload");
  }
  const rawParsed = JSON.parse(clean);
  const validated = GeminiTranscriptPayloadSchema.safeParse(rawParsed);
  if (!validated.success) {
    throw new Error(
      `Invalid Gemini transcript schema: ${validated.error.issues[0]?.message || "unknown schema error"}`
    );
  }
  return validated.data.cues
    .map((c) => ({
      start_sec: c.start_sec,
      end_sec: c.end_sec,
      text: c.text.trim().replace(/\s+/g, " "),
    }))
    .filter((c) => c.text.length > 0 && c.end_sec > c.start_sec);
}

export function buildFallbackModelChain(primaryModel: string): string[] {
  const cleanPrimary = (primaryModel || "gemini-3.6-flash").trim().replace(/^models\//, "");
  const isNonJsonAudioModel = /(?:-tts\b|-transcribe\b|-image\b)/i.test(cleanPrimary);
  const chain: string[] = isNonJsonAudioModel ? [] : [cleanPrimary];
  for (const m of GEMINI_AUDIO_FALLBACK_MODELS) {
    if (!chain.includes(m)) chain.push(m);
  }
  return chain;
}

export function parseRetryDelayMs(errText: string): number | null {
  const jsonMatch = errText.match(/"retryDelay"\s*:\s*"([\d.]+)s"/i);
  if (jsonMatch) {
    const sec = parseFloat(jsonMatch[1]);
    if (Number.isFinite(sec) && sec >= 0) return Math.round(sec * 1000);
  }
  const proseMatch = errText.match(/retry in\s+([\d.]+)\s*s/i);
  if (proseMatch) {
    const sec = parseFloat(proseMatch[1]);
    if (Number.isFinite(sec) && sec >= 0) return Math.round(sec * 1000);
  }
  return null;
}

export function isAuthFatalError(msg: string): boolean {
  return msg.includes("HTTP 401") || msg.includes("HTTP 403") || msg.includes("API_KEY_INVALID");
}

export function shouldFallbackModelError(msg: string): boolean {
  if (isAuthFatalError(msg)) return false;
  return (
    msg.includes("HTTP 429") ||
    msg.includes("HTTP 503") ||
    msg.includes("HTTP 404") ||
    msg.includes("RESOURCE_EXHAUSTED") ||
    msg.includes("UNAVAILABLE") ||
    msg.includes("quota") ||
    msg.includes("high demand") ||
    msg.includes("no longer available")
  );
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError("Operation cancelled"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(createAbortError("Operation cancelled"));
    };
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function withRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 2,
  onWait?: (msg: string) => void,
  maxRetryDelayMs = 15000,
  signal?: AbortSignal
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) throw createAbortError("Operation cancelled");
    try {
      return await fn();
    } catch (err: any) {
      if (signal?.aborted || isAbortError(err)) throw err;
      lastErr = err;
      const msg = String(err?.message || err);
      const isFatal = isAuthFatalError(msg) || msg.includes("HTTP 400") || msg.includes("HTTP 404");
      const isQuotaHard =
        msg.includes("HTTP 429") &&
        (msg.includes("PerDay") || msg.includes("limit: 0"));
      const parsedDelay = parseRetryDelayMs(msg);
      if (isFatal || isQuotaHard || (parsedDelay !== null && parsedDelay > maxRetryDelayMs)) {
        break;
      }
      const retryable =
        msg.includes("429") ||
        msg.includes("500") ||
        msg.includes("502") ||
        msg.includes("503") ||
        msg.includes("504") ||
        msg.includes("timed out") ||
        msg.includes("ECONNRESET") ||
        msg.includes("JSON") ||
        msg.includes("decisions schema") ||
        msg.includes("Empty Gemini");
      if (!retryable || attempt === maxAttempts) break;
      const jitter = Math.floor(Math.random() * 450);
      const delayMs =
        parsedDelay !== null
          ? Math.min(maxRetryDelayMs, Math.max(1500, parsedDelay + 500))
          : 1600 * attempt + jitter;
      if (onWait) {
        onWait(`Rate/server pause (${Math.ceil(delayMs / 1000)}s), retrying...`);
      }
      await sleepWithSignal(delayMs, signal);
    }
  }
  throw lastErr;
}

export async function listGeminiModels(apiKey: string): Promise<string[]> {
  if (!apiKey.trim()) {
    throw new Error("Enter your Gemini API Key first.");
  }
  const resp = await requestGeminiJson("GET", "/v1beta/models?pageSize=100", apiKey, undefined, 20000);
  const rawModels: any[] = Array.isArray(resp?.models) ? resp.models : [];
  return rawModels
    .filter(
      (m) =>
        Array.isArray(m?.supportedGenerationMethods) &&
        m.supportedGenerationMethods.includes("generateContent")
    )
    .map((m) => String(m.name || "").replace(/^models\//, ""))
    .filter((id) => id === GEMINI_TRANSCRIBE_MODEL);
}

export async function testGeminiApiKey(
  apiKey: string,
  model = GEMINI_TRANSCRIBE_MODEL
): Promise<string> {
  if (!apiKey.trim()) {
    throw new Error("Gemini API Key is empty.");
  }
  const cleanModel = (model || GEMINI_TRANSCRIBE_MODEL).trim().replace(/^models\//, "");
  // Audio-only models like gemini-3.5-transcribe reject text-only generateContent calls;
  // verify API key & model access cleanly via GET /v1beta/models/<model> (zero tokens).
  if (/-transcribe\b/i.test(cleanModel)) {
    const meta = await requestGeminiJson(
      "GET",
      `/v1beta/models/${encodeURIComponent(cleanModel)}`,
      apiKey,
      undefined,
      20000
    );
    const label = meta?.displayName || cleanModel;
    const ver = meta?.version ? ` (${meta.version})` : "";
    return `${label}${ver} Ready`;
  }

  const resp = await postGeminiJson(
    cleanModel,
    apiKey,
    {
      contents: [{ role: "user", parts: [{ text: "Reply with exact word OK." }] }],
      generationConfig: { temperature: 0 },
    },
    20000
  );
  return extractGeminiText(resp) || "OK";
}

export async function classifyAudioPackWithGemini(params: {
  apiKey: string;
  model: string;
  m4aPath: string;
  segments: AudioPackManifestItem[];
  languageHint: LanguageHint;
  onStatus?: (msg: string) => void;
  onModelSwitch?: (nextModel: string) => void;
}): Promise<GeminiSegmentDecision[]> {
  const fs = nodeRequire<typeof import("node:fs")>("fs");
  const audioBuf = fs.readFileSync(params.m4aPath);
  if (audioBuf.length < 128) {
    throw new Error(`Audio pack is unexpectedly small or empty (${audioBuf.length} bytes): ${params.m4aPath}`);
  }
  const audioB64 = audioBuf.toString("base64");

  const langLabel =
    params.languageHint === "bn"
      ? "Bengali with mixed English/technical terms"
      : params.languageHint === "en"
        ? "English"
        : "Bangla / English / Bilingual auto-detect";

  const slimManifest = params.segments.map((s) => ({
    seg_id: s.seg_id,
    dur: Number(s.dur.toFixed(2)),
    micros: s.micros.map((m) => ({
      micro_idx: m.micro_idx,
      gap_dur: Number(m.gap_dur.toFixed(2)),
      offset_sec: Number((m.tl_t - s.tl_start).toFixed(2)),
    })),
  }));

  const prompt = [
    `You are editing a raw spoken video lecture/monologue (${langLabel}).`,
    `This compact audio pack contains consecutive speech segments separated by brief 880Hz sine-wave beeps.`,
    `The ordered manifest of segments in this exact audio pack is:`,
    JSON.stringify(slimManifest),
    ``,
    `Classify EVERY seg_id in the manifest:`,
    `- "BAD_TAKE": false starts, aborted fragments, clear stumbles/fumbles, verbal slips followed by a clean re-recording in a later segment, or explicit retake markers ("sorry", "abar boli", etc.).`,
    `- "SPLIT": when the FIRST half of a segment is a false start/bad take and the SECOND half after one of its listed micro_idx pauses is clean (provide split_micro_idx).`,
    `- "KEEP": clean spoken content that moves the explanation forward.`,
    ``,
    `Be conservative when unsure: only mark BAD_TAKE/SPLIT when you are clearly confident the speaker restarted or stumbled.`,
    `Return JSON strictly matching the schema.`,
  ].join("\n");

  const payload = {
    contents: [
      {
        role: "user",
        parts: [
          { inlineData: { mimeType: "audio/mp4", data: audioB64 } },
          { text: prompt },
        ],
      },
    ],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: "application/json",
      responseSchema: GEMINI_RESPONSE_SCHEMA,
    },
  };

  const candidates = buildFallbackModelChain(params.model);
  let lastErr: unknown;

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (i > 0) {
      params.onStatus?.(`Model ${candidates[i - 1]} quota/busy -> switching to ${candidate}...`);
    }
    try {
      const decisions = await withRetry(
        async () => {
          const resp = await postGeminiJson(candidate, params.apiKey, payload);
          return parseGeminiDecisionsJson(extractGeminiText(resp));
        },
        2,
        params.onStatus
      );
      if (i > 0) {
        params.onModelSwitch?.(candidate);
      }
      return decisions;
    } catch (err: any) {
      lastErr = err;
      const msg = String(err?.message || err);
      if (!shouldFallbackModelError(msg) || i === candidates.length - 1) {
        break;
      }
    }
  }

  throw lastErr;
}

/**
 * Transcribes an audio chunk EXCLUSIVELY using Google's dedicated
 * `gemini-3.5-transcribe` speech-to-text model with native word-level timestamps
 * (`mode: "VERBATIM"`, `wordTimestamp: true`). Never falls back to other models.
 */
export async function transcribeAudioChunkWithGemini(params: {
  apiKey: string;
  m4aPath: string;
  chunkDurSec: number;
  language: SubtitleLanguage;
  maxWordsPerCue: number;
  voicedSpans?: TranscriptVoicedSpan[];
  onStatus?: (msg: string) => void;
  signal?: AbortSignal;
}): Promise<GeminiTranscriptCue[]> {
  if (params.signal?.aborted) {
    throw createAbortError("Transcription cancelled");
  }
  const fs = nodeRequire<typeof import("node:fs")>("fs");
  const audioBuf = fs.readFileSync(params.m4aPath);
  if (audioBuf.length < 128) {
    return [];
  }
  const audioB64 = audioBuf.toString("base64");
  const languageCodes = buildLanguageCodesForTranscribe(params.language);

  const audioTranscriptionConfig: Record<string, unknown> = {
    mode: "VERBATIM",
    wordTimestamp: true,
  };
  if (languageCodes && languageCodes.length > 0) {
    audioTranscriptionConfig.languageCodes = languageCodes;
  }

  const payload = {
    contents: [
      {
        role: "user",
        parts: [{ inlineData: { mimeType: "audio/mp4", data: audioB64 } }],
      },
    ],
    generationConfig: {
      audioTranscriptionConfig,
    },
  };

  try {
    return await withRetry(
      async () => {
        const resp = await postGeminiJson(
          GEMINI_TRANSCRIBE_MODEL,
          params.apiKey,
          payload,
          120000,
          params.signal
        );
        return parseGemini35TranscribeResponse(
          resp,
          params.chunkDurSec,
          params.maxWordsPerCue,
          params.voicedSpans
        );
      },
      3,
      params.onStatus,
      25000,
      params.signal
    );
  } catch (err: any) {
    if (params.signal?.aborted || isAbortError(err)) {
      throw err;
    }
    const finalMsg = String(err?.message || err);
    if (finalMsg.includes("HTTP 429") || finalMsg.includes("quota")) {
      throw new Error(
        `gemini-3.5-transcribe rate/quota limit reached. Try In/Out scope or wait briefly and retry. (${finalMsg.slice(0, 180)})`
      );
    }
    throw err;
  }
}
