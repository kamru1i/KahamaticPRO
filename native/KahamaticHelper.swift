import Foundation
import AVFoundation
import Accelerate
import CoreGraphics
import CoreText
import ImageIO

// =========================================================================
// Shared Models & Concurrency Utilities (Swift 6 Safe)
// =========================================================================

struct V1ClipInput: Codable, Sendable {
    let idx: Int
    let name: String
    let mediaPath: String
    let startSec: Double
    let endSec: Double
    let inSec: Double
    let outSec: Double
}

struct FontDetailOut: Codable, Sendable {
    let postScript: String
    let displayName: String
    let isBangla: Bool
}

struct FontListOutput: Codable, Sendable {
    let fonts: [String]
    let details: [FontDetailOut]
}

final class LockedResults<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [T?]

    init(count: Int) {
        self.items = Array(repeating: nil, count: count)
    }

    func set(_ index: Int, _ value: T) {
        lock.lock()
        items[index] = value
        lock.unlock()
    }

    func values() -> [T?] {
        lock.lock()
        defer { lock.unlock() }
        return items
    }
}

final class LockedError: @unchecked Sendable {
    private let lock = NSLock()
    private var err: Error?

    func record(_ error: Error) {
        lock.lock()
        if err == nil { err = error }
        lock.unlock()
    }

    func get() -> Error? {
        lock.lock()
        defer { lock.unlock() }
        return err
    }
}

// =========================================================================
// Command 1: list-fonts (Dot-filtered + Bangla Script Prioritized)
// =========================================================================

func cmdListFonts(outPath: String) throws {
    let raw = CTFontManagerCopyAvailablePostScriptNames() as? [String] ?? []
    let unique = Array(Set(raw)).filter { !$0.hasPrefix(".") }

    var details: [FontDetailOut] = []
    details.reserveCapacity(unique.count)

    for ps in unique {
        let font = CTFontCreateWithName(ps as CFString, 16.0, nil)
        let fullName = (CTFontCopyFullName(font) as String?)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let display = (fullName?.isEmpty == false) ? fullName! : ps
        let charSet = CTFontCopyCharacterSet(font)
        let hasBengali =
            CFCharacterSetIsLongCharacterMember(charSet, 0x0985) && // অ
            CFCharacterSetIsLongCharacterMember(charSet, 0x0995)    // ক
        details.append(FontDetailOut(postScript: ps, displayName: display, isBangla: hasBengali))
    }

    details.sort { a, b in
        if a.isBangla != b.isBangla { return a.isBangla && !b.isBangla }
        return a.displayName.localizedCaseInsensitiveCompare(b.displayName) == .orderedAscending
    }

    let sortedPs = details.map { $0.postScript }
    let data = try JSONEncoder().encode(FontListOutput(fonts: sortedPs, details: details))
    try data.write(to: URL(fileURLWithPath: outPath))
}

// =========================================================================
// Helpers: Audio Extraction, vDSP RMS & Streaming AAC Writer
// =========================================================================

let TARGET_SR: Double = 16000.0

func readClipAudioFloat(clip: V1ClipInput) throws -> [Float] {
    let targetSamples = max(1, Int(round((clip.endSec - clip.startSec) * TARGET_SR)))
    guard !clip.mediaPath.isEmpty, FileManager.default.fileExists(atPath: clip.mediaPath) else {
        return [Float](repeating: 0, count: targetSamples)
    }

    let asset = AVURLAsset(url: URL(fileURLWithPath: clip.mediaPath))
    guard let aTrack = asset.tracks(withMediaType: .audio).first else {
        return [Float](repeating: 0, count: targetSamples)
    }

    let reader = try AVAssetReader(asset: asset)
    let srcDur = max(0.05, clip.outSec - clip.inSec)
    reader.timeRange = CMTimeRange(
        start: CMTime(seconds: max(0.0, clip.inSec), preferredTimescale: 600),
        duration: CMTime(seconds: srcDur + 0.05, preferredTimescale: 600)
    )
    let settings: [String: Any] = [
        AVFormatIDKey: kAudioFormatLinearPCM,
        AVSampleRateKey: Int(TARGET_SR),
        AVNumberOfChannelsKey: 1,
        AVLinearPCMBitDepthKey: 32,
        AVLinearPCMIsFloatKey: true,
        AVLinearPCMIsBigEndianKey: false,
        AVLinearPCMIsNonInterleaved: false
    ]
    let out = AVAssetReaderAudioMixOutput(audioTracks: [aTrack], audioSettings: settings)
    reader.add(out)
    reader.startReading()

    var samples = [Float]()
    samples.reserveCapacity(targetSamples + 4096)

    while let sb = out.copyNextSampleBuffer() {
        if let bb = CMSampleBufferGetDataBuffer(sb) {
            var len = 0
            var ptr: UnsafeMutablePointer<Int8>?
            CMBlockBufferGetDataPointer(bb, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &len, dataPointerOut: &ptr)
            if let p = ptr, len >= 4 {
                let count = len / 4
                p.withMemoryRebound(to: Float.self, capacity: count) { fptr in
                    let buf = UnsafeBufferPointer(start: fptr, count: count)
                    samples.append(contentsOf: buf)
                }
            }
        }
    }
    reader.cancelReading()

    if samples.count > targetSamples {
        return Array(samples.prefix(targetSamples))
    } else if samples.count < targetSamples {
        samples.append(contentsOf: repeatElement(Float(0), count: targetSamples - samples.count))
    }
    return samples
}

func computeRms10ms(samples: [Float]) -> [Float] {
    let win = Int(TARGET_SR * 0.010) // 160 samples = 10ms
    let nWin = samples.count / win
    if nWin == 0 { return [] }
    var out = [Float](repeating: 0, count: nWin)
    samples.withUnsafeBufferPointer { buf in
        guard let base = buf.baseAddress else { return }
        for i in 0..<nWin {
            var rms: Float = 0
            vDSP_rmsqv(base + i * win, 1, &rms, vDSP_Length(win))
            out[i] = rms
        }
    }
    return out
}

final class StreamingAacPackWriter {
    private let dirUrl: URL
    private let pcmFormat: AVAudioFormat
    private let sepAudio: [Float]
    private var curPackIdx = 0
    private var curFile: AVAudioFile?
    private var curUrl: URL?
    private var curSamples = 0
    private var curSegs: [Phase1SegmentOut] = []
    private(set) var finishedPacks: [AudioPackOut] = []

    init(dirUrl: URL, sepAudio: [Float]) throws {
        self.dirUrl = dirUrl
        self.sepAudio = sepAudio
        guard let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: TARGET_SR, channels: 1, interleaved: false) else {
            throw NSError(domain: "Kahamatic", code: 1, userInfo: [NSLocalizedDescriptionKey: "Cannot create PCM audio format"])
        }
        self.pcmFormat = fmt
        try FileManager.default.createDirectory(at: dirUrl, withIntermediateDirectories: true)
    }

    private func writeSlice(_ samples: [Float], range: Range<Int>) throws {
        guard let file = curFile, range.lowerBound < range.upperBound else { return }
        let chunkCap = 16384
        var offset = range.lowerBound
        try samples.withUnsafeBufferPointer { rawBuf in
            guard let srcBase = rawBuf.baseAddress else { return }
            while offset < range.upperBound {
                let n = min(chunkCap, range.upperBound - offset)
                guard let pcmBuf = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: AVAudioFrameCount(n)) else { break }
                pcmBuf.frameLength = AVAudioFrameCount(n)
                if let dst = pcmBuf.floatChannelData?[0] {
                    dst.update(from: srcBase + offset, count: n)
                }
                try file.write(from: pcmBuf)
                offset += n
            }
        }
        curSamples += (range.upperBound - range.lowerBound)
    }

    private func rotatePack() throws {
        if let url = curUrl, !curSegs.isEmpty {
            curFile = nil
            finishedPacks.append(AudioPackOut(
                pack_idx: curPackIdx,
                m4a_path: url.path,
                dur_sec: Double(curSamples) / TARGET_SR,
                segments: curSegs
            ))
        }
        curFile = nil
        curUrl = nil
        curSamples = 0
        curSegs = []
    }

    private func ensureOpenPack() throws {
        if curFile != nil { return }
        curPackIdx += 1
        let m4aUrl = dirUrl.appendingPathComponent(String(format: "pack_%02d.m4a", curPackIdx))
        let formatSettings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: TARGET_SR,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 24000
        ]
        curFile = try AVAudioFile(forWriting: m4aUrl, settings: formatSettings, commonFormat: .pcmFormatFloat32, interleaved: false)
        curUrl = m4aUrl
        curSamples = 0
        curSegs = []
    }

    func appendSegment(samples: [Float], startSample: Int, endSample: Int, segOut: Phase1SegmentOut) throws {
        let sliceDur = Double(endSample - startSample) / TARGET_SR
        let curDur = Double(curSamples) / TARGET_SR
        if !curSegs.isEmpty && curDur + sliceDur > 105.0 {
            try rotatePack()
        }
        try ensureOpenPack()
        if !curSegs.isEmpty {
            try writeSlice(sepAudio, range: 0..<sepAudio.count)
        }
        if endSample > startSample {
            try writeSlice(samples, range: startSample..<endSample)
        }
        curSegs.append(segOut)
    }

    func finish() throws -> [AudioPackOut] {
        try rotatePack()
        return finishedPacks
    }
}

