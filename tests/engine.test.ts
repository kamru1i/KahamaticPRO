import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import templatesData from "../cep/templates/premiere_templates.json";
import { createAbortError, isAbortError, resolveCepSystemPath, spawnHelper } from "../src/lib/cep-node";
import {
  bezierToPremiereHandles,
  buildFlowCurveSvgPath,
  evaluateCubicBezier,
  evaluateFlowCurve,
  FLOW_PRESETS,
  resolveFlowPresetCurve,
} from "../src/lib/easing";
import { base64ToBytes, buildTextFlatBuffer, bytesToBase64, decodeTextFlatBuffer, hexToBytes } from "../src/lib/flatbuffer-text";
import {
  alignTranscriptTextToVoicedSpans,
  buildLanguageCodesForTranscribe,
  extractGeminiText,
  formatGeminiErrorDetail,
  GEMINI_TRANSCRIBE_MODEL,
  isAuthFatalError,
  parseGemini35TranscribeResponse,
  parseProtobufSeconds,
  parseRetryDelayMs,
} from "../src/lib/gemini";
import {
  commitRedoTransition,
  commitUndoSnapshot,
  commitUndoTransition,
  discardStagedSnapshot,
  getHistoryStatus,
  peekRedoEntry,
  peekUndoEntry,
  stageSnapshotFile,
} from "../src/lib/history";
import {
  applyEasingToClipKeyframes,
  build8StepHermiteCameraKfs,
  clampCameraPos,
  injectCameraMoves,
  injectKineticTextPhrase,
  injectZoomedPanMove,
  PrprojDocument,
  resetClipCamera,
  restyleExistingTextClips,
  TICKS_PER_SEC,
} from "../src/lib/prproj-xml";
import { normalizeGeminiModel, sanitizeSettings } from "../src/lib/settings";
import { compareSemver } from "../src/lib/updater";
import {
  buildManualIoMoves,
  detectBanglaMnTofu,
  formatSrtTimestamp,
  formatSubtitlesAsPlainText,
  formatSubtitlesAsSrt,
  normalizeAlignedWordsToIo,
  normalizeSubtitleCueList,
  rechunkSubtitleCues,
  resolveTextTimeRange,
  sanitizeBanglaMnTofu,
  snapChunkCuesToVoicedSpans,
  splitPhraseTokens,
} from "../src/lib/workflows";

const FIXTURE_XML_PATH = path.resolve(__dirname, "fixtures", "minimal_sequence.xml");
const REAL_BACKUP_XML_PATH =
  "C:/Users/kamru/.gemini/antigravity/brain/bc0f0ce1-e358-4320-bb06-8873bb00692f/scratch/m2_10_edit/M2-10_clean_backup.xml";
const SEQ_UID = "127d4db0-7dc1-4f9d-bfe9-6c3027f77c4b";
const FRAME_TICKS_30 = TICKS_PER_SEC / 30n;

function readFixtureDoc(): PrprojDocument {
  const xml = fs.readFileSync(FIXTURE_XML_PATH, "utf8");
  return new PrprojDocument(xml);
}

describe("1. flatbuffer-text verified Adobe Text binary layout", () => {
  it("matches Premiere-saved 376-byte Base64 exactly for বীজগণিত (BanglaMN-Bold, 80, #F4AD00)", () => {
    const expectedB64 =
      "bAEAAAAAAABEMyIRDAAAAAAABgAKAAQABgAAAGQAAAAAAF4AGAAQAAwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAAAABcABwBeAAAAAAAAARAAAAAcAAAANAAAAAAAAQBg////ZP///2j///9s////AQAAAAQAAAANAAAAQmFuZ2xhTU4tQm9sZAAAAAEAAAAMAAAACAAOAAQACAAIAAAAhAAAADwAAAAAADYAHAAAABgAFAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMAAAACAAEADYAAAACAAAAFAAAABgAAAAAAIBAKAAAAAAAoEL8////BAAEAAQAAAAEAAYABAAAAAAACgAIAAUABgAHAAoAAAAA9K0AFQAAAOCmrOCngOCmnOCml+Cmo+Cmv+CmpAAAAA==";
    const base = hexToBytes(templatesData.h352BaseHex);
    const buf = buildTextFlatBuffer("বীজগণিত", "BanglaMN-Bold", 80, "#F4AD00", base);
    expect(buf.length).toBe(376);
    expect(bytesToBase64(buf)).toBe(expectedB64);
  });

  it("handles shorter/longer font PostScript names, custom sizes, colors, and UTF-8 decoding", () => {
    const base = hexToBytes(templatesData.h352BaseHex);

    for (const tc of [
      { word: "Algebra", font: "ArialMT", size: 64, color: "#12AB34" },
      { word: "সম্ভাব্যতা", font: "HelveticaNeue-Bold", size: 96, color: "#FFFFFF" },
    ]) {
      const buf = buildTextFlatBuffer(tc.word, tc.font, tc.size, tc.color, base);
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

      const fontBytes = Buffer.from(tc.font, "utf8");
      const fontPadLen = Math.ceil((fontBytes.length + 1) / 4) * 4;
      const wordBytes = Buffer.from(tc.word, "utf8");
      const wordPadLen = Math.ceil((wordBytes.length + 1) / 4) * 4;
      const delta = fontPadLen - 16;
      const blockStart = 180 + fontPadLen;

      expect(buf.length).toBe(352 + delta + wordPadLen);
      expect(dv.getUint32(0, true)).toBe(340 + delta + wordPadLen);
      expect(dv.getUint32(144, true)).toBe(52 + delta);
      expect(dv.getUint32(176, true)).toBe(fontBytes.length);
      expect(Buffer.from(buf.slice(180, 180 + fontBytes.length)).toString("utf8")).toBe(tc.font);

      expect(dv.getFloat32(blockStart + 108, true)).toBeCloseTo(tc.size, 3);
      expect(buf[blockStart + 148]).toBe(0x00);
      expect(buf[blockStart + 149]).toBe(parseInt(tc.color.slice(1, 3), 16));
      expect(buf[blockStart + 150]).toBe(parseInt(tc.color.slice(3, 5), 16));
      expect(buf[blockStart + 151]).toBe(parseInt(tc.color.slice(5, 7), 16));

      const wordLenOffset = 332 + fontPadLen;
      expect(dv.getUint32(wordLenOffset, true)).toBe(wordBytes.length);
      expect(
        Buffer.from(buf.slice(wordLenOffset + 4, wordLenOffset + 4 + wordBytes.length)).toString("utf8")
      ).toBe(tc.word);
    }
  });
});

