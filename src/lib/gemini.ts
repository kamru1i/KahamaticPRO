import { createAbortError, isAbortError, nodeRequire } from "./cep-node";
import type { SubtitleLanguage, TranscriptVoicedSpan } from "./types";

export const GEMINI_TRANSCRIBE_MODEL = "gemini-3.5-transcribe";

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
            // Keep up to 2000 chars so quota details (retryDelay / limit: 0 / PerDay) stay intact
            finish(() => reject(new Error(`Gemini HTTP ${res.statusCode}: ${text.slice(0, 2000)}`)));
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

export function formatGeminiErrorDetail(rawMsg: string): string {
  const jsonIdx = rawMsg.indexOf("{");
  if (jsonIdx >= 0) {
    try {
      const parsed = JSON.parse(rawMsg.slice(jsonIdx));
      const apiMsg = parsed?.error?.message;
      if (typeof apiMsg === "string" && apiMsg.trim()) {
        return apiMsg.trim().replace(/\s+/g, " ").slice(0, 340);
      }
    } catch {
      // fall through to raw slice
    }
  }
  return rawMsg.replace(/\s+/g, " ").slice(0, 340);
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
      const detail = formatGeminiErrorDetail(finalMsg);
      throw new Error(
        `gemini-3.5-transcribe rate/quota limit reached. Try In/Out scope or wait briefly and retry. (${detail})`
      );
    }
    throw err;
  }
}