// =========================================================================
// Command 2: analyze-phase1 (Parallel Bounded Clip Extract + Streaming Packs)
// =========================================================================

struct Phase1Input: Codable, Sendable {
    let clips: [V1ClipInput]
    let fps: Int
    let fpsExact: Double?
    let thresholdDb: Double
    let minPauseSec: Double
    let padSec: Double
    let packAudio: Bool
    let tempDir: String
}

struct MicroValley: Codable, Sendable {
    let micro_idx: Int
    let src_t: Double
    let tl_t: Double
    let gap_dur: Double
}

struct Phase1SegmentOut: Codable, Sendable {
    let seg_id: String
    let file_idx: Int
    let src_start: Double
    let src_end: Double
    let tl_start: Double
    let tl_end: Double
    let dur: Double
    let rms: Double
    let peak_rms: Double
    let micros: [MicroValley]
}

struct Phase1SilenceOut: Codable, Sendable {
    let tl_start_frame: Int
    let tl_end_frame: Int
    let tl_start_sec: Double
    let tl_end_sec: Double
    let dur_sec: Double
}

struct AudioPackOut: Codable, Sendable {
    let pack_idx: Int
    let m4a_path: String
    let dur_sec: Double
    let segments: [Phase1SegmentOut]
}

struct Phase1Output: Codable, Sendable {
    let fps: Int
    let sequenceTotalFrames: Int
    let silences: [Phase1SilenceOut]
    let segments: [Phase1SegmentOut]
    let packs: [AudioPackOut]
}

struct AnalyzedClipChunk: Sendable {
    let samples: [Float]?
    let sliceRanges: [(Int, Int)]
    let segments: [Phase1SegmentOut]
    let silences: [Phase1SilenceOut]
    let endSec: Double
}

func analyzeSingleClip(
    clip: V1ClipInput,
    cIdx: Int,
    fpsExact: Double,
    onLin: Float,
    lowLin: Float,
    winMidLin: Float,
    padFrames: Int,
    minGapSec: Double,
    keepSamplesForPack: Bool
) throws -> AnalyzedClipChunk {
    let minSegDur = 0.18
    let samples = try readClipAudioFloat(clip: clip)
    let rms10 = computeRms10ms(samples: samples)
    let n = rms10.count
    if n < 3 {
        return AnalyzedClipChunk(samples: nil, sliceRanges: [], segments: [], silences: [], endSec: clip.endSec)
    }

    var visited = rms10.map { $0 >= onLin }
    for i in 1..<n {
        if !visited[i] && visited[i - 1] && rms10[i] >= lowLin { visited[i] = true }
    }
    for i in stride(from: n - 2, through: 0, by: -1) {
        if !visited[i] && visited[i + 1] && rms10[i] >= lowLin { visited[i] = true }
    }
    for i in 1..<(n - 1) {
        if rms10[i - 1] >= winMidLin && rms10[i] >= winMidLin && rms10[i + 1] >= winMidLin {
            visited[i] = true
        }
    }

    var rawVoiced: [(Double, Double)] = []
    var inV = false
    var vs = 0
    for i in 0..<n {
        if visited[i] && !inV { inV = true; vs = i }
        else if !visited[i] && inV {
            inV = false
            rawVoiced.append((Double(vs) * 0.01, Double(i) * 0.01))
        }
    }
    if inV { rawVoiced.append((Double(vs) * 0.01, Double(n) * 0.01)) }

    var merged: [(Double, Double)] = []
    for (s, e) in rawVoiced {
        if merged.isEmpty || (s - merged[merged.count - 1].1) >= minGapSec {
            merged.append((s, e))
        } else {
            merged[merged.count - 1].1 = e
        }
    }

    let clipStartFrame = Int(round(clip.startSec * fpsExact))
    let clipEndFrame = Int(round(clip.endSec * fpsExact))
    let clipDur = clip.endSec - clip.startSec

    var clipSegs: [Phase1SegmentOut] = []
    var sliceRanges: [(Int, Int)] = []
    var segCounter = 0

    for (s, e) in merged {
        let dur = e - s
        let i0 = max(0, Int(round(s * 100.0)))
        let i1 = min(n, Int(round(e * 100.0)))
        var sqSum: Float = 0
        var peak: Float = 0
        if i1 > i0 {
            for k in i0..<i1 {
                sqSum += rms10[k] * rms10[k]
                if rms10[k] > peak { peak = rms10[k] }
            }
        }
        let segRms = i1 > i0 ? sqrt(Double(sqSum) / Double(i1 - i0)) : 0.0
        if dur < minSegDur && Double(peak) < Double(onLin) * 1.8 { continue }

        var micros: [MicroValley] = []
        var inM = false
        var ms = 0
        if i1 > i0 + 10 {
            for k in i0..<i1 {
                if rms10[k] < winMidLin * 1.15 {
                    if !inM { inM = true; ms = k }
                } else if inM {
                    let md = Double(k - ms) * 0.01
                    if md >= 0.14 && ms > i0 + 5 && k < i1 - 5 {
                        var minIdx = ms
                        for z in ms..<k {
                            if rms10[z] < rms10[minIdx] { minIdx = z }
                        }
                        micros.append(MicroValley(
                            micro_idx: micros.count,
                            src_t: (Double(minIdx) * 10.0).rounded() / 1000.0,
                            tl_t: ((clip.startSec + Double(minIdx) * 0.01) * 1000.0).rounded() / 1000.0,
                            gap_dur: (md * 100.0).rounded() / 100.0
                        ))
                    }
                    inM = false
                }
            }
        }

        segCounter += 1
        let sid = String(format: "C%02d_S%03d", cIdx + 1, segCounter)
        let segOut = Phase1SegmentOut(
            seg_id: sid,
            file_idx: cIdx,
            src_start: s,
            src_end: e,
            tl_start: clip.startSec + s,
            tl_end: clip.startSec + e,
            dur: dur,
            rms: segRms,
            peak_rms: Double(peak),
            micros: micros
        )
        clipSegs.append(segOut)
        let s0 = max(0, min(samples.count, Int(s * TARGET_SR)))
        let s1 = max(s0, min(samples.count, Int(e * TARGET_SR)))
        sliceRanges.append((s0, s1))
    }

    var clipSilences: [Phase1SilenceOut] = []
    var cur = 0.0
    for seg in clipSegs {
        if seg.src_start - cur >= minGapSec {
            let sf = clipStartFrame + Int(round(cur * fpsExact)) + (cur > 0 ? padFrames : 0)
            let ef = clipStartFrame + Int(round(seg.src_start * fpsExact)) - padFrames
            if ef > sf + 2 {
                clipSilences.append(Phase1SilenceOut(
                    tl_start_frame: sf,
                    tl_end_frame: ef,
                    tl_start_sec: Double(sf) / fpsExact,
                    tl_end_sec: Double(ef) / fpsExact,
                    dur_sec: Double(ef - sf) / fpsExact
                ))
            }
        }
        cur = seg.src_end
    }
    if clipDur - cur >= minGapSec {
        let sf = clipStartFrame + Int(round(cur * fpsExact)) + (cur > 0 ? padFrames : 0)
        let ef = clipEndFrame - 1
        if ef > sf + 2 {
            clipSilences.append(Phase1SilenceOut(
                tl_start_frame: sf,
                tl_end_frame: ef,
                tl_start_sec: Double(sf) / fpsExact,
                tl_end_sec: Double(ef) / fpsExact,
                dur_sec: Double(ef - sf) / fpsExact
            ))
        }
    }

    return AnalyzedClipChunk(
        samples: keepSamplesForPack ? samples : nil,
        sliceRanges: sliceRanges,
        segments: clipSegs,
        silences: clipSilences,
        endSec: clip.endSec
    )
}