describe("2. prproj-xml kinetic text (all 9 styles, centerX/Y anchor, 9:16 VideoClipTrackItem FrameRect)", () => {
  const sampleWords = [
    { word: "বীজগণিত", startSec: 1.0, endSec: 3.0, posX: 0.35, posY: 0.78, centerX: 0.41, centerY: 0.74, widthPx: 240, heightPx: 90 },
    { word: "থেকেই", startSec: 1.4, endSec: 3.0, posX: 0.55, posY: 0.78, centerX: 0.60, centerY: 0.74, widthPx: 190, heightPx: 90 },
  ];

  it.each([
    "static",
    "soft-fade",
    "smooth-scale",
    "mask-wipe",
    "word-punch",
    "clean-rise",
    "pop-bounce",
    "kinetic-stack",
    "slide-whip",
  ] as const)(
    "injects style '%s' cleanly on 16:9 (1920x1080) with 0 integrity errors",
    (style) => {
      const doc = readFixtureDoc();
      const res = injectKineticTextPhrase(doc, {
        sequenceId: SEQ_UID,
        frameWidth: 1920,
        frameHeight: 1080,
        frameTicks: FRAME_TICKS_30,
        style,
        fontPostScript: "BanglaMN-Bold",
        defaultFontSize: 80,
        defaultColorHex: "#F4AD00",
        words: sampleWords,
      });
      expect(res.insertedCount).toBe(2);
      expect(res.tracksUsed).toEqual([2, 3]);
      const integrity = doc.validateIntegrity();
      expect(integrity.topOidCount).toBeGreaterThan(0);

      const xml = doc.serialize();
      expect(xml).toContain("<FrameRect>0,0,1920,1080</FrameRect>");
      expect(xml).not.toContain("NaN");
      expect(xml).not.toContain("Infinity");
    }
  );

  it("verifies Soft Fade, Smooth Scale, Mask Wipe (Motion Crop Right), and Word Punch keyframe curves cleanly", () => {
    // 1. Soft Fade: static Position/Scale + 4-keyframe fade-in & fade-out Opacity on 2s clip
    const docFade = readFixtureDoc();
    injectKineticTextPhrase(docFade, {
      sequenceId: SEQ_UID,
      frameWidth: 1920,
      frameHeight: 1080,
      frameTicks: FRAME_TICKS_30,
      style: "soft-fade",
      fontPostScript: "BanglaMN-Bold",
      defaultFontSize: 80,
      defaultColorHex: "#F4AD00",
      words: [sampleWords[0]],
    });
    const getV2Chain = (d: PrprojDocument) => {
      const { videoTrackGroup } = d.findSequenceGroups(SEQ_UID);
      const v2 = d.getVideoTracks(videoTrackGroup)[1].trackEl;
      const it0 = d.getTrackItemIntervals(v2)[0].itemEl;
      return d.oid.get(it0.getElementsByTagName("Components")[0]?.getAttribute("ObjectRef") || "")!;
    };
    const findComp = (d: PrprojDocument, ch: Element, mn: string) =>
      Array.from(ch.getElementsByTagName("Component"))
        .map((c) => d.oid.get(c.getAttribute("ObjectRef") || ""))
        .find((c) => c && c.getElementsByTagName("MatchName")[0]?.textContent?.trim() === mn);

    const fadeG2 = findComp(docFade, getV2Chain(docFade), "AE.ADBE Geometry2")!;
    const fadeParams = Array.from(fadeG2.getElementsByTagName("Param")).map((p) =>
      docFade.oid.get(p.getAttribute("ObjectRef") || "")!
    );
    expect(fadeParams[1].getElementsByTagName("Keyframes").length).toBe(0); // Static Position
    expect(fadeParams[3].getElementsByTagName("Keyframes").length).toBe(0); // Static Scale
    const fadeOpKfs = fadeParams[8].getElementsByTagName("Keyframes")[0].textContent!.split(";").filter(Boolean);
    expect(fadeOpKfs).toHaveLength(4);
    expect(parseFloat(fadeOpKfs[0].split(",")[1])).toBeCloseTo(0, 3);
    expect(parseFloat(fadeOpKfs[1].split(",")[1])).toBeCloseTo(100, 3);
    expect(parseFloat(fadeOpKfs[3].split(",")[1])).toBeCloseTo(0, 3);

    // 2. Smooth Scale: monotonic 88 -> 100 with zero bounce overshoot
    const docScale = readFixtureDoc();
    injectKineticTextPhrase(docScale, {
      sequenceId: SEQ_UID,
      frameWidth: 1920,
      frameHeight: 1080,
      frameTicks: FRAME_TICKS_30,
      style: "smooth-scale",
      fontPostScript: "BanglaMN-Bold",
      defaultFontSize: 80,
      defaultColorHex: "#F4AD00",
      words: [sampleWords[0]],
    });
    const scaleG2 = findComp(docScale, getV2Chain(docScale), "AE.ADBE Geometry2")!;
    const scaleP3 = docScale.oid.get(scaleG2.getElementsByTagName("Param")[3].getAttribute("ObjectRef") || "")!;
    const scVals = scaleP3
      .getElementsByTagName("Keyframes")[0]
      .textContent!.split(";")
      .filter(Boolean)
      .map((t) => parseFloat(t.split(",")[1]));
    expect(scVals[0]).toBeCloseTo(88, 1);
    expect(scVals[scVals.length - 1]).toBeCloseTo(100, 1);
    expect(Math.max(...scVals)).toBeLessThanOrEqual(100.01);

    // 3. Mask Wipe: explicit AE.ADBE Motion (ID=5, DefaultMotion removed, 4 chain refs) animating Crop Right -> 0
    const docMask = readFixtureDoc();
    injectKineticTextPhrase(docMask, {
      sequenceId: SEQ_UID,
      frameWidth: 1920,
      frameHeight: 1080,
      frameTicks: FRAME_TICKS_30,
      style: "mask-wipe",
      fontPostScript: "BanglaMN-Bold",
      defaultFontSize: 80,
      defaultColorHex: "#F4AD00",
      words: [sampleWords[0]],
    });
    const maskCh = getV2Chain(docMask);
    expect(maskCh.getElementsByTagName("DefaultMotion").length).toBe(0);
    expect(maskCh.getElementsByTagName("Component").length).toBe(4);
    const maskMot = findComp(docMask, maskCh, "AE.ADBE Motion")!;
    expect(maskMot).toBeTruthy();
    const cropRightEl = docMask.oid.get(maskMot.getElementsByTagName("Param")[9].getAttribute("ObjectRef") || "")!;
    const cropVals = cropRightEl
      .getElementsByTagName("Keyframes")[0]
      .textContent!.split(";")
      .filter(Boolean)
      .map((t) => parseFloat(t.split(",")[1]));
    expect(cropVals[0]).toBeGreaterThan(55); // Masked to left edge of word at posX=0.35 (~66%)
    expect(cropVals[cropVals.length - 1]).toBeCloseTo(0, 3); // Released cleanly to 0% after reveal
    expect(restyleExistingTextClips(docMask, { sequenceId: SEQ_UID, colorHex: "#FFFFFF" }).updatedCount).toBe(1);
    expect(() => docMask.validateIntegrity()).not.toThrow();

    // 4. Word Punch: fast 120 -> 100 editorial impact settle
    const docPunch = readFixtureDoc();
    injectKineticTextPhrase(docPunch, {
      sequenceId: SEQ_UID,
      frameWidth: 1920,
      frameHeight: 1080,
      frameTicks: FRAME_TICKS_30,
      style: "word-punch",
      fontPostScript: "BanglaMN-Bold",
      defaultFontSize: 80,
      defaultColorHex: "#F4AD00",
      words: [sampleWords[0]],
    });
    const punchG2 = findComp(docPunch, getV2Chain(docPunch), "AE.ADBE Geometry2")!;
    const punchP3 = docPunch.oid.get(punchG2.getElementsByTagName("Param")[3].getAttribute("ObjectRef") || "")!;
    const punchVals = punchP3
      .getElementsByTagName("Keyframes")[0]
      .textContent!.split(";")
      .filter(Boolean)
      .map((t) => parseFloat(t.split(",")[1]));
    expect(punchVals[0]).toBeCloseTo(120, 1);
    expect(punchVals[punchVals.length - 1]).toBeCloseTo(100, 1);
  });

  it("produces zero Geometry2 animation keyframes (IsTimeVarying=false, Opacity 100, Shutter 0) for 'static' style", () => {
    const doc = readFixtureDoc();
    injectKineticTextPhrase(doc, {
      sequenceId: SEQ_UID,
      frameWidth: 1920,
      frameHeight: 1080,
      frameTicks: FRAME_TICKS_30,
      style: "static",
      fontPostScript: "BanglaMN-Bold",
      defaultFontSize: 80,
      defaultColorHex: "#F4AD00",
      words: [sampleWords[0]],
    });
    const { videoTrackGroup } = doc.findSequenceGroups(SEQ_UID);
    const v2Track = doc.getVideoTracks(videoTrackGroup)[1].trackEl;
    const item0 = doc.getTrackItemIntervals(v2Track)[0].itemEl;
    const chRef = item0.getElementsByTagName("Components")[0]?.getAttribute("ObjectRef") || "";
    const ch = doc.oid.get(chRef)!;
    const geom2 = Array.from(ch.getElementsByTagName("Component"))
      .map((c) => doc.oid.get(c.getAttribute("ObjectRef") || ""))
      .find((c) => c && c.getElementsByTagName("MatchName")[0]?.textContent?.trim() === "AE.ADBE Geometry2");
    expect(geom2).toBeTruthy();
    const pRefs = Array.from(geom2!.getElementsByTagName("Param"));
    for (const pr of pRefs) {
      const pEl = doc.oid.get(pr.getAttribute("ObjectRef") || "")!;
      const tv = pEl.getElementsByTagName("IsTimeVarying")[0]?.textContent?.trim();
      expect(tv).not.toBe("true");
      expect(pEl.getElementsByTagName("Keyframes").length).toBe(0);
    }
    const pPos = doc.oid.get(pRefs[1].getAttribute("ObjectRef") || "")!;
    const pOpacity = doc.oid.get(pRefs[8].getAttribute("ObjectRef") || "")!;
    const pShutter = doc.oid.get(pRefs[10].getAttribute("ObjectRef") || "")!;
    expect(pPos.getElementsByTagName("StartKeyframe")[0].textContent).toContain(",0.41:0.74,");
    expect(pOpacity.getElementsByTagName("StartKeyframe")[0].textContent).toContain(",100.,");
    expect(pShutter.getElementsByTagName("StartKeyframe")[0].textContent).toContain(",0.,");
  });

  it("falls back cleanly to playhead + default duration when I/O is absent and pins first token to exact playhead", () => {
    const phRange = resolveTextTimeRange(
      {
        inSec: null,
        outSec: null,
        inTicks: null,
        outTicks: null,
        playheadSec: 12.5,
        playheadTicks: (375n * FRAME_TICKS_30).toString(),
        frameTicks: FRAME_TICKS_30.toString(),
        fps: 30,
        fpsExact: 30,
      },
      4
    );
    expect(phRange.usedPlayheadFallback).toBe(true);
    expect(phRange.startSec).toBeCloseTo(12.5, 4);
    expect(phRange.endSec).toBeCloseTo(16.5, 4);
    expect(phRange.durationSec).toBeCloseTo(4.0, 4);

    const pinned = normalizeAlignedWordsToIo({
      words: [
        { word: "শুরু", startSec: 12.8, endSec: 16.5, posX: 0.4, posY: 0.8, widthPx: 120, heightPx: 60 },
        { word: "পরের", startSec: 13.6, endSec: 16.5, posX: 0.55, posY: 0.8, widthPx: 120, heightPx: 60 },
      ],
      inSec: phRange.startSec,
      outSec: phRange.endSec,
      frameTicks: FRAME_TICKS_30,
      inTicks: phRange.startTicks,
      outTicks: phRange.endTicks,
      pinFirstToStart: true,
    });
    expect(pinned[0].startSec).toBeCloseTo(12.5, 4);
    expect(pinned[0].endSec).toBeCloseTo(16.5, 4);
    expect(pinned[1].startSec).toBeCloseTo(13.6, 4);

    // When I/O IS marked, exact I/O range is preserved
    const ioRange = resolveTextTimeRange({
      inSec: 5.0,
      outSec: 8.5,
      inTicks: (150n * FRAME_TICKS_30).toString(),
      outTicks: (255n * FRAME_TICKS_30).toString(),
      playheadSec: 12.5,
      playheadTicks: (375n * FRAME_TICKS_30).toString(),
      frameTicks: FRAME_TICKS_30.toString(),
      fps: 30,
      fpsExact: 30,
    });
    expect(ioRange.usedPlayheadFallback).toBe(false);
    expect(ioRange.startSec).toBeCloseTo(5.0, 4);
    expect(ioRange.endSec).toBeCloseTo(8.5, 4);
  });

  it("places left-edge posX on AE.ADBE Text and visual centerX/centerY on Geometry2 for pop-bounce", () => {
    const doc = readFixtureDoc();
    injectKineticTextPhrase(doc, {
      sequenceId: SEQ_UID,
      frameWidth: 1920,
      frameHeight: 1080,
      frameTicks: FRAME_TICKS_30,
      style: "pop-bounce",
      fontPostScript: "BanglaMN-Bold",
      defaultFontSize: 80,
      defaultColorHex: "#F4AD00",
      words: [sampleWords[0]],
    });
    const xml = doc.serialize();
    expect(xml).toContain(",0.35:0.78,");
    expect(xml).toContain(",0.41:0.74,");
  });

  it("sets portrait 9:16 FrameRect on VideoClipTrackItem and auto-allocates non-overlapping tracks", () => {
    const doc = readFixtureDoc();
    const first = injectKineticTextPhrase(doc, {
      sequenceId: SEQ_UID,
      frameWidth: 1080,
      frameHeight: 1920,
      frameTicks: FRAME_TICKS_30,
      style: "pop-bounce",
      fontPostScript: "BanglaMN-Bold",
      defaultFontSize: 88,
      defaultColorHex: "#FACC15",
      words: sampleWords,
    });
    expect(first.tracksUsed).toEqual([2, 3]);

    const second = injectKineticTextPhrase(doc, {
      sequenceId: SEQ_UID,
      frameWidth: 1080,
      frameHeight: 1920,
      frameTicks: FRAME_TICKS_30,
      style: "slide-whip",
      fontPostScript: "Helvetica-Bold",
      defaultFontSize: 72,
      defaultColorHex: "#FFFFFF",
      words: [
        { word: "44%", startSec: 1.5, endSec: 2.8, posX: 0.4, posY: 0.25, centerX: 0.43, centerY: 0.22, widthPx: 140, heightPx: 80 },
        { word: "Marks", startSec: 1.9, endSec: 2.8, posX: 0.6, posY: 0.25, centerX: 0.64, centerY: 0.22, widthPx: 200, heightPx: 80 },
      ],
    });
    expect(second.tracksUsed).toEqual([4, 5]);
    const integrity = doc.validateIntegrity();
    expect(integrity.topUidCount).toBeGreaterThan(0);

    // Every newly injected VideoClipTrackItem must carry 1080x1920 FrameRect
    const trackItems = doc.root.getElementsByTagName("VideoClipTrackItem");
    let portraitItemRects = 0;
    for (let i = 0; i < trackItems.length; i++) {
      const fr = trackItems[i].getElementsByTagName("FrameRect")[0]?.textContent?.trim();
      if (fr === "0,0,1080,1920") portraitItemRects += 1;
    }
    expect(portraitItemRects).toBe(4);

    const xml = doc.serialize();
    expect(xml).toContain("<NextTrackID>6</NextTrackID>");
  });
});

describe("3. prproj-xml camera Hermite keyframes, viewport projection, cross-cut continuity & reset", () => {
  it("clamps camera Position inside safe bounds when AE.ADBE Crop margins are active", () => {
    const [cx, cy] = clampCameraPos(0.95, 0.02, 150, 0.5, 0.5, {
      left: 10,
      right: 15,
      top: 5,
      bottom: 20,
    });
    const leftEdge = cx - (0.5 - 0.1) * 1.5;
    const rightEdge = cx + (0.5 - 0.15) * 1.5;
    const topEdge = cy - (0.5 - 0.05) * 1.5;
    const bottomEdge = cy + (0.5 - 0.2) * 1.5;
    expect(leftEdge).toBeLessThanOrEqual(1e-9);
    expect(rightEdge).toBeGreaterThanOrEqual(1 - 1e-9);
    expect(topEdge).toBeLessThanOrEqual(1e-9);
    expect(bottomEdge).toBeGreaterThanOrEqual(1 - 1e-9);
  });

  it("projects targetViewportX/Y on 121.5% off-center clip with zero center jump", () => {
    const baseScale = 121.5;
    const basePos: [number, number] = [0.5, 0.44];
    const kfs = build8StepHermiteCameraKfs({
      segments: [
        { tlFrame: 0, useClipBase: true },
        { tlFrame: 12, scale: 145, targetViewportX: 0.5, targetViewportY: 0.5 },
        { tlFrame: 60, scale: 145, targetViewportX: 0.5, targetViewportY: 0.5 },
        { tlFrame: 72, useClipBase: true },
      ],
      tlStartTicks: 0n,
      vcInTicks: 0n,
      vcOutTicks: 90n * FRAME_TICKS_30,
      frameTicks: FRAME_TICKS_30,
      baseScale,
      basePos,
    });
    const posTokens = kfs.posKf.split(";").filter(Boolean);
    const heldPos = posTokens[9].split(",")[1].split(":").map(Number);
    // Exact math: 0.5 + (0.44 - 0.5) * (145 / 121.5) = 0.428395... (no upward jump toward 0.5!)
    expect(heldPos[0]).toBeCloseTo(0.5, 5);
    expect(heldPos[1]).toBeCloseTo(0.5 + (0.44 - 0.5) * (145 / 121.5), 4);
  });

  it("builds smooth ramp on full-clip I/O and continuous static hold across multi-clip cuts", () => {
    const moves = buildManualIoMoves({
      ctx: {
        fps: 30,
        fpsExact: 30,
        frameTicks: String(FRAME_TICKS_30),
        inSec: 0,
        outSec: 12,
        v1Clips: [
          { idx: 0, name: "C1", mediaPath: "a.mp4", startTicks: "0", endTicks: "0", inTicks: "0", outTicks: "0", startSec: 0, endSec: 4, inSec: 0, outSec: 4 },
          { idx: 1, name: "C2", mediaPath: "a.mp4", startTicks: "0", endTicks: "0", inTicks: "0", outTicks: "0", startSec: 4, endSec: 8, inSec: 5, outSec: 9 },
          { idx: 2, name: "C3", mediaPath: "a.mp4", startTicks: "0", endTicks: "0", inTicks: "0", outTicks: "0", startSec: 8, endSec: 12, inSec: 10, outSec: 14 },
        ],
      },
      targetNormX: 0.65,
      targetNormY: 0.35,
      zoomScalePct: 145,
      transitionSec: 0.4,
    });
    expect(moves).toHaveLength(3);
    // Clip 0 starts at base and stays zoomed into cut at frame 120
    expect(moves[0].segments[0].useClipBase).toBe(true);
    expect(moves[0].segments[moves[0].segments.length - 1].useClipBase).toBeUndefined();
    // Clip 1 holds zoomed continuously from frame 120 to 240 without resetting
    expect(moves[1].segments.every((s) => !s.useClipBase)).toBe(true);
    // Clip 2 enters zoomed at frame 240 and eases back out to base at frame 360
    expect(moves[2].segments[0].useClipBase).toBeUndefined();
    expect(moves[2].segments[moves[2].segments.length - 1].useClipBase).toBe(true);

    // Also test single full-clip I/O must ramp in and out smoothly
    const singleMoves = buildManualIoMoves({
      ctx: {
        fps: 30,
        fpsExact: 30,
        frameTicks: String(FRAME_TICKS_30),
        inSec: 0,
        outSec: 4,
        v1Clips: [
          { idx: 0, name: "C1", mediaPath: "a.mp4", startTicks: "0", endTicks: "0", inTicks: "0", outTicks: "0", startSec: 0, endSec: 4, inSec: 0, outSec: 4 },
        ],
      },
      targetNormX: 0.5,
      targetNormY: 0.5,
      zoomScalePct: 140,
      transitionSec: 0.4,
    });
    expect(singleMoves[0].segments[0].useClipBase).toBe(true);
    expect(singleMoves[0].segments[singleMoves[0].segments.length - 1].useClipBase).toBe(true);
    expect(singleMoves[0].segments.some((s) => s.scale === 140)).toBe(true);
    expect(singleMoves[0].mergeExisting).toBe(true);
  });

  it("zooms directly into Premiere Pro Program Monitor Anchor Point (e.g. Top-Right) and merges multiple zooms on the same clip", () => {
    const doc = readFixtureDoc();
    // Simulate user dragging Premiere Anchor Point to Top-Right (0.88, 0.12) on V1 clip[0] at 100% scale:
    // Premiere sets BOTH Position and Anchor Point to (0.88, 0.12).
    const { videoTrackGroup } = doc.findSequenceGroups(SEQ_UID);
    const v1Track = doc.getVideoTracks(videoTrackGroup)[0].trackEl;
    const clip0 = doc.getTrackItemIntervals(v1Track)[0].itemEl;
    const chRef = clip0.getElementsByTagName("Components")[0]?.getAttribute("ObjectRef") || "";
    const ch = doc.oid.get(chRef)!;
    const mot = Array.from(ch.getElementsByTagName("Component"))
      .map((c) => doc.oid.get(c.getAttribute("ObjectRef") || ""))
      .find((c) => c && c.getElementsByTagName("MatchName")[0]?.textContent?.trim() === "AE.ADBE Motion")!;
    const pRefs = Array.from(mot.getElementsByTagName("Param"));
    const pPos = doc.oid.get(pRefs[0].getAttribute("ObjectRef") || "")!;
    const pScale = doc.oid.get(pRefs[1].getAttribute("ObjectRef") || "")!;
    const pAnchor = doc.oid.get(pRefs[5].getAttribute("ObjectRef") || "")!;

    doc.setParamStatic(pPos, "-91445760000000000,0.88:0.12,0,0,0,0,0,0,5,4,0,0,0,0");
    doc.setParamStatic(pAnchor, "-91445760000000000,0.88:0.12,0,0,0,0,0,0,5,4,0,0,0,0");
    doc.setParamStatic(pScale, "-91445760000000000,100.,0,0,0,0,0,0");

    // Zoom #1: I=1.0s..O=3.0s (frames 30..90) targeting Premiere Anchor Point (Top-Right!)
    const moves1 = buildManualIoMoves({
      ctx: {
        fps: 30,
        fpsExact: 30,
        frameTicks: String(FRAME_TICKS_30),
        inSec: 1.0,
        outSec: 3.0,
        v1Clips: [
          { idx: 0, name: "C1", mediaPath: "a.mp4", startTicks: "0", endTicks: "0", inTicks: "0", outTicks: "0", startSec: 0, endSec: 6.7, inSec: 0, outSec: 6.7 },
        ],
      },
      targetNormX: 0.5, // Intentionally center — must be ignored when usePremiereAnchor=true!
      targetNormY: 0.5,
      zoomScalePct: 145,
      transitionSec: 0.3,
      usePremiereAnchor: true,
    });
    expect(injectCameraMoves(doc, { sequenceId: SEQ_UID, frameTicks: FRAME_TICKS_30, moves: moves1 })).toBe(1);

    // Anchor Point must be canonicalized back to 0.5:0.5 so multi-zooms work seamlessly
    expect(pAnchor.getElementsByTagName("StartKeyframe")[0].textContent).toContain(",0.5:0.5,");
    const posKfs1 = pPos.getElementsByTagName("Keyframes")[0].textContent!.split(";").filter(Boolean);
    const scaleKfs1 = pScale.getElementsByTagName("Keyframes")[0].textContent!.split(";").filter(Boolean);
    // Peak zoomed position at 145% for Top-Right (0.88, 0.12) must clamp cleanly to (0.275, 0.725) -> Top-Right corner flush!
    const peakIdx1 = scaleKfs1.findIndex((k) => parseFloat(k.split(",")[1]) > 144.9);
    expect(peakIdx1).toBeGreaterThan(0);
    const [pkX1, pkY1] = posKfs1[peakIdx1].split(",")[1].split(":").map(Number);
    expect(pkX1).toBeCloseTo(0.275, 3);
    expect(pkY1).toBeCloseTo(0.725, 3);

    // Zoom #2 on the SAME clip (I=4.0s..O=6.0s): user drags Premiere Anchor Point to Bottom-Left (0.12, 0.88)
    doc.setParamStatic(pAnchor, "-91445760000000000,0.12:0.88,0,0,0,0,0,0,5,4,0,0,0,0");
    // Simulate Premiere dropping a stray Position-only keyframe at 3.8s when dragging Anchor Point outside I/O
    const strayTick = (114n * FRAME_TICKS_30).toString();
    const kfPosEl = pPos.getElementsByTagName("Keyframes")[0];
    kfPosEl.textContent = `${kfPosEl.textContent}${strayTick},0.12:0.88,0,0,0,0,0,0,5,4,0,0,0,0;`;

    const moves2 = buildManualIoMoves({
      ctx: {
        fps: 30,
        fpsExact: 30,
        frameTicks: String(FRAME_TICKS_30),
        inSec: 4.0,
        outSec: 6.0,
        v1Clips: [
          { idx: 0, name: "C1", mediaPath: "a.mp4", startTicks: "0", endTicks: "0", inTicks: "0", outTicks: "0", startSec: 0, endSec: 6.7, inSec: 0, outSec: 6.7 },
        ],
      },
      targetNormX: 0.5,
      targetNormY: 0.5,
      zoomScalePct: 145,
      transitionSec: 0.3,
      usePremiereAnchor: true,
    });
    expect(injectCameraMoves(doc, { sequenceId: SEQ_UID, frameTicks: FRAME_TICKS_30, moves: moves2 })).toBe(1);

    const posKfs2 = pPos.getElementsByTagName("Keyframes")[0].textContent!.split(";").filter(Boolean);
    const scaleKfs2 = pScale.getElementsByTagName("Keyframes")[0].textContent!.split(";").filter(Boolean);
    // Both Zoom #1 (Top-Right: 0.275, 0.725) AND Zoom #2 (Bottom-Left: 0.725, 0.275) must coexist, and stray tick 114 removed!
    expect(posKfs2.some((k) => k.startsWith(`${strayTick},`))).toBe(false);
    expect(posKfs2.some((k) => {
      const [x, y] = k.split(",")[1].split(":").map(Number);
      return Math.abs(x - 0.275) < 0.002 && Math.abs(y - 0.725) < 0.002;
    })).toBe(true);
    expect(posKfs2.some((k) => {
      const [x, y] = k.split(",")[1].split(":").map(Number);
      return Math.abs(x - 0.725) < 0.002 && Math.abs(y - 0.275) < 0.002;
    })).toBe(true);
    expect(scaleKfs2.length).toBeGreaterThan(scaleKfs1.length);
    expect(() => doc.validateIntegrity()).not.toThrow();
  });

  it("builds 8-step Hermite keyframes, applies camera moves preserving Anchor Point, and resets cleanly", () => {
    const kfs = build8StepHermiteCameraKfs({
      segments: [
        { tlFrame: 0, useClipBase: true },
        { tlFrame: 15, scale: 145, posX: 0.6, posY: 0.4 },
        { tlFrame: 90, scale: 145, posX: 0.6, posY: 0.4 },
        { tlFrame: 105, useClipBase: true },
      ],
      tlStartTicks: 0n,
      vcInTicks: 0n,
      vcOutTicks: 202n * FRAME_TICKS_30,
      frameTicks: FRAME_TICKS_30,
      baseScale: 100,
      basePos: [0.5, 0.5],
      easeStyle: "smooth",
    });
    expect(kfs.scaleKf.split(";").filter(Boolean).length).toBeGreaterThanOrEqual(16);
    expect(kfs.posKf.split(";").filter(Boolean).length).toBeGreaterThanOrEqual(16);

    const doc = readFixtureDoc();
    const moved = injectCameraMoves(doc, {
      sequenceId: SEQ_UID,
      frameTicks: FRAME_TICKS_30,
      easeStyle: "snappy",
      moves: [
        {
          clipIdx: 0,
          segments: [
            { tlFrame: 0, useClipBase: true },
            { tlFrame: 12, scale: 140, targetViewportX: 0.45, targetViewportY: 0.42 },
            { tlFrame: 120, useClipBase: true },
          ],
        },
      ],
    });
    expect(moved).toBe(1);
    expect(() => doc.validateIntegrity()).not.toThrow();

    const okReset = resetClipCamera(doc, SEQ_UID, 0);
    expect(okReset).toBe(true);
    expect(() => doc.validateIntegrity()).not.toThrow();
  });

  it("clamps base-framed 121% off-center clips inside the base visible sub-rectangle without AE.ADBE Crop", () => {
    const baseScale = 121;
    const basePos: [number, number] = [0.49947917461395264, 0.4583333432674408];
    const sBase = baseScale / 100;
    const u0c = 0.5 - basePos[0] / sBase;
    const u1c = 0.5 + (1 - basePos[0]) / sBase;
    const v0c = 0.5 - basePos[1] / sBase;
    const v1c = 0.5 + (1 - basePos[1]) / sBase;

    const kfs = build8StepHermiteCameraKfs({
      segments: [
        { tlFrame: 0, useClipBase: true },
        { tlFrame: 12, scale: 146, posX: 0.99, posY: 0.99 },
        { tlFrame: 30, scale: 146, posX: 0.01, posY: 0.01 },
        { tlFrame: 42, useClipBase: true },
      ],
      tlStartTicks: 0n,
      vcInTicks: 0n,
      vcOutTicks: 90n * FRAME_TICKS_30,
      frameTicks: FRAME_TICKS_30,
      baseScale,
      basePos,
      anchor: [0.5, 0.5],
      cropPct: { left: 0, top: 0, right: 0, bottom: 0 },
    });

    const scaleTokens = kfs.scaleKf.split(";").filter(Boolean);
    const posTokens = kfs.posKf.split(";").filter(Boolean);
    expect(scaleTokens.length).toBe(posTokens.length);

    for (let i = 0; i < scaleTokens.length; i++) {
      const sc = parseFloat(scaleTokens[i].split(",")[1]) / 100;
      const [px, py] = posTokens[i].split(",")[1].split(":").map(Number);
      expect(px + sc * (u0c - 0.5)).toBeLessThanOrEqual(1e-7);
      expect(px + sc * (u1c - 0.5)).toBeGreaterThanOrEqual(1 - 1e-7);
      expect(py + sc * (v0c - 0.5)).toBeLessThanOrEqual(1e-7);
      expect(py + sc * (v1c - 0.5)).toBeGreaterThanOrEqual(1 - 1e-7);
    }
  });
});