func cmdAnalyzePhase1(inPath: String, outPath: String) throws {
    let inp = try JSONDecoder().decode(Phase1Input.self, from: Data(contentsOf: URL(fileURLWithPath: inPath)))
    let fps = max(1, inp.fps)
    let fpsExact = max(1.0, inp.fpsExact ?? Double(fps))
    let onLin = Float(pow(10.0, inp.thresholdDb / 20.0))
    let lowLin = onLin * 0.35
    let winMidLin = onLin * 0.68
    let padFrames = max(1, Int(round(inp.padSec * fpsExact)))
    let minGapSec = max(0.18, inp.minPauseSec)

    var allSilences: [Phase1SilenceOut] = []
    var allSegments: [Phase1SegmentOut] = []
    var totalEndSec = 0.0

    let sepSamplesCount = Int(0.30 * TARGET_SR)
    let beepSamplesCount = Int(0.04 * TARGET_SR)
    var sepAudio = [Float](repeating: 0, count: sepSamplesCount)
    let padSil = (sepSamplesCount - beepSamplesCount) / 2
    for k in 0..<beepSamplesCount {
        sepAudio[padSil + k] = Float(0.22 * sin(2.0 * Double.pi * 880.0 * Double(k) / TARGET_SR))
    }

    let writer = inp.packAudio
        ? try StreamingAacPackWriter(dirUrl: URL(fileURLWithPath: inp.tempDir, isDirectory: true), sepAudio: sepAudio)
        : nil

    // Process clips in bounded parallel waves of 4 to stay fast while bounding peak RAM
    let waveSize = 4
    let clips = inp.clips
    var waveStart = 0
    while waveStart < clips.count {
        let waveEnd = min(clips.count, waveStart + waveSize)
        let count = waveEnd - waveStart
        let results = LockedResults<AnalyzedClipChunk>(count: count)
        let firstErr = LockedError()

        DispatchQueue.concurrentPerform(iterations: count) { localIdx in
            let globalIdx = waveStart + localIdx
            let clip = clips[globalIdx]
            do {
                let res = try analyzeSingleClip(
                    clip: clip,
                    cIdx: globalIdx,
                    fpsExact: fpsExact,
                    onLin: onLin,
                    lowLin: lowLin,
                    winMidLin: winMidLin,
                    padFrames: padFrames,
                    minGapSec: minGapSec,
                    keepSamplesForPack: inp.packAudio
                )
                results.set(localIdx, res)
            } catch {
                firstErr.record(error)
            }
        }
        if let err = firstErr.get() { throw err }

        for item in results.values() {
            guard let chunk = item else { continue }
            totalEndSec = max(totalEndSec, chunk.endSec)
            allSilences.append(contentsOf: chunk.silences)
            allSegments.append(contentsOf: chunk.segments)
            if let w = writer, let pcm = chunk.samples {
                for sIdx in 0..<chunk.segments.count {
                    let (s0, s1) = chunk.sliceRanges[sIdx]
                    try w.appendSegment(samples: pcm, startSample: s0, endSample: s1, segOut: chunk.segments[sIdx])
                }
            }
        }
        waveStart = waveEnd
    }

    let packsOut = try writer?.finish() ?? []
    let seqTotalFrames = Int(round(totalEndSec * fpsExact))
    let outObj = Phase1Output(
        fps: fps,
        sequenceTotalFrames: seqTotalFrames,
        silences: allSilences,
        segments: allSegments,
        packs: packsOut
    )
    let encoded = try JSONEncoder().encode(outObj)
    try encoded.write(to: URL(fileURLWithPath: outPath))
}

// =========================================================================
// Shared Fast Accelerate / vImage BGRA Downsampler
// =========================================================================

@inline(__always)
func downsamplePixelBufferToBGRA(_ pb: CVPixelBuffer, dstW: Int, dstH: Int, dstBGRA: inout [UInt8]) -> Bool {
    CVPixelBufferLockBaseAddress(pb, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
    guard let base = CVPixelBufferGetBaseAddress(pb) else { return false }
    var srcBuf = vImage_Buffer(
        data: base,
        height: vImagePixelCount(CVPixelBufferGetHeight(pb)),
        width: vImagePixelCount(CVPixelBufferGetWidth(pb)),
        rowBytes: CVPixelBufferGetBytesPerRow(pb)
    )
    return dstBGRA.withUnsafeMutableBytes { ptr -> Bool in
        guard let dstBase = ptr.baseAddress else { return false }
        var dstBuf = vImage_Buffer(
            data: dstBase,
            height: vImagePixelCount(dstH),
            width: vImagePixelCount(dstW),
            rowBytes: dstW * 4
        )
        return vImageScale_ARGB8888(&srcBuf, &dstBuf, nil, vImage_Flags(kvImageNoFlags)) == kvImageNoError
    }
}

// =========================================================================
// Command 3: align-io-words (Exact Left-Edge posX + CenterX/Y + Auto 2-Line)
// =========================================================================

struct AlignIoInput: Codable, Sendable {
    let clips: [V1ClipInput]
    let inSec: Double
    let outSec: Double
    let fps: Int
    let fpsExact: Double?
    let words: [String]
    let style: String
    let fontPostScript: String
    let fontSize: Double
    let colorHex: String
    let positionMode: String
    let lineGap: Double
    let wordSpacingPx: Double
    let frameWidth: Int
    let frameHeight: Int
    let framePngPath: String?
}

struct AlignedWordOut: Codable, Sendable {
    let word: String
    let startSec: Double
    let endSec: Double
    let posX: Double
    let posY: Double
    let centerX: Double
    let centerY: Double
    let lineIdx: Int
    let fontSize: Double?
    let colorHex: String?
    let widthPx: Double
    let heightPx: Double
}

struct AlignIoOutput: Codable, Sendable {
    let words: [AlignedWordOut]
    let usedPosMode: String
}

struct WordMetrics {
    let adv: Double
    let inkW: Double
    let xMin: Double
    let ascent: Double
    let descent: Double
    let h: Double
}

func measureWordCoreText(word: String, fontPostScript: String, fontSize: Double) -> WordMetrics {
    let font = CTFontCreateWithName(fontPostScript as CFString, CGFloat(fontSize), nil)
    let attrs: [NSAttributedString.Key: Any] = [NSAttributedString.Key(kCTFontAttributeName as String): font]
    let astr = NSAttributedString(string: word, attributes: attrs)
    let line = CTLineCreateWithAttributedString(astr)
    var ascent: CGFloat = 0
    var descent: CGFloat = 0
    var leading: CGFloat = 0
    let adv = Double(CTLineGetTypographicBounds(line, &ascent, &descent, &leading))
    let rect = CTLineGetImageBounds(line, nil)
    let inkW = rect.isNull ? adv : max(1.0, Double(rect.width))
    let xMin = rect.isNull ? 0.0 : Double(rect.origin.x)
    let h = max(rect.isNull ? 0.0 : Double(rect.height), Double(ascent + descent) * 0.85)
    return WordMetrics(adv: adv, inkW: inkW, xMin: xMin, ascent: Double(ascent), descent: Double(descent), h: h)
}

func readAudioWindowSamples(clips: [V1ClipInput], winStartSec: Double, winEndSec: Double) -> [Float] {
    let totalSamples = max(1, Int(round((winEndSec - winStartSec) * TARGET_SR)))
    var outBuf = [Float](repeating: 0, count: totalSamples)
    for clip in clips {
        let ovStart = max(winStartSec, clip.startSec)
        let ovEnd = min(winEndSec, clip.endSec)
        if ovEnd <= ovStart { continue }
        let subClip = V1ClipInput(
            idx: clip.idx,
            name: clip.name,
            mediaPath: clip.mediaPath,
            startSec: ovStart,
            endSec: ovEnd,
            inSec: clip.inSec + (ovStart - clip.startSec),
            outSec: clip.inSec + (ovEnd - clip.startSec)
        )
        if let seg = try? readClipAudioFloat(clip: subClip) {
            let dstOff = max(0, Int(round((ovStart - winStartSec) * TARGET_SR)))
            let n = min(seg.count, totalSamples - dstOff)
            if n > 0 {
                outBuf.withUnsafeMutableBufferPointer { dstPtr in
                    seg.withUnsafeBufferPointer { srcPtr in
                        if let d = dstPtr.baseAddress, let s = srcPtr.baseAddress {
                            (d + dstOff).update(from: s, count: n)
                        }
                    }
                }
            }
        }
    }
    return outBuf
}

func detectWordOnsetSeconds(samples: [Float], winStart: Double, winEnd: Double, words: [String], fpsExact: Double) -> [Double] {
    let n = words.count
    if n == 0 { return [] }
    let safeFps = max(1.0, fpsExact)
    let frameSec = 1.0 / safeFps
    let dur = max(frameSec, winEnd - winStart)
    let rms10 = computeRms10ms(samples: samples)
    let chars = words.map { max(2.0, Double($0.count)) }
    let totalChars = chars.reduce(0.0, +)

    let snapF = { (sec: Double) -> Double in
        Double(Int(round(sec * safeFps))) / safeFps
    }
    let phraseEndSnapped = max(snapF(winStart) + frameSec, snapF(winEnd))
    let maxValidStart = max(snapF(winStart), phraseEndSnapped - frameSec)

    // Gentle first-word rising-edge snap capped so tight I/O marks are never excessively trimmed
    var firstWordSec = winStart
    if rms10.count >= 6 {
        let sortedRms = rms10.sorted()
        let noiseFloor = sortedRms[max(0, sortedRms.count / 5)]
        let peakRms = sortedRms.last ?? 0.01
        let onsetThresh = max(Float(0.008), max(noiseFloor * 2.5, peakRms * 0.12))
        let maxLeadSec = dur > 1.2 ? min(dur * 0.25, 0.45) : min(dur * 0.15, 0.15)
        let maxLeadWins = min(rms10.count - 3, Int(maxLeadSec * 100.0))
        if peakRms >= onsetThresh && maxLeadWins > 1 {
            for k in 0..<maxLeadWins {
                if rms10[k] >= onsetThresh && rms10[k + 1] >= onsetThresh * 0.8 {
                    let onsetOffset = max(0.0, Double(k) * 0.01 - 0.02)
                    firstWordSec = min(maxValidStart, winStart + onsetOffset)
                    break
                }
            }
        }
    }
    let snappedFirst = min(maxValidStart, max(snapF(winStart), snapF(firstWordSec)))
    var onsets: [Double] = [snappedFirst]
    if n == 1 { return onsets }

    let effStartIdx = max(0, min(rms10.count, Int(round((snappedFirst - winStart) * 100.0))))
    var cumulativeVoiced = [Double](repeating: 0.0, count: rms10.count + 1)
    let floorRms: Float = 0.0025
    for i in 0..<rms10.count {
        let energy = i >= effStartIdx ? Double(max(0.0, rms10[i] - floorRms)) : 0.0
        let w = i >= effStartIdx ? (0.15 + min(1.0, energy * 28.0)) : 0.01
        cumulativeVoiced[i + 1] = cumulativeVoiced[i] + w
    }
    let totalMass = max(1e-6, cumulativeVoiced.last ?? 1.0)
    let effDur = max(frameSec, phraseEndSnapped - snappedFirst)

    var charAcc = chars[0]
    let minStep = max(2.0 * frameSec, 0.10)

    for idx in 1..<n {
        let targetFrac = charAcc / totalChars
        let targetMass = targetFrac * totalMass
        var chosenSec = snappedFirst + effDur * targetFrac

        if rms10.count >= 5 {
            var bestWinIdx = effStartIdx
            for k in effStartIdx..<cumulativeVoiced.count {
                if cumulativeVoiced[k] >= targetMass {
                    bestWinIdx = k
                    break
                }
            }
            let lo = max(effStartIdx + 1, bestWinIdx - 15)
            let hi = min(rms10.count - 2, bestWinIdx + 15)
            if lo <= hi {
                var bestScore = -1.0
                var bestK = bestWinIdx
                for k in lo...hi {
                    let jump = Double(rms10[k] - rms10[k - 1])
                    if jump > bestScore && rms10[k] > 0.005 {
                        bestScore = jump
                        bestK = k
                    }
                }
                chosenSec = winStart + Double(bestK) * 0.01
            }
        }

        let prev = onsets[onsets.count - 1]
        let remainingWords = Double(n - idx)
        let maxAllowed = max(prev, phraseEndSnapped - remainingWords * minStep)
        let clamped = max(prev + minStep, min(maxAllowed, chosenSec))
        let snapped = snapF(clamped)
        let nextMin = prev + frameSec <= maxValidStart ? prev + frameSec : prev
        let bounded = min(maxValidStart, max(nextMin, snapped))
        onsets.append(bounded)
        charAcc += chars[idx]
    }
    return onsets
}

func computePngBusyGrid(pngPath: String, gw: Int = 192, gh: Int = 108) -> [Float]? {
    let url = URL(fileURLWithPath: pngPath)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
          let cgImg = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        return nil
    }
    var buf = [UInt8](repeating: 0, count: gw * gh * 4)
    let cs = CGColorSpaceCreateDeviceRGB()
    let ok = buf.withUnsafeMutableBytes { ptr -> Bool in
        guard let ctx = CGContext(
            data: ptr.baseAddress,
            width: gw,
            height: gh,
            bitsPerComponent: 8,
            bytesPerRow: gw * 4,
            space: cs,
            bitmapInfo: CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return false }
        ctx.interpolationQuality = .low
        ctx.draw(cgImg, in: CGRect(x: 0, y: 0, width: gw, height: gh))
        return true
    }
    if !ok { return nil }

    var lumSamples = [Double]()
    lumSamples.reserveCapacity(gw * gh)
    for idx in 0..<(gw * gh) {
        let off = idx * 4
        let lum = 0.299 * Double(buf[off]) + 0.587 * Double(buf[off + 1]) + 0.114 * Double(buf[off + 2])
        lumSamples.append(lum)
    }
    let sortedLum = lumSamples.sorted()
    let bgLum = sortedLum[sortedLum.count / 2]
    let darkSlide = bgLum < 100.0

    var busy = [Float](repeating: 0, count: gw * gh)
    for idx in 0..<(gw * gh) {
        let off = idx * 4
        let r = Double(buf[off])
        let g = Double(buf[off + 1])
        let b = Double(buf[off + 2])
        let lum = lumSamples[idx]
        let sat = max(r, max(g, b)) - min(r, min(g, b))
        if darkSlide {
            busy[idx] = (abs(lum - bgLum) > 28.0 || sat > 36.0) ? 1.0 : 0.0
        } else {
            busy[idx] = (lum < 200.0 || sat > 24.0) ? 1.0 : 0.0
        }
    }
    return busy
}