describe("4. BinaryHash hydration, integrity & semver", () => {
  it("hydrates deduplicated empty BinaryHash tags before structural mutations", () => {
    const doc = readFixtureDoc();
    const h = "aaaa1111-2222-3333-4444-555566667777";
    const owner = doc.importXml(`<StartKeyframeValue BinaryHash="${h}">SGVsbG8=</StartKeyframeValue>`);
    const dup = doc.importXml(`<StartKeyframeValue BinaryHash="${h}"></StartKeyframeValue>`);
    doc.root.appendChild(owner);
    doc.root.appendChild(dup);

    const hydrated = doc.hydrateBinaryHashes();
    expect(hydrated).toBeGreaterThanOrEqual(1);
    expect(dup.textContent?.trim()).toBe("SGVsbG8=");
  });

  it("compares semantic versions properly", () => {
    expect(compareSemver("0.2.0", "0.1.0")).toBe(1);
    expect(compareSemver("v1.0.0", "0.9.9")).toBe(1);
    expect(compareSemver("0.1.0", "0.1.0")).toBe(0);
    expect(compareSemver("0.1.0", "v0.1.1")).toBe(-1);
  });

  it("rejects newly introduced dangling ObjectRef inside sequence tracks", () => {
    const doc = readFixtureDoc();
    const { videoTrackGroup } = doc.findSequenceGroups(SEQ_UID);
    const v1Track = doc.getVideoTracks(videoTrackGroup)[0].trackEl;
    const tis = doc.ensureTrackItemsContainer(v1Track);
    const badRef = doc.createEl("TrackItem");
    badRef.setAttribute("Index", "99");
    badRef.setAttribute("ObjectRef", "99999999");
    tis.appendChild(badRef);
    expect(() => doc.validateIntegrity()).toThrow(/Dangling ObjectRef='99999999'/);
  });
});

describe.runIf(fs.existsSync(REAL_BACKUP_XML_PATH))("5. Real M2-10_clean_backup.xml full integration", () => {
  it("runs text + camera on full 1.66 MB project XML with 0 integrity errors", () => {
    const doc = new PrprojDocument(fs.readFileSync(REAL_BACKUP_XML_PATH, "utf8"));

    const textRes = injectKineticTextPhrase(doc, {
      sequenceId: SEQ_UID,
      frameWidth: 1920,
      frameHeight: 1080,
      frameTicks: FRAME_TICKS_30,
      style: "kinetic-stack",
      fontPostScript: "BanglaMN-Bold",
      defaultFontSize: 80,
      defaultColorHex: "#F4AD00",
      words: [
        { word: "বীজগণিত", startSec: 5.0, endSec: 7.5, posX: 0.35, posY: 0.72, centerX: 0.4, centerY: 0.69, widthPx: 240, heightPx: 90 },
        { word: "থেকেই", startSec: 5.6, endSec: 7.5, posX: 0.55, posY: 0.72, centerX: 0.6, centerY: 0.69, widthPx: 190, heightPx: 90 },
      ],
    });
    expect(textRes.insertedCount).toBe(2);

    const moved = injectCameraMoves(doc, {
      sequenceId: SEQ_UID,
      frameTicks: FRAME_TICKS_30,
      easeStyle: "smooth",
      moves: [
        {
          clipIdx: 0,
          segments: [
            { tlFrame: 0, useClipBase: true },
            { tlFrame: 15, scale: 135, targetViewportX: 0.55, targetViewportY: 0.45 },
            { tlFrame: 90, useClipBase: true },
          ],
        },
      ],
    });
    expect(moved).toBe(1);

    const integrity = doc.validateIntegrity();
    expect(integrity.topOidCount).toBeGreaterThan(100);
  });
});

describe("6. Gemini model migration, Zod settings sanitization, chunking & BanglaMN safety", () => {
  it("skips thinking parts when extracting answer text from Gemini responses", () => {
    const mockResp = {
      candidates: [
        {
          content: {
            parts: [
              { thought: true, text: "Internal chain of thought reasoning..." },
              { text: "OK" },
            ],
          },
        },
      ],
    };
    expect(extractGeminiText(mockResp)).toBe("OK");
  });

  it("recovers valid settings safely with Zod sanitization and strips legacy cut/focusSource fields", () => {
    const recovered = sanitizeSettings({
      geminiApiKey: "AIza_TEST",
      geminiModel: "gemini-2.5-flash",
      githubRepo: "",
      customPresets: [
        { broken: true },
        {
          id: "custom-legacy",
          name: "Legacy Preset",
          isBuiltIn: false,
          cut: { mode: "ai", language: "bn" },
          text: { style: "clean-rise", fontPostScript: "BanglaMN-Bold", fontSize: 80, colorHex: "#F4AD00", positionMode: "BC", lineGap: 1.2, wordSpacingPx: 18 },
          camera: { zoomScalePct: 140, transitionSec: 0.35, autoTrackMode: "red-pen", defaultEase: "smooth", focusSource: "pad" },
        },
      ],
    });
    expect(recovered.geminiApiKey).toBe("AIza_TEST");
    expect(recovered.geminiModel).toBe("gemini-3.5-transcribe");
    expect(recovered.githubRepo).toBe("kamru1i/KahamaticPRO");
    expect(recovered.customPresets).toHaveLength(1);
    expect(recovered.customPresets[0].id).toBe("custom-legacy");
    expect("cut" in recovered.customPresets[0]).toBe(false);
    expect("focusSource" in recovered.customPresets[0].camera).toBe(false);
  });

  it("splits phrase tokens across word, chunk, card, and pipe modes & sanitizes BanglaMN tofu glyphs", () => {
    expect(splitPhraseTokens("বীজগণিত থেকেই প্রায় ৪৪% প্রশ্ন আসে", "word")).toHaveLength(6);
    expect(splitPhraseTokens("বীজগণিত থেকেই প্রায় ৪৪% প্রশ্ন আসে", "chunk").length).toBeGreaterThanOrEqual(2);
    expect(splitPhraseTokens("প্রথম অংশ | দ্বিতীয় অংশ", "chunk")).toEqual(["প্রথম অংশ", "দ্বিতীয় অংশ"]);
    expect(splitPhraseTokens("পূর্ণ বাক্য কার্ড", "card")).toEqual(["পূর্ণ বাক্য কার্ড"]);

    expect(detectBanglaMnTofu("অ্যাপ ডেভেলপমেন্ট")).toEqual(["অ্যা"]);
    const sanitized = sanitizeBanglaMnTofu("অ্যাপ ও অ্যাসেম্বলি");
    expect(sanitized.text).toBe("এপ ও এসেম্বলি");
    expect(sanitized.replacements).toBe(2);
  });

  it("normalizes all settings models exclusively to gemini-3.5-transcribe", () => {
    expect(normalizeGeminiModel("")).toBe(GEMINI_TRANSCRIBE_MODEL);
    expect(normalizeGeminiModel(undefined)).toBe(GEMINI_TRANSCRIBE_MODEL);
    expect(normalizeGeminiModel("gemini-2.5-flash")).toBe(GEMINI_TRANSCRIBE_MODEL);
    expect(normalizeGeminiModel("gemini-3.6-flash")).toBe(GEMINI_TRANSCRIBE_MODEL);
    expect(normalizeGeminiModel("gemini-4-hydrogen")).toBe(GEMINI_TRANSCRIBE_MODEL);
    expect(normalizeGeminiModel("gemini-3.5-transcribe")).toBe(GEMINI_TRANSCRIBE_MODEL);
  });

  it("decodes file:// CEP getSystemPath URIs into native OS filesystem paths", () => {
    expect(
      resolveCepSystemPath("file:///Users/kamrul/Library/Application%20Support/Adobe/CEP/extensions/com.kahamatic.pro")
    ).toBe("/Users/kamrul/Library/Application Support/Adobe/CEP/extensions/com.kahamatic.pro");
    expect(resolveCepSystemPath("file:///D:/Web%20Dev/KahamaticPRO/")).toBe("D:/Web Dev/KahamaticPRO");
  });
});

describe("7. Ghost-clip regression: chronological TrackItems sorting, Importer GUIDs, FrameRate & short I/O safety", () => {
  it("inserts mid-timeline kinetic text in strict chronological <Start> order with sequential Index and fixed Graphic ImplementationID", () => {
    const doc = readFixtureDoc();
    const frameTicks24 = TICKS_PER_SEC / 24n;

    // Populate early (10s) and late (30s) clips on V2 & V3 first
    injectKineticTextPhrase(doc, {
      sequenceId: SEQ_UID,
      frameWidth: 1920,
      frameHeight: 1080,
      frameTicks: frameTicks24,
      style: "clean-rise",
      fontPostScript: "BanglaMN-Bold",
      defaultFontSize: 80,
      defaultColorHex: "#F4AD00",
      words: [
        { word: "শুরু", startSec: 10.0, endSec: 12.0, posX: 0.3, posY: 0.8, widthPx: 150, heightPx: 80 },
        { word: "অংশ", startSec: 10.5, endSec: 12.0, posX: 0.5, posY: 0.8, widthPx: 140, heightPx: 80 },
      ],
    });
    injectKineticTextPhrase(doc, {
      sequenceId: SEQ_UID,
      frameWidth: 1920,
      frameHeight: 1080,
      frameTicks: frameTicks24,
      style: "clean-rise",
      fontPostScript: "BanglaMN-Bold",
      defaultFontSize: 80,
      defaultColorHex: "#F4AD00",
      words: [
        { word: "শেষ", startSec: 30.0, endSec: 32.0, posX: 0.3, posY: 0.8, widthPx: 150, heightPx: 80 },
        { word: "অংশ", startSec: 30.5, endSec: 32.0, posX: 0.5, posY: 0.8, widthPx: 140, heightPx: 80 },
      ],
    });

    // Now insert new phrase in the MIDDLE (17.5s..19.5s) — must land at Index="1", NOT appended at Index="2"!
    const midRes = injectKineticTextPhrase(doc, {
      sequenceId: SEQ_UID,
      frameWidth: 1920,
      frameHeight: 1080,
      frameTicks: frameTicks24,
      style: "clean-rise",
      fontPostScript: "BanglaMN-Bold",
      defaultFontSize: 80,
      defaultColorHex: "#F4AD00",
      words: [
        { word: "কম্পিউটার", startSec: 17.5, endSec: 19.5, posX: 0.32, posY: 0.8, widthPx: 260, heightPx: 80 },
        { word: "পারফরম্যান্স", startSec: 18.0, endSec: 19.5, posX: 0.54, posY: 0.8, widthPx: 300, heightPx: 80 },
      ],
    });
    expect(midRes.tracksUsed).toEqual([2, 3]);
    expect(() => doc.validateIntegrity()).not.toThrow();

    const { videoTrackGroup } = doc.findSequenceGroups(SEQ_UID);
    const tracks = doc.getVideoTracks(videoTrackGroup);
    for (const trackNum of [2, 3]) {
      const tis = doc.getClipTrackItemsContainer(tracks[trackNum - 1].trackEl)!;
      const refs = Array.from(tis.getElementsByTagName("TrackItem"));
      expect(refs).toHaveLength(3);
      expect(refs.map((r) => r.getAttribute("Index"))).toEqual(["0", "1", "2"]);
      const starts = refs.map((r) => {
        const it = doc.oid.get(r.getAttribute("ObjectRef") || "")!;
        return BigInt(it.getElementsByTagName("Start")[0].textContent || "0");
      });
      expect(starts[0] < starts[1] && starts[1] < starts[2]).toBe(true);
    }

    const xml = doc.serialize();
    // All 6 injected graphic Media nodes must keep Adobe's fixed Essential Graphics importer GUID
    const impMatches = xml.match(/<ImplementationID>42008e7a-de6f-4270-96de-7e287abb9b4b<\/ImplementationID>/g) || [];
    expect(impMatches.length).toBeGreaterThanOrEqual(6);
    expect(xml).toContain(`<FrameRate>${frameTicks24.toString()}</FrameRate>`);
    expect(xml).toContain(`<MediaFrameRate>${frameTicks24.toString()}</MediaFrameRate>`);
  });

  it("produces zero NaN/Infinity keyframes on ultra-short 1-frame text clips and clamped camera endpoints", () => {
    const doc = readFixtureDoc();
    injectKineticTextPhrase(doc, {
      sequenceId: SEQ_UID,
      frameWidth: 1080,
      frameHeight: 1920,
      frameTicks: FRAME_TICKS_30,
      style: "pop-bounce",
      fontPostScript: "BanglaMN-Bold",
      defaultFontSize: 80,
      defaultColorHex: "#F4AD00",
      words: [{ word: "এক", startSec: 2.0, endSec: 2.0 + 1 / 30, posX: 0.4, posY: 0.7, widthPx: 80, heightPx: 60 }],
    });
    injectKineticTextPhrase(doc, {
      sequenceId: SEQ_UID,
      frameWidth: 1080,
      frameHeight: 1920,
      frameTicks: FRAME_TICKS_30,
      style: "slide-whip",
      fontPostScript: "BanglaMN-Bold",
      defaultFontSize: 80,
      defaultColorHex: "#F4AD00",
      words: [{ word: "দুই", startSec: 3.0, endSec: 3.0 + 1 / 30, posX: 0.4, posY: 0.7, widthPx: 80, heightPx: 60 }],
    });
    const xml = doc.serialize();
    expect(xml).not.toContain("NaN");
    expect(xml).not.toContain("Infinity");

    const kfs = build8StepHermiteCameraKfs({
      segments: [
        { tlFrame: 0, useClipBase: true },
        { tlFrame: 10, scale: 130, posX: 0.55, posY: 0.45 },
        { tlFrame: 90, scale: 130, posX: 0.55, posY: 0.45 },
        { tlFrame: 95, scale: 130, posX: 0.55, posY: 0.45 },
      ],
      tlStartTicks: 0n,
      vcInTicks: 0n,
      vcOutTicks: 60n * FRAME_TICKS_30,
      frameTicks: FRAME_TICKS_30,
      baseScale: 100,
      basePos: [0.5, 0.5],
    });
    expect(kfs.scaleKf).not.toContain("NaN");
    expect(kfs.scaleKf).not.toContain("Infinity");
    expect(kfs.posKf).not.toContain("NaN");
    expect(kfs.posKf).not.toContain("Infinity");
  });

  it("normalizes aligned words on tight I/O windows and 29.97fps without overflow or aggressive lead-in chop", () => {
    const frameTicks2997 = 8475667200n;
    const inTicks = (32368n * frameTicks2997).toString(); // ~1080s at 29.97fps
    const outTicks = (32374n * frameTicks2997).toString(); // only 6 frames (~0.20s) wide!
    const inSec = Number(BigInt(inTicks)) / Number(TICKS_PER_SEC);
    const outSec = Number(BigInt(outTicks)) / Number(TICKS_PER_SEC);

    const normalized = normalizeAlignedWordsToIo({
      words: [
        { word: "w1", startSec: inSec + 0.15, endSec: outSec + 0.5, posX: 0.2, posY: 0.8, widthPx: 50, heightPx: 50 },
        { word: "w2", startSec: outSec + 0.1, endSec: outSec + 0.5, posX: 0.4, posY: 0.8, widthPx: 50, heightPx: 50 },
        { word: "w3", startSec: outSec + 0.2, endSec: outSec + 0.5, posX: 0.6, posY: 0.8, widthPx: 50, heightPx: 50 },
      ],
      inSec,
      outSec,
      frameTicks: frameTicks2997,
      inTicks,
      outTicks,
    });
    expect(normalized).toHaveLength(3);
    for (let i = 0; i < normalized.length; i++) {
      expect(normalized[i].startSec).toBeGreaterThanOrEqual(inSec - 1e-6);
      expect(normalized[i].startSec).toBeLessThan(normalized[i].endSec);
      expect(normalized[i].endSec).toBeCloseTo(outSec, 6);
      if (i > 0) expect(normalized[i].startSec).toBeGreaterThanOrEqual(normalized[i - 1].startSec);
    }
    // First word must NOT be chopped past 15% of tight I/O window
    expect(normalized[0].startSec - inSec).toBeLessThanOrEqual(0.05);
  });

  it("parses Gemini 429 retryDelay, extracts clean API error messages, and distinguishes auth-fatal errors", () => {
    expect(parseRetryDelayMs('{"details":[{"retryDelay":"34s"}]}')).toBe(34000);
    expect(parseRetryDelayMs("Quota exceeded. Please retry in 12.5s.")).toBe(12500);
    expect(parseRetryDelayMs("Unknown error")).toBeNull();

    expect(isAuthFatalError("Gemini HTTP 401: API_KEY_INVALID")).toBe(true);
    expect(isAuthFatalError("Gemini HTTP 403: Permission denied")).toBe(true);
    expect(isAuthFatalError("Gemini HTTP 429: RESOURCE_EXHAUSTED")).toBe(false);

    const formatted = formatGeminiErrorDetail(
      'Gemini HTTP 429: { "error": { "code": 429, "message": "You exceeded your current quota, limit: 0 for gemini-3.5-transcribe." } }'
    );
    expect(formatted).toBe("You exceeded your current quota, limit: 0 for gemini-3.5-transcribe.");
  });
});