func boxBusyFraction(busy: [Float], gw: Int, gh: Int, x0: Double, y0: Double, x1: Double, y1: Double) -> Double {
    let ix0 = max(0, min(gw - 1, Int(floor(x0 * Double(gw)))))
    let iy0 = max(0, min(gh - 1, Int(floor(y0 * Double(gh)))))
    let ix1 = max(ix0 + 1, min(gw, Int(ceil(x1 * Double(gw)))))
    let iy1 = max(iy0 + 1, min(gh, Int(ceil(y1 * Double(gh)))))
    var hits: Float = 0
    for y in iy0..<iy1 {
        for x in ix0..<ix1 {
            hits += busy[y * gw + x]
        }
    }
    return Double(hits) / Double((ix1 - ix0) * (iy1 - iy0))
}

func gridTargetNorm(mode: String) -> (x: Double, y: Double, anchorMode: String) {
    switch mode {
    case "TL": return (0.20, 0.16, "left")
    case "TC": return (0.50, 0.16, "center")
    case "TR": return (0.80, 0.16, "right")
    case "ML": return (0.20, 0.50, "left")
    case "MC": return (0.50, 0.50, "center")
    case "MR": return (0.80, 0.50, "right")
    case "BL": return (0.20, 0.84, "left")
    case "BR": return (0.80, 0.84, "right")
    default: return (0.50, 0.84, "center")
    }
}