describe("8. Auto Subtitle / Transcript generation, SRT export, re-chunking & single-track Kinetic Subtitle injection", () => {
  it("snaps cues to vDSP voiced spans, removes overlaps, re-chunks cleanly, and formats valid SRT/TXT", () => {
    const snapped = snapChunkCuesToVoicedSpans({
      rawCues: [
        { start_sec: 0.15, end_sec: 2.05, text: "প্রথম বাক্য এখানে" },
        { start_sec: 2.4, end_sec: 4.6, text: "দ্বিতীয় বাক্য এখানে" },
      ],
      chunkStartSec: 60.0,
      chunkDurSec: 10.0,
      voicedSpans: [
        { local_start: 0.25, local_end: 1.95 },
        { local_start: 2.5, local_end: 4.5 },
      ],
    });
    expect(snapped[0].startSec).toBeCloseTo(60.25, 3);
    expect(snapped[0].endSec).toBeCloseTo(61.95, 3);
    expect(snapped[1].startSec).toBeCloseTo(62.5, 3);

    const normalized = normalizeSubtitleCueList(
      [
        { id: "c2", startSec: 2.0, endSec: 4.0, text: "দ্বিতীয়" },
        { id: "c1", startSec: 0.5, endSec: 2.2, text: "প্রথম" },
      ],
      FRAME_TICKS_30
    );
    expect(normalized[0].text).toBe("প্রথম");
    expect(normalized[1].startSec).toBeGreaterThanOrEqual(normalized[0].endSec);

    const split = rechunkSubtitleCues(
      [{ id: "c1", startSec: 0, endSec: 6, text: "এক দুই তিন চার পাঁচ ছয়" }],
      2
    );
    expect(split.map((c) => c.text)).toEqual(["এক দুই", "তিন চার", "পাঁচ ছয়"]);
    expect(split[0].startSec).toBeCloseTo(0, 3);
    expect(split[2].endSec).toBeCloseTo(6, 3);

    expect(formatSrtTimestamp(3661.234)).toBe("01:01:01,234");
    const srt = formatSubtitlesAsSrt(split);
    expect(srt).toContain("1\n00:00:00,000 -->");
    expect(srt).toContain("এক দুই");
    expect(formatSubtitlesAsPlainText(split)).toContain("[00:00.0] এক দুই");
  });

  it("places sequential cue-by-cue kinetic subtitles cleanly on 1 single track (V2) with zero overlaps", () => {
    const doc = readFixtureDoc();
    const res = injectKineticTextPhrase(doc, {
      sequenceId: SEQ_UID,
      frameWidth: 1920,
      frameHeight: 1080,
      frameTicks: FRAME_TICKS_30,
      style: "pop-bounce",
      fontPostScript: "BanglaMN-Bold",
      defaultFontSize: 68,
      defaultColorHex: "#F4AD00",
      words: [
        { word: "প্রযুক্তির প্রিলিমিনারি", startSec: 0.0, endSec: 2.0, posX: 0.3, posY: 0.86, centerX: 0.5, centerY: 0.83, widthPx: 420, heightPx: 72 },
        { word: "অ্যানালিসিস ভিডিওতে", startSec: 2.0, endSec: 4.0, posX: 0.3, posY: 0.86, centerX: 0.5, centerY: 0.83, widthPx: 410, heightPx: 72 },
        { word: "আপনাদের সবাইকে", startSec: 4.0, endSec: 6.0, posX: 0.3, posY: 0.86, centerX: 0.5, centerY: 0.83, widthPx: 380, heightPx: 72 },
        { word: "স্বাগত জানাচ্ছি", startSec: 6.0, endSec: 8.0, posX: 0.3, posY: 0.86, centerX: 0.5, centerY: 0.83, widthPx: 360, heightPx: 72 },
      ],
    });
    expect(res.insertedCount).toBe(4);
    expect(res.tracksUsed).toEqual([2]);
    expect(() => doc.validateIntegrity()).not.toThrow();
  });

  it("decodes AE.ADBE Text FlatBuffers and restyles all or specifically selected clips in-place", () => {
    const base = hexToBytes(templatesData.h352BaseHex);
    const built = buildTextFlatBuffer("কম্পিউটার", "KohinoorBangla-Bold", 74, "#11CC88", base);
    const decoded = decodeTextFlatBuffer(built);
    expect(decoded).toEqual({
      word: "কম্পিউটার",
      fontPostScript: "KohinoorBangla-Bold",
      fontSize: 74,
      colorHex: "#11CC88",
    });

    const doc = readFixtureDoc();
    injectKineticTextPhrase(doc, {
      sequenceId: SEQ_UID,
      frameWidth: 1920,
      frameHeight: 1080,
      frameTicks: FRAME_TICKS_30,
      style: "clean-rise",
      fontPostScript: "BanglaMN-Bold",
      defaultFontSize: 68,
      defaultColorHex: "#F4AD00",
      words: [
        { word: "প্রথম", startSec: 1.0, endSec: 2.0, posX: 0.4, posY: 0.85, widthPx: 140, heightPx: 68 },
        { word: "দ্বিতীয়", startSec: 2.0, endSec: 3.0, posX: 0.4, posY: 0.85, widthPx: 150, heightPx: 68 },
      ],
    });

    // 1. Bulk restyle ONLY font family across all text clips (keeping existing size 68 & color #F4AD00)
    const bulkRes = restyleExistingTextClips(doc, {
      sequenceId: SEQ_UID,
      fontPostScript: "KohinoorBangla-Bold",
    });
    expect(bulkRes.updatedCount).toBe(2);

    // 2. Specific restyle ONLY color + size on the second clip (2.0s..3.0s on V2)
    const specRes = restyleExistingTextClips(doc, {
      sequenceId: SEQ_UID,
      targetClips: [
        {
          trackNum: 2,
          startTicks: (60n * FRAME_TICKS_30).toString(),
          endTicks: (90n * FRAME_TICKS_30).toString(),
        },
      ],
      fontSize: 92,
      colorHex: "#00FFAA",
    });
    expect(specRes.updatedCount).toBe(1);
    expect(() => doc.validateIntegrity()).not.toThrow();

    // Verify decoded FlatBuffers on both clips
    const skvNodes = Array.from(doc.root.getElementsByTagName("StartKeyframeValue"));
    const decodedAll = skvNodes
      .map((n) => decodeTextFlatBuffer(base64ToBytes((n.textContent || "").trim())))
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
    const first = decodedAll.find((d) => d.word === "প্রথম")!;
    const second = decodedAll.find((d) => d.word === "দ্বিতীয়")!;
    expect(first).toEqual({
      word: "প্রথম",
      fontPostScript: "KohinoorBangla-Bold",
      fontSize: 68,
      colorHex: "#F4AD00",
    });
    expect(second).toEqual({
      word: "দ্বিতীয়",
      fontPostScript: "KohinoorBangla-Bold",
      fontSize: 92,
      colorHex: "#00FFAA",
    });
  });
});