func cmdAlignIoWords(inPath: String, outPath: String) throws {
    let inp = try JSONDecoder().decode(AlignIoInput.self, from: Data(contentsOf: URL(fileURLWithPath: inPath)))
    let fw = Double(max(320, inp.frameWidth))
    let fh = Double(max(320, inp.frameHeight))
    let isVertical = fh > fw
    let words = inp.words
    let n = words.count

    let exactFps = max(1.0, inp.fpsExact ?? Double(max(1, inp.fps)))
    let audioSamples = readAudioWindowSamples(clips: inp.clips, winStartSec: inp.inSec, winEndSec: inp.outSec)
    let onsets = detectWordOnsetSeconds(samples: audioSamples, winStart: inp.inSec, winEnd: inp.outSec, words: words, fpsExact: exactFps)
    let firstOnset = onsets.first ?? inp.inSec
    let phraseEndSec = max(firstOnset + (1.0 / exactFps), Double(Int(round(inp.outSec * exactFps))) / exactFps)

    var outWords: [AlignedWordOut] = []
    var usedMode = inp.positionMode

    if inp.style == "kinetic-stack" {
        let targetNorm = inp.positionMode == "auto" ? (x: 0.5, y: isVertical ? 0.72 : 0.78, anchorMode: "center") : gridTargetNorm(mode: inp.positionMode)
        var lines: [[Int]] = []
        if n <= 2 {
            lines = [Array(0..<n)]
        } else if n <= 4 {
            let split = n / 2
            lines = [Array(0..<split), Array(split..<n)]
        } else {
            let s1 = max(1, n / 3)
            let s2 = max(s1 + 1, (2 * n) / 3)
            lines = [Array(0..<s1), Array(s1..<s2), Array(s2..<n)]
        }

        let metrics = (0..<n).map { i -> (m: WordMetrics, fs: Double, col: String?) in
            let isAccent = i == n - 1
            let fs = isAccent ? round(inp.fontSize * 1.18) : inp.fontSize
            let m = measureWordCoreText(word: words[i], fontPostScript: inp.fontPostScript, fontSize: fs)
            return (m, fs, isAccent ? "#FFFFFF" : nil)
        }

        let lineHeightNorm = (inp.fontSize * inp.lineGap) / fh
        let totalBlockH = Double(lines.count) * lineHeightNorm
        let startY = max(0.14, min(0.88 - totalBlockH, targetNorm.y - totalBlockH * 0.35))

        var placements = [(posX: Double, posY: Double, centerX: Double, centerY: Double, lineIdx: Int, fs: Double, col: String?, w: Double, h: Double)](
            repeating: (0.5, 0.5, 0.5, 0.5, 0, inp.fontSize, nil, 0, 0), count: n
        )

        for (lIdx, lineIdxs) in lines.enumerated() {
            let totalLineW = lineIdxs.reduce(0.0) { $0 + metrics[$1].m.adv } + Double(max(0, lineIdxs.count - 1)) * inp.wordSpacingPx
            let lineCenterX = max(0.08 + totalLineW / (2.0 * fw), min(0.92 - totalLineW / (2.0 * fw), targetNorm.x))
            var curX = lineCenterX * fw - totalLineW / 2.0
            let ly = startY + Double(lIdx) * lineHeightNorm
            for wi in lineIdxs {
                let item = metrics[wi]
                let posX = (curX - item.m.xMin) / fw
                let centerX = (curX + item.m.inkW / 2.0) / fw
                let centerY = ly - (item.m.ascent * 0.42) / fh
                placements[wi] = (posX, ly, centerX, centerY, lIdx, item.fs, item.col, item.m.inkW, item.m.h)
                curX += item.m.adv + inp.wordSpacingPx
            }
        }

        for i in 0..<n {
            let p = placements[i]
            outWords.append(AlignedWordOut(
                word: words[i],
                startSec: onsets[i],
                endSec: phraseEndSec,
                posX: p.posX,
                posY: p.posY,
                centerX: p.centerX,
                centerY: p.centerY,
                lineIdx: p.lineIdx,
                fontSize: p.fs,
                colorHex: p.col,
                widthPx: p.w,
                heightPx: p.h
            ))
        }
    } else {
        // Horizontal line layout with automatic 2-line wrap + 40px H / 10px V halo scan
        let metrics = words.map { measureWordCoreText(word: $0, fontPostScript: inp.fontPostScript, fontSize: inp.fontSize) }
        let singleLineW = metrics.reduce(0.0) { $0 + $1.adv } + Double(max(0, n - 1)) * inp.wordSpacingPx

        // Wrap into 2 balanced rows if width exceeds 88% of sequence width
        var rowIndices: [[Int]] = [Array(0..<n)]
        if singleLineW > fw * 0.88 && n >= 2 {
            var bestSplit = n / 2
            var bestDiff = Double.infinity
            for sp in 1..<n {
                let w1 = (0..<sp).reduce(0.0) { $0 + metrics[$1].adv } + Double(sp - 1) * inp.wordSpacingPx
                let w2 = (sp..<n).reduce(0.0) { $0 + metrics[$1].adv } + Double(n - sp - 1) * inp.wordSpacingPx
                let diff = abs(w1 - w2)
                if diff < bestDiff {
                    bestDiff = diff
                    bestSplit = sp
                }
            }
            rowIndices = [Array(0..<bestSplit), Array(bestSplit..<n)]
        }

        let rowWidths = rowIndices.map { idxs in
            idxs.reduce(0.0) { $0 + metrics[$1].adv } + Double(max(0, idxs.count - 1)) * inp.wordSpacingPx
        }
        let maxRowW = rowWidths.max() ?? singleLineW
        let normW = min(0.92, maxRowW / fw)
        let maxAsc = metrics.map { $0.ascent }.max() ?? (inp.fontSize * 0.8)
        let maxDesc = metrics.map { $0.descent }.max() ?? (inp.fontSize * 0.25)
        let rowStepNorm = ((maxAsc + maxDesc) * inp.lineGap) / fh
        let normH = ((metrics.map { $0.h }.max() ?? inp.fontSize) / fh) + Double(rowIndices.count - 1) * rowStepNorm

        var bestCenterX = 0.5
        var bestBaselineY = isVertical ? 0.78 : 0.84

        if inp.positionMode == "auto", let png = inp.framePngPath, let busy = computePngBusyGrid(pngPath: png) {
            usedMode = "auto-scan"
            let yCandidates = isVertical
                ? [0.76, 0.82, 0.22, 0.16, 0.50, 0.68, 0.30]
                : [0.85, 0.78, 0.90, 0.15, 0.22, 0.54, 0.68, 0.42]
            let halfW = normW / 2.0 + 0.015
            let minX = max(0.06 + halfW, 0.06)
            let maxX = min(0.94 - halfW, 0.94)
            var xCandidates: [Double] = [0.5]
            if maxX > minX {
                for step in 0...10 {
                    xCandidates.append(minX + (maxX - minX) * (Double(step) / 10.0))
                }
            }
            let haloX = 40.0 / fw
            let haloY = 10.0 / fh
            var bestCost = Double.infinity
            for yc in yCandidates {
                for xc in xCandidates {
                    let bx0 = max(0.01, xc - normW / 2.0 - haloX)
                    let bx1 = min(0.99, xc + normW / 2.0 + haloX)
                    let by0 = max(0.01, yc - (maxAsc * 1.1) / fh - haloY)
                    let by1 = min(0.99, yc + Double(rowIndices.count - 1) * rowStepNorm + (maxDesc * 1.1) / fh + haloY)
                    let busyFrac = boxBusyFraction(busy: busy, gw: 192, gh: 108, x0: bx0, y0: by0, x1: bx1, y1: by1)
                    // Prefer horizontal center & avoid typical badge right-corner overlap when unnecessary
                    let rightCornerPenalty = (bx1 > 0.74 && (by0 < 0.18 || by1 > 0.82)) ? 0.45 : 0.0
                    let centerBias = abs(xc - 0.5) * 0.05 + (yc < 0.3 ? 0.01 : 0.0)
                    let cost = busyFrac * 10.0 + centerBias + rightCornerPenalty
                    if cost < bestCost {
                        bestCost = cost
                        bestCenterX = xc
                        bestBaselineY = yc
                    }
                }
            }
        } else if inp.positionMode != "auto" {
            let g = gridTargetNorm(mode: inp.positionMode)
            let halfW = normW / 2.0
            if g.anchorMode == "left" {
                bestCenterX = max(0.06 + halfW, g.x + halfW - 0.12)
            } else if g.anchorMode == "right" {
                bestCenterX = min(0.94 - halfW, g.x - halfW + 0.12)
            } else {
                bestCenterX = g.x
            }
            bestCenterX = max(0.05 + halfW, min(0.95 - halfW, bestCenterX))
            bestBaselineY = min(0.90 - Double(rowIndices.count - 1) * rowStepNorm, g.y)
        } else if rowIndices.count > 1 && bestBaselineY + rowStepNorm > 0.90 {
            bestBaselineY = 0.90 - rowStepNorm
        }
        _ = normH

        for (rIdx, idxs) in rowIndices.enumerated() {
            let rw = rowWidths[rIdx]
            let rowY = bestBaselineY + Double(rIdx) * rowStepNorm
            var curX = bestCenterX * fw - rw / 2.0
            for wi in idxs {
                let m = metrics[wi]
                let posX = (curX - m.xMin) / fw
                let centerX = (curX + m.inkW / 2.0) / fw
                let centerY = rowY - (m.ascent * 0.42) / fh
                outWords.append(AlignedWordOut(
                    word: words[wi],
                    startSec: onsets[wi],
                    endSec: phraseEndSec,
                    posX: posX,
                    posY: rowY,
                    centerX: centerX,
                    centerY: centerY,
                    lineIdx: rIdx,
                    fontSize: nil,
                    colorHex: nil,
                    widthPx: m.inkW,
                    heightPx: m.h
                ))
                curX += m.adv + inp.wordSpacingPx
            }
        }
    }

    let encoded = try JSONEncoder().encode(AlignIoOutput(words: outWords, usedPosMode: usedMode))
    try encoded.write(to: URL(fileURLWithPath: outPath))
}

// =========================================================================
// Command 4: track-red-pen (Universal Active Ink Light+Dark + vImage NEON)
// =========================================================================

struct TrackCameraInput: Codable, Sendable {
    let clips: [V1ClipInput]
    let fps: Int
    let fpsExact: Double?
    let zoomScalePct: Double
    let transitionSec: Double
    let trackMode: String
}

struct CameraSegOut: Codable, Sendable {
    let tlFrame: Int
    let useClipBase: Bool
    let scale: Double?
    let posX: Double?
    let posY: Double?
    let targetSrcX: Double?
    let targetSrcY: Double?
}

struct CameraMoveOut: Codable, Sendable {
    let clipIdx: Int
    let segments: [CameraSegOut]
}

struct TrackCameraOutput: Codable, Sendable {
    let moves: [CameraMoveOut]
}

func trackClipActiveInk(clip: V1ClipInput, inp: TrackCameraInput) throws -> CameraMoveOut? {
    let exactFps = max(1.0, inp.fpsExact ?? Double(max(1, inp.fps)))
    let rampFrames = max(5, Int(round(inp.transitionSec * exactFps)))
    let clipDur = clip.endSec - clip.startSec
    if clipDur < max(1.6, inp.transitionSec * 2.5) { return nil }
    guard !clip.mediaPath.isEmpty, FileManager.default.fileExists(atPath: clip.mediaPath) else { return nil }

    let asset = AVURLAsset(url: URL(fileURLWithPath: clip.mediaPath))
    guard let vTrack = asset.tracks(withMediaType: .video).first else { return nil }

    let reader = try AVAssetReader(asset: asset)
    let srcDur = max(0.05, clip.outSec - clip.inSec)
    reader.timeRange = CMTimeRange(
        start: CMTime(seconds: max(0.0, clip.inSec), preferredTimescale: 600),
        duration: CMTime(seconds: srcDur + 0.05, preferredTimescale: 600)
    )
    let vOut = AVAssetReaderTrackOutput(track: vTrack, outputSettings: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA
    ])
    vOut.alwaysCopiesSampleData = false
    reader.add(vOut)
    reader.startReading()

    let W = 240
    let H = 135
    var prevMask = [Bool](repeating: false, count: W * H)
    var prevLum = [Int](repeating: 0, count: W * H)
    var hasPrev = false
    var nextT = 0.0
    var bgra = [UInt8](repeating: 0, count: W * H * 4)

    struct ActiveSample { let tlSec: Double; let cx: Double; let cy: Double; let count: Int }
    var samples: [ActiveSample] = []

    while let sb = vOut.copyNextSampleBuffer() {
        let pts = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sb))
        if pts >= clip.outSec - 0.01 { break }
        if pts + 0.02 < clip.inSec + nextT { continue }
        guard let pb = CMSampleBufferGetImageBuffer(sb) else { continue }

        autoreleasepool {
            guard downsamplePixelBufferToBGRA(pb, dstW: W, dstH: H, dstBGRA: &bgra) else { return }

            // Sample slide mean luma so light & dark slides are handled uniformly
            var lumSum = 0
            for idx in stride(from: 0, to: W * H, by: 4) {
                let off = idx * 4
                let b = Int(bgra[off])
                let g = Int(bgra[off + 1])
                let r = Int(bgra[off + 2])
                lumSum += (r * 30 + g * 59 + b * 11) / 100
            }
            let darkSlide = (lumSum / max(1, (W * H) / 4)) < 110

            var sumX = 0.0
            var sumY = 0.0
            var newHits = 0
            for y in 0..<H {
                for x in 0..<W {
                    let idx = y * W + x
                    let off = idx * 4
                    let b = Int(bgra[off])
                    let g = Int(bgra[off + 1])
                    let r = Int(bgra[off + 2])
                    let lum = (r * 30 + g * 59 + b * 11) / 100

                    if inp.trackMode == "red-pen" {
                        let isRedPen = r > 145 && (r - g) > 50 && (r - b) > 50
                        let isBrightInkOnDark =
                            darkSlide &&
                            (
                                (r > 165 && g > 145 && b < 115) || // yellow / orange ink
                                (g > 150 && b > 165 && r < 120) || // cyan ink
                                (r > 160 && (r - g) > 45 && (r - b) > 45)
                            )
                        let isInk = isRedPen || isBrightInkOnDark
                        if hasPrev && isInk && !prevMask[idx] {
                            sumX += (Double(x) + 0.5) / Double(W)
                            sumY += (Double(y) + 0.5) / Double(H)
                            newHits += 1
                        }
                        prevMask[idx] = isInk
                    } else {
                        if hasPrev && abs(lum - prevLum[idx]) > 22 {
                            sumX += (Double(x) + 0.5) / Double(W)
                            sumY += (Double(y) + 0.5) / Double(H)
                            newHits += 1
                        }
                        prevLum[idx] = lum
                    }
                }
            }
            hasPrev = true
            let actualTlSec = clip.startSec + max(0.0, pts - clip.inSec)
            if newHits >= 6 && newHits < (W * H) / 4 {
                samples.append(ActiveSample(
                    tlSec: actualTlSec,
                    cx: sumX / Double(newHits),
                    cy: sumY / Double(newHits),
                    count: newHits
                ))
            }
        }
        nextT += 0.25
    }
    reader.cancelReading()

    guard let first = samples.first, let last = samples.last else { return nil }
    let csF = Int(round(clip.startSec * exactFps))
    let ceF = Int(round(clip.endSec * exactFps))
    let leadIn = max(csF + 2, Int(round((first.tlSec - 0.18) * exactFps)))
    let leadOut = min(ceF - 2, Int(round((last.tlSec + 0.85) * exactFps)))
    if leadOut - leadIn < rampFrames + 4 { return nil }

    var segs: [CameraSegOut] = [
        CameraSegOut(tlFrame: csF, useClipBase: true, scale: nil, posX: nil, posY: nil, targetSrcX: nil, targetSrcY: nil),
        CameraSegOut(
            tlFrame: leadIn - rampFrames > csF ? leadIn - rampFrames : csF + 1,
            useClipBase: true,
            scale: nil,
            posX: nil,
            posY: nil,
            targetSrcX: nil,
            targetSrcY: nil
        ),
        CameraSegOut(
            tlFrame: leadIn,
            useClipBase: false,
            scale: inp.zoomScalePct,
            posX: nil,
            posY: nil,
            targetSrcX: first.cx,
            targetSrcY: first.cy
        )
    ]

    let mid = samples[samples.count / 2]
    if hypot(mid.cx - first.cx, mid.cy - first.cy) > 0.18 {
        let panStart = Int(round((mid.tlSec - 0.25) * exactFps))
        let panEnd = panStart + max(8, rampFrames - 2)
        if panStart > leadIn + 8 && panEnd < leadOut - rampFrames {
            segs.append(CameraSegOut(
                tlFrame: panStart,
                useClipBase: false,
                scale: inp.zoomScalePct,
                posX: nil,
                posY: nil,
                targetSrcX: first.cx,
                targetSrcY: first.cy
            ))
            segs.append(CameraSegOut(
                tlFrame: panEnd,
                useClipBase: false,
                scale: inp.zoomScalePct,
                posX: nil,
                posY: nil,
                targetSrcX: mid.cx,
                targetSrcY: mid.cy
            ))
            segs.append(CameraSegOut(
                tlFrame: max(panEnd + 4, leadOut - rampFrames),
                useClipBase: false,
                scale: inp.zoomScalePct,
                posX: nil,
                posY: nil,
                targetSrcX: mid.cx,
                targetSrcY: mid.cy
            ))
        } else {
            segs.append(CameraSegOut(
                tlFrame: max(leadIn + 2, leadOut - rampFrames),
                useClipBase: false,
                scale: inp.zoomScalePct,
                posX: nil,
                posY: nil,
                targetSrcX: first.cx,
                targetSrcY: first.cy
            ))
        }
    } else {
        segs.append(CameraSegOut(
            tlFrame: max(leadIn + 2, leadOut - rampFrames),
            useClipBase: false,
            scale: inp.zoomScalePct,
            posX: nil,
            posY: nil,
            targetSrcX: first.cx,
            targetSrcY: first.cy
        ))
    }

    segs.append(CameraSegOut(tlFrame: leadOut, useClipBase: true, scale: nil, posX: nil, posY: nil, targetSrcX: nil, targetSrcY: nil))
    segs.append(CameraSegOut(tlFrame: ceF, useClipBase: true, scale: nil, posX: nil, posY: nil, targetSrcX: nil, targetSrcY: nil))
    return CameraMoveOut(clipIdx: clip.idx, segments: segs)
}

func cmdTrackRedPen(inPath: String, outPath: String) throws {
    let inp = try JSONDecoder().decode(TrackCameraInput.self, from: Data(contentsOf: URL(fileURLWithPath: inPath)))
    let clips = inp.clips
    let results = LockedResults<CameraMoveOut?>(count: clips.count)
    let firstErr = LockedError()
    let sem = DispatchSemaphore(value: 3)

    DispatchQueue.concurrentPerform(iterations: clips.count) { idx in
        sem.wait()
        defer { sem.signal() }
        do {
            results.set(idx, try trackClipActiveInk(clip: clips[idx], inp: inp))
        } catch {
            firstErr.record(error)
        }
    }
    if let err = firstErr.get() { throw err }

    let moves = results.values().compactMap { $0 }.compactMap { $0 }
    let encoded = try JSONEncoder().encode(TrackCameraOutput(moves: moves))
    try encoded.write(to: URL(fileURLWithPath: outPath))
}

// =========================================================================
// Command 5: export-transcript-chunks (vDSP Valley-Aware Audio Chunker)
// =========================================================================

struct ExportTranscriptChunksInput: Codable, Sendable {
    let clips: [V1ClipInput]
    let scope: String // "full" | "io"
    let inSec: Double?
    let outSec: Double?
    let targetChunkSec: Double?
    let tempDir: String
}

struct VoicedSpanOut: Codable, Sendable {
    let local_start: Double
    let local_end: Double
}

struct TranscriptChunkOut: Codable, Sendable {
    let chunk_idx: Int
    let m4a_path: String
    let tl_start_sec: Double
    let tl_end_sec: Double
    let dur_sec: Double
    let voiced_spans: [VoicedSpanOut]
}

struct ExportTranscriptChunksOutput: Codable, Sendable {
    let chunks: [TranscriptChunkOut]
    let scope_start_sec: Double
    let scope_end_sec: Double
}

func writeFloatSamplesToM4a(samples: [Float], outUrl: URL) throws {
    try? FileManager.default.removeItem(at: outUrl)
    guard let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: TARGET_SR, channels: 1, interleaved: false) else {
        throw NSError(domain: "Kahamatic", code: 10, userInfo: [NSLocalizedDescriptionKey: "Cannot allocate PCM format"])
    }
    let settings: [String: Any] = [
        AVFormatIDKey: kAudioFormatMPEG4AAC,
        AVSampleRateKey: TARGET_SR,
        AVNumberOfChannelsKey: 1,
        AVEncoderBitRateKey: 32000
    ]
    do {
        let file = try AVAudioFile(forWriting: outUrl, settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
        let chunkCap = 16384
        var off = 0
        try samples.withUnsafeBufferPointer { src in
            guard let base = src.baseAddress else { return }
            while off < samples.count {
                let n = min(chunkCap, samples.count - off)
                guard let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(n)) else { break }
                buf.frameLength = AVAudioFrameCount(n)
                if let dst = buf.floatChannelData?[0] {
                    dst.update(from: base + off, count: n)
                }
                try file.write(from: buf)
                off += n
            }
        }
    }
}

func extractVoicedSpansFromRms(rms10: [Float]) -> [VoicedSpanOut] {
    let n = rms10.count
    if n < 3 { return [] }
    let sorted = rms10.sorted()
    let floorVal = sorted[max(0, n / 5)]
    let peakVal = sorted.last ?? 0
    if peakVal < 0.0025 { return [] }
    let thresh = max(Float(0.0045), max(floorVal * 2.2, peakVal * 0.08))
    let lowThresh = thresh * 0.45

    var voiced = rms10.map { $0 >= thresh }
    for i in 1..<n {
        if !voiced[i] && voiced[i - 1] && rms10[i] >= lowThresh { voiced[i] = true }
    }
    for i in stride(from: n - 2, through: 0, by: -1) {
        if !voiced[i] && voiced[i + 1] && rms10[i] >= lowThresh { voiced[i] = true }
    }

    var raw: [(Double, Double)] = []
    var inV = false
    var st = 0
    for i in 0..<n {
        if voiced[i] && !inV {
            inV = true
            st = i
        } else if !voiced[i] && inV {
            inV = false
            raw.append((Double(st) * 0.01, Double(i) * 0.01))
        }
    }
    if inV {
        raw.append((Double(st) * 0.01, Double(n) * 0.01))
    }

    var merged: [VoicedSpanOut] = []
    for (s, e) in raw {
        if let last = merged.last, s - last.local_end < 0.18 {
            merged[merged.count - 1] = VoicedSpanOut(local_start: last.local_start, local_end: e)
        } else if e - s >= 0.06 {
            merged.append(VoicedSpanOut(local_start: (s * 1000).rounded() / 1000, local_end: (e * 1000).rounded() / 1000))
        }
    }
    return merged
}