describe("9. Gemini 3.5 Transcribe native word timestamps, Undo/Redo snapshot history & safe text removal", () => {
  it("parses gemini-3.5-transcribe native wordTimestamp responses, splits on pauses/punctuation, and preserves word timings on re-split", () => {
    expect(parseProtobufSeconds("5.500s")).toBeCloseTo(5.5, 4);
    expect(parseProtobufSeconds("7s")).toBe(7);
    expect(parseProtobufSeconds("bad")).toBeNull();
    expect(buildLanguageCodesForTranscribe("bn")).toEqual(["bn-BD", "en-US"]);
    expect(buildLanguageCodesForTranscribe("en")).toEqual(["en-US"]);
    expect(buildLanguageCodesForTranscribe("auto")).toBeUndefined();

    const realStyleResp = {
      candidates: [
        {
          content: {
            parts: [
              {
                text: "কম্পিউটার ও আইসিটি। মূলত এমন একটি সাবজেক্ট যেখানে সিলেবাসের থেকেও",
                audioTranscription: {
                  text: "কম্পিউটার ও আইসিটি। মূলত এমন একটি সাবজেক্ট যেখানে সিলেবাসের থেকেও",
                  words: [
                    { word: "কম্পিউটার", startOffset: "5.500s", endOffset: "6.200s" },
                    { word: "ও", startOffset: "6.300s", endOffset: "6.500s" },
                    { word: "আইসিটি।", startOffset: "6.500s", endOffset: "7s" },
                    { word: "মূলত", startOffset: "7.500s", endOffset: "7.800s" },
                    { word: "এমন", startOffset: "7.800s", endOffset: "8s" },
                    { word: "একটি", startOffset: "8s", endOffset: "8.200s" },
                    { word: "সাবজেক্ট", startOffset: "8.200s", endOffset: "8.800s" },
                    { word: "যেখানে", startOffset: "9.400s", endOffset: "9.800s" },
                    { word: "সিলেবাসের", startOffset: "9.800s", endOffset: "10.500s" },
                    { word: "থেকেও", startOffset: "10.500s", endOffset: "11s" },
                  ],
                },
              },
            ],
          },
        },
      ],
    };

    const cues = parseGemini35TranscribeResponse(realStyleResp, 12.0, 4);
    expect(cues).toHaveLength(3);
    expect(cues[0].text).toBe("কম্পিউটার ও আইসিটি।");
    expect(cues[0].start_sec).toBeCloseTo(5.5, 3);
    expect(cues[0].end_sec).toBeCloseTo(7.0, 3);
    expect(cues[0].words).toHaveLength(3);
    expect(cues[1].text).toBe("মূলত এমন একটি সাবজেক্ট");
    expect(cues[1].start_sec).toBeCloseTo(7.5, 3);
    expect(cues[2].text).toBe("যেখানে সিলেবাসের থেকেও");
    expect(cues[2].start_sec).toBeCloseTo(9.4, 3);

    // Re-chunking a cue with native words must use exact word boundaries instead of proportional guess
    const resplit = rechunkSubtitleCues(
      [
        {
          id: "cue_1",
          startSec: 7.5,
          endSec: 8.8,
          text: "মূলত এমন একটি সাবজেক্ট",
          words: [
            { word: "মূলত", startSec: 7.5, endSec: 7.8 },
            { word: "এমন", startSec: 7.8, endSec: 8.0 },
            { word: "একটি", startSec: 8.0, endSec: 8.2 },
            { word: "সাবজেক্ট", startSec: 8.2, endSec: 8.8 },
          ],
        },
      ],
      2
    );
    expect(resplit).toHaveLength(2);
    expect(resplit[0].startSec).toBeCloseTo(7.5, 3);
    expect(resplit[0].endSec).toBeCloseTo(8.0, 3);
    expect(resplit[1].startSec).toBeCloseTo(8.0, 3);
    expect(resplit[1].endSec).toBeCloseTo(8.8, 3);
    expect(resplit[1].words?.map((w) => w.word)).toEqual(["একটি", "সাবজেক্ট"]);

    // Fallback text-only alignment distributes strictly over voiced spans (skipping silence gaps)
    const fallbackCues = alignTranscriptTextToVoicedSpans(
      "প্রথম অংশ এখানে দ্বিতীয় অংশ ওখানে",
      10.0,
      3,
      [
        { local_start: 1.0, local_end: 3.0 },
        { local_start: 6.0, local_end: 8.0 },
      ]
    );
    expect(fallbackCues.length).toBeGreaterThanOrEqual(2);
    expect(fallbackCues[0].start_sec).toBeGreaterThanOrEqual(1.0);
    expect(fallbackCues[fallbackCues.length - 1].end_sec).toBeLessThanOrEqual(8.01);
  });

  it("manages persistent per-project Undo/Redo snapshots safely with rollback, FIFO cap, and project isolation", () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "km_hist_test_"));
    const projA = path.join(tmpBase, "ProjectA.prproj");
    const projB = path.join(tmpBase, "ProjectB.prproj");
    const makeGzPrproj = (tag: string) =>
      zlib.gzipSync(Buffer.from(`<?xml version="1.0"?><PremiereData><Tag>${tag}</Tag></PremiereData>`, "utf8"));

    try {
      // Invalid/empty buffer must be rejected
      expect(() =>
        stageSnapshotFile(projA, Buffer.from("not-xml"), { label: "Bad", sequenceId: "s1", playheadTicks: "0" }, tmpBase)
      ).toThrow(/invalid or empty/i);

      // Failed hot-swap rollback discards staged snapshot without polluting history
      const failedStage = stageSnapshotFile(
        projA,
        makeGzPrproj("failed_edit"),
        { label: "Failed Edit", sequenceId: "s1", playheadTicks: "0" },
        tmpBase
      );
      expect(fs.existsSync(failedStage.filePath)).toBe(true);
      discardStagedSnapshot(failedStage);
      expect(fs.existsSync(failedStage.filePath)).toBe(false);
      expect(getHistoryStatus(projA, tmpBase).canUndo).toBe(false);

      // Push 4 edits with maxEntries=3 -> FIFO cap must keep latest 3 and delete oldest file on disk
      const snapFiles: string[] = [];
      for (let i = 1; i <= 4; i++) {
        const st = stageSnapshotFile(
          projA,
          makeGzPrproj(`before_op_${i}`),
          { label: `Op ${i}`, sequenceId: "seq-a", playheadTicks: String(i * 1000) },
          tmpBase
        );
        snapFiles.push(st.filePath);
        commitUndoSnapshot(projA, st.entry, tmpBase, 3);
      }
      expect(fs.existsSync(snapFiles[0])).toBe(false); // Oldest pruned from disk!
      expect(fs.existsSync(snapFiles[3])).toBe(true);

      const stAfter4 = getHistoryStatus(projA, tmpBase);
      expect(stAfter4.undoCount).toBe(3);
      expect(stAfter4.nextUndoLabel).toBe("Op 4");
      expect(stAfter4.canRedo).toBe(false);

      // Project B remains 100% isolated from Project A
      expect(getHistoryStatus(projB, tmpBase).undoCount).toBe(0);

      // Perform Undo: save current live state to Redo stack, restore Op 4 pre-state
      const undoTarget = peekUndoEntry(projA, tmpBase)!;
      expect(undoTarget.entry.label).toBe("Op 4");
      expect(zlib.gunzipSync(fs.readFileSync(undoTarget.filePath)).toString("utf8")).toContain("before_op_4");

      const redoSnap = stageSnapshotFile(
        projA,
        makeGzPrproj("live_state_with_manual_edits"),
        { label: undoTarget.entry.label, sequenceId: "seq-a", playheadTicks: "9999" },
        tmpBase
      );
      const afterUndo = commitUndoTransition(projA, undoTarget.entry.id, redoSnap.entry, tmpBase, 3);
      expect(afterUndo.undoCount).toBe(2);
      expect(afterUndo.nextUndoLabel).toBe("Op 3");
      expect(afterUndo.redoCount).toBe(1);
      expect(afterUndo.nextRedoLabel).toBe("Op 4");
      expect(fs.existsSync(undoTarget.filePath)).toBe(false); // Consumed undo snapshot cleaned up

      // Perform Redo: restore live state with manual edits intact
      const redoTarget = peekRedoEntry(projA, tmpBase)!;
      expect(zlib.gunzipSync(fs.readFileSync(redoTarget.filePath)).toString("utf8")).toContain(
        "live_state_with_manual_edits"
      );
      const undoAgainSnap = stageSnapshotFile(
        projA,
        makeGzPrproj("state_before_redo"),
        { label: redoTarget.entry.label, sequenceId: "seq-a", playheadTicks: "4000" },
        tmpBase
      );
      const afterRedo = commitRedoTransition(projA, redoTarget.entry.id, undoAgainSnap.entry, tmpBase, 3);
      expect(afterRedo.undoCount).toBe(3);
      expect(afterRedo.redoCount).toBe(0);
      expect(afterRedo.nextUndoLabel).toBe("Op 4");

      // Starting a new edit after Undo must clear Redo branch & delete redo file on disk
      const undo2 = peekUndoEntry(projA, tmpBase)!;
      const redo2 = stageSnapshotFile(
        projA,
        makeGzPrproj("redo_branch_to_clear"),
        { label: undo2.entry.label, sequenceId: "seq-a", playheadTicks: "0" },
        tmpBase
      );
      commitUndoTransition(projA, undo2.entry.id, redo2.entry, tmpBase, 3);
      expect(fs.existsSync(redo2.filePath)).toBe(true);

      const newBranch = stageSnapshotFile(
        projA,
        makeGzPrproj("new_branch"),
        { label: "Op 5", sequenceId: "seq-a", playheadTicks: "5000" },
        tmpBase
      );
      const afterNew = commitUndoSnapshot(projA, newBranch.entry, tmpBase, 3);
      expect(afterNew.redoCount).toBe(0);
      expect(afterNew.nextUndoLabel).toBe("Op 5");
      expect(fs.existsSync(redo2.filePath)).toBe(false);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});

describe("10. Flow-style Cubic-Bezier Easing Engine & Premiere Keyframe Applier", () => {
  it("evaluates Flow presets, cubic-bezier math, SVG paths, and exact Premiere Bezier handle conversion", () => {
    expect(FLOW_PRESETS.length).toBeGreaterThanOrEqual(14);
    const expoOut = resolveFlowPresetCurve("expo", "out");
    expect(expoOut.kind).toBe("bezier");
    expect(evaluateCubicBezier(0, expoOut.x1, expoOut.y1, expoOut.x2, expoOut.y2)).toBe(0);
    expect(evaluateCubicBezier(1, expoOut.x1, expoOut.y1, expoOut.x2, expoOut.y2)).toBe(1);
    // Expo Out accelerates fast: at u=0.25 value is already well above 0.5
    expect(evaluateCubicBezier(0.25, expoOut.x1, expoOut.y1, expoOut.x2, expoOut.y2)).toBeGreaterThan(0.65);

    const handles = bezierToPremiereHandles({ x1: 0.75, y1: 0, x2: 0.15, y2: 1, dtSec: 1.0, dv: 100 });
    expect(handles.outInfluence).toBeCloseTo(0.75, 4);
    expect(handles.inInfluence).toBeCloseTo(0.85, 4);
    expect(handles.outSlope).toBeCloseTo(0, 4);
    expect(handles.inSlope).toBeCloseTo(0, 4);

    // Overshoot (Back Out) produces negative incoming slope on scalar value curves
    const backOut = resolveFlowPresetCurve("back", "out");
    const backH = bezierToPremiereHandles({
      x1: backOut.x1,
      y1: backOut.y1,
      x2: backOut.x2,
      y2: backOut.y2,
      dtSec: 1.0,
      dv: 50,
    });
    expect(backH.outSlope).toBeGreaterThan(50);

    // Bounce & Elastic hit endpoints cleanly and oscillate smoothly in between
    const bounce = resolveFlowPresetCurve("bounce", "out");
    expect(evaluateFlowCurve(bounce, 0)).toBe(0);
    expect(evaluateFlowCurve(bounce, 1)).toBe(1);
    const elastic = resolveFlowPresetCurve("elastic", "out");
    const elasticPeak = Math.max(...[0.1, 0.15, 0.2, 0.25].map((u) => evaluateFlowCurve(elastic, u)));
    expect(elasticPeak).toBeGreaterThan(1.1); // true elastic overshoot!
    expect(buildFlowCurveSvgPath(expoOut, 260, 152)).toContain("C ");
  });

  it("applies native Bezier Flow easing to multi-keyframe clips, preserves flat holds, respects I/O scope, and bakes Bounce/Elastic cleanly", () => {
    const doc = readFixtureDoc();
    const { videoTrackGroup } = doc.findSequenceGroups(SEQ_UID);
    const v1Track = doc.getVideoTracks(videoTrackGroup)[0].trackEl;
    const clip0Iv = doc.getTrackItemIntervals(v1Track)[0];
    const sc = doc.oid.get(clip0Iv.itemEl.getElementsByTagName("SubClip")[0]?.getAttribute("ObjectRef") || "")!;
    const vc = doc.oid.get(sc.getElementsByTagName("Clip")[0]?.getAttribute("ObjectRef") || "")!;
    const vcIn = BigInt(vc.getElementsByTagName("InPoint")[0]?.textContent?.trim() || "0");
    const ch = doc.oid.get(clip0Iv.itemEl.getElementsByTagName("Components")[0]?.getAttribute("ObjectRef") || "")!;
    const mot = Array.from(ch.getElementsByTagName("Component"))
      .map((c) => doc.oid.get(c.getAttribute("ObjectRef") || ""))
      .find((c) => c && c.getElementsByTagName("MatchName")[0]?.textContent?.trim() === "AE.ADBE Motion")!;
    const pRefs = Array.from(mot.getElementsByTagName("Param"));
    const pPos = doc.oid.get(pRefs[0].getAttribute("ObjectRef") || "")!;
    const pScale = doc.oid.get(pRefs[1].getAttribute("ObjectRef") || "")!;

    // Set 4 linear keyframes in clip-local source ticks: ramp in (0..1s) -> FLAT HOLD (1..3s) -> ramp out (3..4s)
    const t0 = vcIn;
    const t1 = vcIn + 30n * FRAME_TICKS_30;
    const t2 = vcIn + 90n * FRAME_TICKS_30;
    const t3 = vcIn + 120n * FRAME_TICKS_30;
    doc.setParamTimeVarying(
      pScale,
      `${t0},100.,0,0,0,0.166667,0,0.166667;${t1},145.,0,0,0,0.166667,0,0.166667;${t2},145.,0,0,0,0.166667,0,0.166667;${t3},100.,0,0,0,0.166667,0,0.166667;`
    );
    doc.setParamTimeVarying(
      pPos,
      `${t0},0.5:0.5,0,0,0,0.166667,0,0.166667,5,4,0,0,0,0;${t1},0.3:0.7,0,0,0,0.166667,0,0.166667,5,4,0,0,0,0;${t2},0.3:0.7,0,0,0,0.166667,0,0.166667,5,4,0,0,0,0;${t3},0.5:0.5,0,0,0,0.166667,0,0.166667,5,4,0,0,0,0;`
    );

    const target = [{ trackNum: 1, startTicks: clip0Iv.start.toString(), endTicks: clip0Iv.end.toString() }];

    // 1. Apply Quint (In & Out) to ALL keyframes -> native 4 Bezier keyframes preserved & middle hold stays 0-slope flat!
    const quintCurve = resolveFlowPresetCurve("quint", "inout");
    const res1 = applyEasingToClipKeyframes(doc, {
      sequenceId: SEQ_UID,
      targetClips: target,
      curve: quintCurve,
      scope: "all",
    });
    expect(res1.updatedClips).toBe(1);
    expect(res1.updatedParams).toBe(2);
    expect(res1.updatedSegments).toBe(6);

    const scaleTokens = pScale.getElementsByTagName("Keyframes")[0].textContent!.split(";").filter(Boolean);
    expect(scaleTokens).toHaveLength(4); // Exact 4 keyframes preserved!
    // K0 outgoing influence matches Quint In-Out x1 (0.83) with interpType=5
    const k0 = scaleTokens[0].split(",");
    expect(k0[2]).toBe("5");
    expect(parseFloat(k0[7])).toBeCloseTo(0.83, 2);
    // K1 -> K2 is a flat hold (145 -> 145): K1 outSlope & K2 inSlope must be 0 (no hold wobble!)
    const k1 = scaleTokens[1].split(",");
    const k2 = scaleTokens[2].split(",");
    expect(parseFloat(k1[6])).toBeCloseTo(0, 5);
    expect(parseFloat(k2[4])).toBeCloseTo(0, 5);

    // 2. Apply Linear ONLY inside timeline I/O (0..1s) on Scale -> only first segment becomes Linear (interpType=0)
    const resIo = applyEasingToClipKeyframes(doc, {
      sequenceId: SEQ_UID,
      targetClips: target,
      curve: resolveFlowPresetCurve("linear", "inout"),
      scope: "io",
      inTicks: clip0Iv.start.toString(),
      outTicks: (clip0Iv.start + 30n * FRAME_TICKS_30).toString(),
      paramFilters: [{ componentMatchName: "AE.ADBE Motion", paramName: "Scale" }],
    });
    expect(resIo.updatedParams).toBe(1);
    expect(resIo.updatedSegments).toBe(1); // Only segment 0 (0..1s), zero bleed into flat hold!
    const scaleAfterIo = pScale.getElementsByTagName("Keyframes")[0].textContent!.split(";").filter(Boolean);
    expect(scaleAfterIo[0].split(",")[2]).toBe("0"); // First segment is now Linear
    expect(scaleAfterIo[3].split(",")[2]).toBe("5"); // Last segment remains Bezier!

    // 3. Apply Elastic (Out) on Scale -> cleanly bakes smooth elastic subdivisions on moving segments without NaN
    const resElastic = applyEasingToClipKeyframes(doc, {
      sequenceId: SEQ_UID,
      targetClips: target,
      curve: resolveFlowPresetCurve("elastic", "out"),
      scope: "all",
      paramFilters: [{ componentMatchName: "AE.ADBE Motion", paramName: "Scale" }],
    });
    expect(resElastic.updatedParams).toBe(1);
    const elasticXml = pScale.getElementsByTagName("Keyframes")[0].textContent!;
    expect(elasticXml.split(";").filter(Boolean).length).toBeGreaterThan(20);
    expect(elasticXml).not.toContain("NaN");
    expect(elasticXml).not.toContain("Infinity");
    expect(() => doc.validateIntegrity()).not.toThrow();
  });
});