func cmdExportTranscriptChunks(inPath: String, outPath: String) throws {
    let inp = try JSONDecoder().decode(ExportTranscriptChunksInput.self, from: Data(contentsOf: URL(fileURLWithPath: inPath)))
    guard !inp.clips.isEmpty else {
        let empty = ExportTranscriptChunksOutput(chunks: [], scope_start_sec: 0, scope_end_sec: 0)
        try JSONEncoder().encode(empty).write(to: URL(fileURLWithPath: outPath))
        return
    }

    let minClipStart = inp.clips.map { $0.startSec }.min() ?? 0.0
    let maxClipEnd = inp.clips.map { $0.endSec }.max() ?? 0.0
    let scopeStart: Double
    let scopeEnd: Double
    if inp.scope == "io", let iS = inp.inSec, let oS = inp.outSec, oS > iS {
        scopeStart = max(0.0, iS)
        scopeEnd = oS
    } else {
        scopeStart = max(0.0, minClipStart)
        scopeEnd = maxClipEnd
    }

    let totalDur = max(0.0, scopeEnd - scopeStart)
    if totalDur < 0.1 {
        let empty = ExportTranscriptChunksOutput(chunks: [], scope_start_sec: scopeStart, scope_end_sec: scopeEnd)
        try JSONEncoder().encode(empty).write(to: URL(fileURLWithPath: outPath))
        return
    }

    let dirUrl = URL(fileURLWithPath: inp.tempDir, isDirectory: true)
    try FileManager.default.createDirectory(at: dirUrl, withIntermediateDirectories: true)

    let targetChunk = max(15.0, min(90.0, inp.targetChunkSec ?? 45.0))
    let searchMargin = 6.0
    var chunksOut: [TranscriptChunkOut] = []
    var cursor = scopeStart
    var chunkIdx = 0

    while cursor < scopeEnd - 0.08 {
        let remaining = scopeEnd - cursor
        let winEnd: Double
        if remaining <= targetChunk + searchMargin {
            winEnd = scopeEnd
        } else {
            // Read slightly past targetChunk to pick the quietest natural speech pause
            let probeStart = max(cursor + 8.0, cursor + targetChunk - searchMargin)
            let probeEnd = min(scopeEnd, cursor + targetChunk + searchMargin)
            let probeSamples = readAudioWindowSamples(clips: inp.clips, winStartSec: probeStart, winEndSec: probeEnd)
            let probeRms = computeRms10ms(samples: probeSamples)
            var bestCut = cursor + targetChunk
            if probeRms.count >= 12 {
                // Smoothed 120ms valley energy so we split cleanly between sentences/clauses
                var bestEnergy = Float.greatestFiniteMagnitude
                var bestK = probeRms.count / 2
                for k in 6..<(probeRms.count - 6) {
                    var sum: Float = 0
                    for j in (k - 5)...(k + 5) { sum += probeRms[j] }
                    if sum < bestEnergy {
                        bestEnergy = sum
                        bestK = k
                    }
                }
                bestCut = probeStart + Double(bestK) * 0.01
            }
            winEnd = min(scopeEnd, max(cursor + 10.0, bestCut))
        }

        let samples = readAudioWindowSamples(clips: inp.clips, winStartSec: cursor, winEndSec: winEnd)
        let rms10 = computeRms10ms(samples: samples)
        let peak = rms10.max() ?? 0
        if peak >= 0.0025 {
            chunkIdx += 1
            let m4aUrl = dirUrl.appendingPathComponent(String(format: "sub_chunk_%03d.m4a", chunkIdx))
            try writeFloatSamplesToM4a(samples: samples, outUrl: m4aUrl)
            let spans = extractVoicedSpansFromRms(rms10: rms10)
            chunksOut.append(TranscriptChunkOut(
                chunk_idx: chunkIdx,
                m4a_path: m4aUrl.path,
                tl_start_sec: cursor,
                tl_end_sec: winEnd,
                dur_sec: winEnd - cursor,
                voiced_spans: spans
            ))
        }
        cursor = winEnd
    }

    let outObj = ExportTranscriptChunksOutput(
        chunks: chunksOut,
        scope_start_sec: scopeStart,
        scope_end_sec: scopeEnd
    )
    try JSONEncoder().encode(outObj).write(to: URL(fileURLWithPath: outPath))
}

// =========================================================================
// Command 7: layout-subtitle-cues (Batch CoreText Kinetic Subtitle Layout)
// =========================================================================

struct SubtitleWordInput: Codable, Sendable {
    let word: String
    let startSec: Double
    let endSec: Double
}

struct SubtitleCueInput: Codable, Sendable {
    let id: String
    let startSec: Double
    let endSec: Double
    let text: String
    let words: [SubtitleWordInput]?
}

struct LayoutSubtitleCuesInput: Codable, Sendable {
    let cues: [SubtitleCueInput]
    let clips: [V1ClipInput]
    let fps: Int
    let fpsExact: Double?
    let displayMode: String // "cue" | "word"
    let style: String       // "clean-rise" | "pop-bounce" | "kinetic-stack" | "slide-whip"
    let fontPostScript: String
    let fontSize: Double
    let colorHex: String
    let accentColorHex: String?
    let positionMode: String
    let lineGap: Double
    let wordSpacingPx: Double
    let frameWidth: Int
    let frameHeight: Int
    let framePngPath: String?
}

struct LayoutSubtitleCuesOutput: Codable, Sendable {
    let words: [AlignedWordOut]
}

func wrapTokensIntoBalancedLines(tokens: [String], metrics: [WordMetrics], maxWidthPx: Double, wordSpacingPx: Double) -> [[Int]] {
    let n = tokens.count
    if n <= 1 { return n == 1 ? [[0]] : [] }
    let fullW = metrics.reduce(0.0) { $0 + $1.adv } + Double(n - 1) * wordSpacingPx
    if fullW <= maxWidthPx {
        return [Array(0..<n)]
    }
    var bestSplit = n / 2
    var bestDiff = Double.infinity
    for sp in 1..<n {
        let w1 = (0..<sp).reduce(0.0) { $0 + metrics[$1].adv } + Double(sp - 1) * wordSpacingPx
        let w2 = (sp..<n).reduce(0.0) { $0 + metrics[$1].adv } + Double(n - sp - 1) * wordSpacingPx
        let diff = abs(w1 - w2) + (w1 > maxWidthPx ? (w1 - maxWidthPx) * 2.0 : 0.0) + (w2 > maxWidthPx ? (w2 - maxWidthPx) * 2.0 : 0.0)
        if diff < bestDiff {
            bestDiff = diff
            bestSplit = sp
        }
    }
    return [Array(0..<bestSplit), Array(bestSplit..<n)]
}