describe("11. Multi-Stop I/O Zoom+Pan & Live Post-Apply Zoomed Pan (Stay Zoomed)", () => {
  const mkClip0 = (endSec = 6.7) => ({
    idx: 0,
    name: "clip0",
    mediaPath: "a.mp4",
    startTicks: "0",
    endTicks: String(BigInt(Math.round(endSec * 30)) * FRAME_TICKS_30),
    inTicks: "0",
    outTicks: String(BigInt(Math.round(endSec * 30)) * FRAME_TICKS_30),
    startSec: 0,
    endSec,
    inSec: 0,
    outSec: endSec,
  });

  it("builds multi-stop zoom-in -> pan -> pan -> zoom-out keyframes inside I/O cleanly on a pre-zoomed 121% clip without zooming out between stops", () => {
    const doc = readFixtureDoc(); // fixture clip 0 is 6.7s long and has base Scale=121%
    const moves = buildManualIoMoves({
      ctx: {
        v1Clips: [mkClip0(6.7)],
        inSec: 0.5,
        outSec: 6.2,
        fps: 30,
        fpsExact: 30,
        frameTicks: FRAME_TICKS_30.toString(),
        v1Transitions: [],
      },
      targetNormX: 0.88,
      targetNormY: 0.12,
      zoomScalePct: 145,
      transitionSec: 0.35,
      usePremiereAnchor: false,
      panStops: [
        { id: "p1", tlSec: 2.2, targetNormX: 0.12, targetNormY: 0.88 },
        { id: "p2", tlSec: 4.1, targetNormX: 0.12, targetNormY: 0.12 },
      ],
    });
    expect(moves).toHaveLength(1);
    expect(moves[0].segments.length).toBeGreaterThanOrEqual(8);

    const applied = injectCameraMoves(doc, {
      sequenceId: SEQ_UID,
      frameTicks: FRAME_TICKS_30,
      moves,
      easeStyle: "smooth",
    });
    expect(applied).toBe(1);
    expect(() => doc.validateIntegrity()).not.toThrow();

    const { videoTrackGroup } = doc.findSequenceGroups(SEQ_UID);
    const v1Track = doc.getVideoTracks(videoTrackGroup)[0].trackEl;
    const clip0Iv = doc.getTrackItemIntervals(v1Track)[0];
    const ch = doc.oid.get(clip0Iv.itemEl.getElementsByTagName("Components")[0]?.getAttribute("ObjectRef") || "")!;
    const mot = Array.from(ch.getElementsByTagName("Component"))
      .map((c) => doc.oid.get(c.getAttribute("ObjectRef") || ""))
      .find((c) => c && c.getElementsByTagName("MatchName")[0]?.textContent?.trim() === "AE.ADBE Motion")!;
    const pRefs = Array.from(mot.getElementsByTagName("Param"));
    const pPos = doc.oid.get(pRefs[0].getAttribute("ObjectRef") || "")!;
    const pScale = doc.oid.get(pRefs[1].getAttribute("ObjectRef") || "")!;
    const scaleKfs = pScale.getElementsByTagName("Keyframes")[0].textContent!.split(";").filter(Boolean);
    const posKfs = pPos.getElementsByTagName("Keyframes")[0].textContent!.split(";").filter(Boolean);

    expect(scaleKfs.join(";")).not.toContain("NaN");
    expect(posKfs.join(";")).not.toContain("NaN");

    // Verify strictly increasing ticks and scale starts/ends at clip's 121% base while staying at 145% across both intermediate pans!
    let prevTick = -1n;
    const scales = scaleKfs.map((tok) => {
      const parts = tok.split(",");
      const tk = BigInt(parts[0]);
      expect(tk).toBeGreaterThan(prevTick);
      prevTick = tk;
      return parseFloat(parts[1]);
    });
    expect(scales[0]).toBeCloseTo(121, 1);
    expect(scales[scales.length - 1]).toBeCloseTo(121, 1);
    // Middle keyframes between zoom-in and zoom-out stay at 145% (never drop back to 121%)
    const midScales = scales.slice(9, scales.length - 9);
    expect(midScales.length).toBeGreaterThan(10);
    for (const s of midScales) {
      expect(s).toBeCloseTo(145, 1);
    }
  });

  it("splices a live zoomed pan at playhead inside an existing zoomed hold, preserves later zooms, and guards unzoomed playhead", () => {
    const doc = readFixtureDoc();
    const { videoTrackGroup } = doc.findSequenceGroups(SEQ_UID);
    const v1Track = doc.getVideoTracks(videoTrackGroup)[0].trackEl;
    const clip0Iv = doc.getTrackItemIntervals(v1Track)[0];
    const ch = doc.oid.get(clip0Iv.itemEl.getElementsByTagName("Components")[0]?.getAttribute("ObjectRef") || "")!;
    const mot = Array.from(ch.getElementsByTagName("Component"))
      .map((c) => doc.oid.get(c.getAttribute("ObjectRef") || ""))
      .find((c) => c && c.getElementsByTagName("MatchName")[0]?.textContent?.trim() === "AE.ADBE Motion")!;
    const pRefs = Array.from(mot.getElementsByTagName("Param"));
    const pPos = doc.oid.get(pRefs[0].getAttribute("ObjectRef") || "")!;
    const pScale = doc.oid.get(pRefs[1].getAttribute("ObjectRef") || "")!;
    const pAnchor = doc.oid.get(pRefs[5].getAttribute("ObjectRef") || "")!;
    // Start from standard 100% / (0.5, 0.5) base framing
    doc.setParamStatic(pPos, "-91445760000000000,0.5:0.5,0,0,0,0,0,0,5,4,0,0,0,0");
    doc.setParamStatic(pAnchor, "-91445760000000000,0.5:0.5,0,0,0,0,0,0,5,4,0,0,0,0");
    doc.setParamStatic(pScale, "-91445760000000000,100.,0,0,0,0,0,0");

    // Apply Zoom #1 (0.5s..3.5s, Top-Right at 145%) and Zoom #2 (4.5s..6.2s, Center at 130%) on the same 6.7s clip
    const zoom1 = buildManualIoMoves({
      ctx: {
        v1Clips: [mkClip0(6.7)],
        inSec: 0.5,
        outSec: 3.5,
        fps: 30,
        fpsExact: 30,
        frameTicks: FRAME_TICKS_30.toString(),
        v1Transitions: [],
      },
      targetNormX: 0.88,
      targetNormY: 0.12,
      zoomScalePct: 145,
      transitionSec: 0.35,
      usePremiereAnchor: false,
    });
    injectCameraMoves(doc, { sequenceId: SEQ_UID, frameTicks: FRAME_TICKS_30, moves: zoom1, easeStyle: "smooth" });

    const zoom2 = buildManualIoMoves({
      ctx: {
        v1Clips: [mkClip0(6.7)],
        inSec: 4.5,
        outSec: 6.2,
        fps: 30,
        fpsExact: 30,
        frameTicks: FRAME_TICKS_30.toString(),
        v1Transitions: [],
      },
      targetNormX: 0.5,
      targetNormY: 0.5,
      zoomScalePct: 130,
      transitionSec: 0.3,
      usePremiereAnchor: false,
    });
    injectCameraMoves(doc, { sequenceId: SEQ_UID, frameTicks: FRAME_TICKS_30, moves: zoom2, easeStyle: "smooth" });

    // Attempting to pan at 0.2s (unzoomed!) must throw a helpful error
    expect(() =>
      injectZoomedPanMove(doc, {
        sequenceId: SEQ_UID,
        clipIdx: 0,
        frameTicks: FRAME_TICKS_30,
        panStartTlFrame: 6, // 0.2s
        transitionSec: 0.35,
        targetViewportX: 0.12,
        targetViewportY: 0.88,
        easeStyle: "smooth",
      })
    ).toThrow(/not inside a zoomed section/i);

    // Now splice a live zoomed pan at 1.8s (frame 54) inside Zoom #1 -> slide to Bottom-Left (0.12, 0.88)
    const panRes = injectZoomedPanMove(doc, {
      sequenceId: SEQ_UID,
      clipIdx: 0,
      frameTicks: FRAME_TICKS_30,
      panStartTlFrame: 54, // 1.8s
      transitionSec: 0.35,
      targetViewportX: 0.12,
      targetViewportY: 0.88,
      easeStyle: "smooth",
    });
    expect(panRes.applied).toBe(true);
    expect(panRes.panScale).toBeCloseTo(145, 1);
    // Clamped Bottom-Left at 145% scale pushes Position to (+0.725, +0.275)
    expect(panRes.clampedPos[0]).toBeCloseTo(0.725, 3);
    expect(panRes.clampedPos[1]).toBeCloseTo(0.275, 3);
    expect(() => doc.validateIntegrity()).not.toThrow();

    const scaleTokens = pScale.getElementsByTagName("Keyframes")[0].textContent!.split(";").filter(Boolean);
    const posTokens = pPos.getElementsByTagName("Keyframes")[0].textContent!.split(";").filter(Boolean);

    // Strictly monotonic timestamps with zero NaN
    let prevT = -1n;
    for (const tok of scaleTokens) {
      const tk = BigInt(tok.split(",")[0]);
      expect(tk).toBeGreaterThan(prevT);
      prevT = tk;
    }
    // Zoom #2 (130%) at 4.5s..6.2s must still be preserved!
    expect(scaleTokens.some((t) => Math.abs(parseFloat(t.split(",")[1]) - 130) < 0.2)).toBe(true);
    // New Bottom-Left position (0.725:0.275) is present in Position keyframes, AND earlier Top-Right (0.275:0.725) is kept!
    const parsedPos = posTokens.map((t) => t.split(",")[1].split(":").map(Number));
    expect(parsedPos.some(([x, y]) => Math.abs(x - 0.275) < 0.002 && Math.abs(y - 0.725) < 0.002)).toBe(true);
    expect(parsedPos.some(([x, y]) => Math.abs(x - 0.725) < 0.002 && Math.abs(y - 0.275) < 0.002)).toBe(true);
  });

  it("clears timeline In & Out points cleanly in ES3 ExtendScript (via projectItem.clearIn/Out and -400000 fallback)", () => {
    const jsxSrc = fs.readFileSync(path.resolve(__dirname, "..", "cep", "jsx", "hostscript.jsx"), "utf8");
    let inPt = 12.5;
    let outPt = 28.0;
    const mockSeq = {
      sequenceID: "seq-io-test",
      getInPoint: () => String(inPt),
      getOutPoint: () => String(outPt),
      setInPoint: (v: number) => {
        inPt = Number(v);
      },
      setOutPoint: (v: number) => {
        outPt = Number(v);
      },
      projectItem: {
        clearInPoint: () => {
          inPt = -400000;
        },
        clearOutPoint: () => {
          outPt = -400000;
        },
      },
    };
    const sandbox: Record<string, any> = {
      JSON: undefined,
      $: { os: "Macintosh" },
      app: {
        project: {
          sequences: { numSequences: 1, 0: mockSeq },
          activeSequence: mockSeq,
        },
      },
    };
    vm.runInNewContext(jsxSrc, sandbox);

    // 1. Native projectItem clearInPoint/clearOutPoint path
    const raw1 = sandbox.$._Kahamatic.clearSequenceInOut("seq-io-test");
    expect(raw1).not.toMatch(/^ERROR:/);
    expect(JSON.parse(raw1)).toEqual({ ok: true, inPoint: "-400000", outPoint: "-400000" });

    // 2. Fallback -400000 sentinel path when projectItem is absent
    inPt = 5.0;
    outPt = 15.0;
    (mockSeq as any).projectItem = null;
    const raw2 = sandbox.$._Kahamatic.clearSequenceInOut("seq-io-test");
    expect(JSON.parse(raw2)).toEqual({ ok: true, inPoint: "-400000", outPoint: "-400000" });
  });

  it("relocates Premiere Anchor Point with zero frame shift on BOTH static and keyframed clips and canonicalizes cleanly on next zoom", () => {
    const jsxSrc = fs.readFileSync(path.resolve(__dirname, "..", "cep", "jsx", "hostscript.jsx"), "utf8");
    let posVal = [0.54, 0.48];
    let ancVal = [0.5, 0.5];
    let scVal = 120;
    let posTv = false;
    let scTv = false;
    let ancTv = false;

    const keyTimes = [{ seconds: 1.0 }, { seconds: 2.0 }];
    const posAtKey: Record<number, number[]> = { 1.0: [0.5, 0.5], 2.0: [0.275, 0.725] };
    const scAtKey: Record<number, number> = { 1.0: 100, 2.0: 145 };

    const mockSeq = {
      sequenceID: "seq-anc-test",
      getPlayerPosition: () => ({ seconds: 2.0 }),
      videoTracks: {
        numTracks: 1,
        0: {
          clips: {
            numItems: 1,
            0: {
              start: { seconds: 0 },
              end: { seconds: 10 },
              components: {
                numItems: 1,
                0: {
                  matchName: "AE.ADBE Motion",
                  properties: {
                    numItems: 6,
                    0: {
                      displayName: "Position",
                      isTimeVarying: () => posTv,
                      getValue: () => posVal,
                      setValue: (v: number[]) => { posVal = v; },
                      getKeys: () => keyTimes,
                      getValueAtKey: (t: { seconds: number }) => posAtKey[t.seconds],
                      setValueAtKey: (t: { seconds: number }, v: number[]) => { posAtKey[t.seconds] = v; },
                    },
                    1: {
                      displayName: "Scale",
                      isTimeVarying: () => scTv,
                      getValue: () => scVal,
                      setValue: (v: number) => { scVal = v; },
                      getValueAtTime: (t: { seconds: number }) => scAtKey[t.seconds] ?? scVal,
                    },
                    2: { displayName: "Scale Width", isTimeVarying: () => false, getValue: () => 100 },
                    3: { displayName: "Uniform Scale", isTimeVarying: () => false, getValue: () => true },
                    4: { displayName: "Rotation", isTimeVarying: () => false, getValue: () => 0 },
                    5: {
                      displayName: "Anchor Point",
                      isTimeVarying: () => ancTv,
                      getValue: () => ancVal,
                      setValue: (v: number[]) => { ancVal = v; },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };
    const sandbox: Record<string, any> = {
      JSON: undefined,
      $: { os: "Macintosh" },
      app: {
        project: {
          sequences: { numSequences: 1, 0: mockSeq },
          activeSequence: mockSeq,
        },
      },
    };
    vm.runInNewContext(jsxSrc, sandbox);

    // 1. Static 120% pre-zoomed clip -> zero frame shift!
    const res1 = JSON.parse(sandbox.$._Kahamatic.setClipAnchorPoint(0.88, 0.12, "seq-anc-test"));
    expect(res1.ok).toBe(true);
    expect(res1.synced).toBe(true);
    expect(posVal[0]).toBeCloseTo(0.88, 4);
    expect(posVal[1]).toBeCloseTo(0.12, 4);
    expect(posVal[0] + 1.2 * (0.5 - ancVal[0])).toBeCloseTo(0.54, 4);
    expect(posVal[1] + 1.2 * (0.5 - ancVal[1])).toBeCloseTo(0.48, 4);

    // 2. Keyframed clip (posTv=true, scTv=true, ancTv=false) -> shifts ALL Position keyframes by s_k*dAnc!
    ancVal = [0.5, 0.5];
    posTv = true;
    scTv = true;
    const res2 = JSON.parse(sandbox.$._Kahamatic.setClipAnchorPoint(0.88, 0.88, "seq-anc-test"));
    expect(res2.ok).toBe(true);
    expect(res2.synced).toBe(true);
    expect(ancVal[0]).toBeCloseTo(0.88, 4);
    expect(ancVal[1]).toBeCloseTo(0.88, 4);
    // At t=1.0s (100%): screen center stays locked at (0.5, 0.5)
    expect(posAtKey[1.0][0] + 1.0 * (0.5 - ancVal[0])).toBeCloseTo(0.5, 4);
    expect(posAtKey[1.0][1] + 1.0 * (0.5 - ancVal[1])).toBeCloseTo(0.5, 4);
    // At t=2.0s (145% zoomed): screen center stays locked at (0.275, 0.725)!
    expect(posAtKey[2.0][0] + 1.45 * (0.5 - ancVal[0])).toBeCloseTo(0.275, 4);
    expect(posAtKey[2.0][1] + 1.45 * (0.5 - ancVal[1])).toBeCloseTo(0.725, 4);

    // 3. Round-trip with injectCameraMoves: shifted existing Position keyframes canonicalize back cleanly!
    const doc = readFixtureDoc();
    const { videoTrackGroup } = doc.findSequenceGroups(SEQ_UID);
    const v1Track = doc.getVideoTracks(videoTrackGroup)[0].trackEl;
    const clip0Iv = doc.getTrackItemIntervals(v1Track)[0];
    const ch = doc.oid.get(clip0Iv.itemEl.getElementsByTagName("Components")[0]?.getAttribute("ObjectRef") || "")!;
    const mot = Array.from(ch.getElementsByTagName("Component"))
      .map((c) => doc.oid.get(c.getAttribute("ObjectRef") || ""))
      .find((c) => c && c.getElementsByTagName("MatchName")[0]?.textContent?.trim() === "AE.ADBE Motion")!;
    const pRefs = Array.from(mot.getElementsByTagName("Param"));
    const pPos = doc.oid.get(pRefs[0].getAttribute("ObjectRef") || "")!;
    const pScale = doc.oid.get(pRefs[1].getAttribute("ObjectRef") || "")!;
    const pAnchor = doc.oid.get(pRefs[5].getAttribute("ObjectRef") || "")!;
    doc.setParamStatic(pPos, "-91445760000000000,0.5:0.5,0,0,0,0,0,0,5,4,0,0,0,0");
    doc.setParamStatic(pAnchor, "-91445760000000000,0.5:0.5,0,0,0,0,0,0,5,4,0,0,0,0");
    doc.setParamStatic(pScale, "-91445760000000000,100.,0,0,0,0,0,0");

    // Apply Zoom #1 (0.5s..2.5s, Top-Right 145%)
    const z1 = buildManualIoMoves({
      ctx: {
        v1Clips: [mkClip0(6.7)],
        inSec: 0.5,
        outSec: 2.5,
        fps: 30,
        fpsExact: 30,
        frameTicks: FRAME_TICKS_30.toString(),
        v1Transitions: [],
      },
      targetNormX: 0.88,
      targetNormY: 0.12,
      zoomScalePct: 145,
      transitionSec: 0.3,
      usePremiereAnchor: false,
    });
    injectCameraMoves(doc, { sequenceId: SEQ_UID, frameTicks: FRAME_TICKS_30, moves: z1, easeStyle: "smooth" });

    // Simulate setClipAnchorPoint shifting Anchor to (0.88, 0.88) and shifting ALL Position keyframes
    const scList = pScale.getElementsByTagName("Keyframes")[0].textContent!.split(";").filter(Boolean);
    const psList = pPos.getElementsByTagName("Keyframes")[0].textContent!.split(";").filter(Boolean);
    const shiftedPs = psList
      .map((tok, idx) => {
        const parts = tok.split(",");
        const [px, py] = parts[1].split(":").map(Number);
        const s = parseFloat(scList[idx].split(",")[1]) / 100;
        parts[1] = `${(px + s * 0.38).toFixed(6)}:${(py + s * 0.38).toFixed(6)}`;
        return parts.join(",");
      })
      .join(";") + ";";
    doc.setParamStatic(pAnchor, "-91445760000000000,0.88:0.88,0,0,0,0,0,0,5,4,0,0,0,0");
    doc.setParamTimeVarying(pPos, shiftedPs);

    // Apply Zoom #2 (3.5s..5.5s, Bottom-Right 145%) -> Zoom #1 must un-shift back to exact (0.275, 0.725)!
    const z2 = buildManualIoMoves({
      ctx: {
        v1Clips: [mkClip0(6.7)],
        inSec: 3.5,
        outSec: 5.5,
        fps: 30,
        fpsExact: 30,
        frameTicks: FRAME_TICKS_30.toString(),
        v1Transitions: [],
      },
      targetNormX: 0.88,
      targetNormY: 0.88,
      zoomScalePct: 145,
      transitionSec: 0.3,
      usePremiereAnchor: false,
    });
    injectCameraMoves(doc, { sequenceId: SEQ_UID, frameTicks: FRAME_TICKS_30, moves: z2, easeStyle: "smooth" });

    const finalPos = pPos
      .getElementsByTagName("Keyframes")[0]
      .textContent!.split(";")
      .filter(Boolean)
      .map((t) => t.split(",")[1].split(":").map(Number));
    // Zoom #1 Top-Right (0.275, 0.725) AND Zoom #2 Bottom-Right (0.275, 0.275) both preserved!
    expect(finalPos.some(([x, y]) => Math.abs(x - 0.275) < 0.002 && Math.abs(y - 0.725) < 0.002)).toBe(true);
    expect(finalPos.some(([x, y]) => Math.abs(x - 0.275) < 0.002 && Math.abs(y - 0.275) < 0.002)).toBe(true);
    expect(() => doc.validateIntegrity()).not.toThrow();
  });

  it("cancels spawnHelper immediately via AbortSignal without spawning processes", async () => {
    const ac = new AbortController();
    ac.abort();
    expect(isAbortError(createAbortError("Stopped"))).toBe(true);
    await expect(
      spawnHelper("export-transcript-chunks", {}, { signal: ac.signal })
    ).rejects.toThrow(/cancelled/i);
  });
});