func cmdLayoutSubtitleCues(inPath: String, outPath: String) throws {
    let inp = try JSONDecoder().decode(LayoutSubtitleCuesInput.self, from: Data(contentsOf: URL(fileURLWithPath: inPath)))
    let fw = Double(max(320, inp.frameWidth))
    let fh = Double(max(320, inp.frameHeight))
    let isVertical = fh > fw
    let exactFps = max(1.0, inp.fpsExact ?? Double(max(1, inp.fps)))
    let frameSec = 1.0 / exactFps
    let accentHex = (inp.accentColorHex?.isEmpty == false) ? inp.accentColorHex! : "#FFFFFF"

    var baseCenterX = 0.5
    var baseAnchorY = isVertical ? 0.78 : 0.86
    var anchorMode = "center"

    if inp.positionMode == "auto", let png = inp.framePngPath, let busy = computePngBusyGrid(pngPath: png) {
        let yCands = isVertical ? [0.76, 0.82, 0.22, 0.50] : [0.86, 0.80, 0.90, 0.16, 0.22]
        var bestCost = Double.infinity
        for yc in yCands {
            let frac = boxBusyFraction(busy: busy, gw: 192, gh: 108, x0: 0.14, y0: max(0.02, yc - 0.09), x1: 0.86, y1: min(0.98, yc + 0.05))
            let bias = (yc > 0.7 ? 0.0 : 0.08)
            let cost = frac * 10.0 + bias
            if cost < bestCost {
                bestCost = cost
                baseAnchorY = yc
            }
        }
    } else if inp.positionMode != "auto" {
        let g = gridTargetNorm(mode: inp.positionMode)
        baseCenterX = g.x
        baseAnchorY = g.y
        anchorMode = g.anchorMode
    }

    var allOut: [AlignedWordOut] = []
    let maxLinePx = fw * 0.86

    for cue in inp.cues {
        let cleanText = cue.text.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
        if cleanText.isEmpty || cue.endSec <= cue.startSec { continue }
        let words = cleanText.split(separator: " ").map(String.init)
        if words.isEmpty { continue }

        let cueEndSnapped = max(cue.startSec + frameSec, Double(Int(round(cue.endSec * exactFps))) / exactFps)
        let cueStartSnapped = min(cueEndSnapped - frameSec, Double(Int(round(cue.startSec * exactFps))) / exactFps)

        if inp.displayMode == "word" && words.count >= 1 {
            // Word-by-word kinetic reveal inside cue timespan.
            // Prefer exact native word timestamps from gemini-3.5-transcribe when word counts match;
            // fall back to Apple Silicon vDSP acoustic onset detection if the user edited the cue text.
            let useStack = inp.style == "kinetic-stack"
            var onsets: [Double] = []
            if let nativeWords = cue.words, nativeWords.count == words.count {
                var prevOnset = cueStartSnapped
                for (wi, nw) in nativeWords.enumerated() {
                    let rawSt = max(cueStartSnapped, min(cueEndSnapped - frameSec, nw.startSec))
                    var snapped = Double(Int(round(rawSt * exactFps))) / exactFps
                    if wi > 0 && snapped < prevOnset {
                        snapped = prevOnset
                    }
                    if snapped > cueEndSnapped - frameSec {
                        snapped = max(cueStartSnapped, cueEndSnapped - frameSec)
                    }
                    onsets.append(snapped)
                    prevOnset = snapped
                }
            } else {
                let audioSamples = inp.clips.isEmpty ? [] : readAudioWindowSamples(clips: inp.clips, winStartSec: cueStartSnapped, winEndSec: cueEndSnapped)
                onsets = detectWordOnsetSeconds(samples: audioSamples, winStart: cueStartSnapped, winEnd: cueEndSnapped, words: words, fpsExact: exactFps)
            }

            let wordInfos = (0..<words.count).map { i -> (m: WordMetrics, fs: Double, col: String?) in
                let isAccent = useStack && i == words.count - 1 && words.count > 1
                let fs = isAccent ? round(inp.fontSize * 1.16) : inp.fontSize
                let m = measureWordCoreText(word: words[i], fontPostScript: inp.fontPostScript, fontSize: fs)
                return (m, fs, isAccent ? accentHex : nil)
            }

            let rowIndices: [[Int]]
            if useStack && words.count >= 3 {
                let split = words.count / 2
                rowIndices = [Array(0..<split), Array(split..<words.count)]
            } else {
                rowIndices = wrapTokensIntoBalancedLines(
                    tokens: words,
                    metrics: wordInfos.map { $0.m },
                    maxWidthPx: maxLinePx,
                    wordSpacingPx: inp.wordSpacingPx
                )
            }

            let maxAsc = wordInfos.map { $0.m.ascent }.max() ?? (inp.fontSize * 0.8)
            let maxDesc = wordInfos.map { $0.m.descent }.max() ?? (inp.fontSize * 0.25)
            let rowStepNorm = ((maxAsc + maxDesc) * inp.lineGap) / fh
            let startY = max(0.12, min(0.90 - Double(max(0, rowIndices.count - 1)) * rowStepNorm, baseAnchorY - Double(max(0, rowIndices.count - 1)) * rowStepNorm * 0.5))

            for (rIdx, idxs) in rowIndices.enumerated() {
                let rw = idxs.reduce(0.0) { $0 + wordInfos[$1].m.adv } + Double(max(0, idxs.count - 1)) * inp.wordSpacingPx
                let halfW = min(0.45, rw / (2.0 * fw))
                var rowCenterX = baseCenterX
                if anchorMode == "left" {
                    rowCenterX = max(0.06 + halfW, baseCenterX + halfW - 0.12)
                } else if anchorMode == "right" {
                    rowCenterX = min(0.94 - halfW, baseCenterX - halfW + 0.12)
                }
                rowCenterX = max(0.05 + halfW, min(0.95 - halfW, rowCenterX))
                let rowY = startY + Double(rIdx) * rowStepNorm
                var curX = rowCenterX * fw - rw / 2.0

                for wi in idxs {
                    let info = wordInfos[wi]
                    let posX = (curX - info.m.xMin) / fw
                    let centerX = (curX + info.m.inkW / 2.0) / fw
                    let centerY = rowY - (info.m.ascent * 0.42) / fh
                    allOut.append(AlignedWordOut(
                        word: words[wi],
                        startSec: onsets[wi],
                        endSec: cueEndSnapped,
                        posX: posX,
                        posY: rowY,
                        centerX: centerX,
                        centerY: centerY,
                        lineIdx: rIdx,
                        fontSize: info.fs != inp.fontSize ? info.fs : nil,
                        colorHex: info.col,
                        widthPx: info.m.inkW,
                        heightPx: info.m.h
                    ))
                    curX += info.m.adv + inp.wordSpacingPx
                }
            }
        } else {
            // Cue-by-cue kinetic subtitle (1 single crisp graphic layer when cue fits on 1 line, or 2 clean stacked lines)
            let fullM = measureWordCoreText(word: cleanText, fontPostScript: inp.fontPostScript, fontSize: inp.fontSize)
            var linesText: [String] = [cleanText]
            if fullM.adv > maxLinePx && words.count >= 2 {
                let wordMs = words.map { measureWordCoreText(word: $0, fontPostScript: inp.fontPostScript, fontSize: inp.fontSize) }
                let rowIdxs = wrapTokensIntoBalancedLines(tokens: words, metrics: wordMs, maxWidthPx: maxLinePx, wordSpacingPx: inp.wordSpacingPx * 0.5)
                linesText = rowIdxs.map { idxs in idxs.map { words[$0] }.joined(separator: " ") }
            }

            let lineMs = linesText.map { measureWordCoreText(word: $0, fontPostScript: inp.fontPostScript, fontSize: inp.fontSize) }
            let maxAsc = lineMs.map { $0.ascent }.max() ?? (inp.fontSize * 0.8)
            let maxDesc = lineMs.map { $0.descent }.max() ?? (inp.fontSize * 0.25)
            let rowStepNorm = ((maxAsc + maxDesc) * inp.lineGap) / fh
            let startY = max(0.12, min(0.90 - Double(max(0, linesText.count - 1)) * rowStepNorm, baseAnchorY - Double(max(0, linesText.count - 1)) * rowStepNorm * 0.5))

            for (rIdx, lineStr) in linesText.enumerated() {
                let m = lineMs[rIdx]
                let halfW = min(0.45, m.adv / (2.0 * fw))
                var rowCenterX = baseCenterX
                if anchorMode == "left" {
                    rowCenterX = max(0.06 + halfW, baseCenterX + halfW - 0.12)
                } else if anchorMode == "right" {
                    rowCenterX = min(0.94 - halfW, baseCenterX - halfW + 0.12)
                }
                rowCenterX = max(0.05 + halfW, min(0.95 - halfW, rowCenterX))
                let rowY = startY + Double(rIdx) * rowStepNorm
                let leftPx = rowCenterX * fw - m.adv / 2.0
                let posX = (leftPx - m.xMin) / fw
                let centerX = (leftPx + m.inkW / 2.0) / fw
                let centerY = rowY - (m.ascent * 0.42) / fh

                allOut.append(AlignedWordOut(
                    word: lineStr,
                    startSec: cueStartSnapped,
                    endSec: cueEndSnapped,
                    posX: posX,
                    posY: rowY,
                    centerX: centerX,
                    centerY: centerY,
                    lineIdx: rIdx,
                    fontSize: nil,
                    colorHex: nil,
                    widthPx: m.inkW,
                    heightPx: m.h
                ))
            }
        }
    }

    try JSONEncoder().encode(LayoutSubtitleCuesOutput(words: allOut)).write(to: URL(fileURLWithPath: outPath))
}

// =========================================================================
// Main Entrypoint
// =========================================================================

let args = CommandLine.arguments
if args.count < 3 {
    fputs("Usage: kahamatic-helper <list-fonts|analyze-phase1|align-io-words|track-red-pen|export-transcript-chunks|layout-subtitle-cues> [in.json] <out.json>\n", stderr)
    exit(2)
}

do {
    let cmd = args[1]
    switch cmd {
    case "list-fonts":
        try cmdListFonts(outPath: args.last!)
    case "analyze-phase1":
        guard args.count >= 4 else { throw NSError(domain: "Kahamatic", code: 2, userInfo: [NSLocalizedDescriptionKey: "Missing input/output paths"]) }
        try cmdAnalyzePhase1(inPath: args[2], outPath: args[3])
    case "align-io-words":
        guard args.count >= 4 else { throw NSError(domain: "Kahamatic", code: 2, userInfo: [NSLocalizedDescriptionKey: "Missing input/output paths"]) }
        try cmdAlignIoWords(inPath: args[2], outPath: args[3])
    case "track-red-pen":
        guard args.count >= 4 else { throw NSError(domain: "Kahamatic", code: 2, userInfo: [NSLocalizedDescriptionKey: "Missing input/output paths"]) }
        try cmdTrackRedPen(inPath: args[2], outPath: args[3])
    case "export-transcript-chunks":
        guard args.count >= 4 else { throw NSError(domain: "Kahamatic", code: 2, userInfo: [NSLocalizedDescriptionKey: "Missing input/output paths"]) }
        try cmdExportTranscriptChunks(inPath: args[2], outPath: args[3])
    case "layout-subtitle-cues":
        guard args.count >= 4 else { throw NSError(domain: "Kahamatic", code: 2, userInfo: [NSLocalizedDescriptionKey: "Missing input/output paths"]) }
        try cmdLayoutSubtitleCues(inPath: args[2], outPath: args[3])
    default:
        throw NSError(domain: "Kahamatic", code: 3, userInfo: [NSLocalizedDescriptionKey: "Unknown command: \(cmd)"])
    }
} catch {
    fputs("kahamatic-helper error: \(error)\n", stderr)
    exit(1)
}
