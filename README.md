# KahamaticPRO

**KahamaticPRO** (`com.kahamatic.pro`) is a single-panel, pro-NLE dark-theme **Adobe Premiere Pro CEP Extension** built with **Svelte 5 + TypeScript + Tailwind v4**, powered on macOS by a zero-dependency native **Apple Silicon Swift engine** (`AVFoundation`, `Accelerate/vDSP`, `CoreText`, `CoreGraphics`) and **Google Gemini 3.5 Transcribe**.

---

## Core Tabs & Features

1. **Flow Keyframe Easing (`Flow` tab)**
   - After Effects Flow-style interactive cubic-bezier curve editor (`15` built-in curves including `Easy Ease`, `Expo`, `Quint`, `Whip Snap`, `Overshoot`, `Bounce`, `Elastic` + custom draggable handles).
   - Applies native Premiere Pro Bezier handles (or baked Bounce/Elastic subdivisions) across `All Keys`, `In / Out`, or `Playhead`, with per-property filtering (`Props`).
2. **2-Way Live Anchor & Smooth Camera (`Camera` tab)**
   - **Unified 2-Way Anchor Pad**: Click/drag the anchor handle inside the proportional monitor (`16:9` / `9:16`) to relocate Premiere Pro's Motion Anchor Point live with zero frame shift — on both static and keyframed clips — synced bidirectionally with the Program Monitor.
   - **Base-Scale Aware Zoom + Stay-Zoomed Pan**: Reads your clip's actual Effect Controls base scale, prevents no-op zooms, supports **Multi-Stop Pan Paths** inside `I..O` as well as live **Slide Here (Stay Zoomed)** at the playhead, and preserves `AE.ADBE Crop` edges cleanly.
   - **Auto Track**: Detects Red Pen / Active Ink or Slide Motion deltas via `vImage` NEON and generates smooth Hermite camera pans/zooms.
3. **Text on I/O or Playhead (`Text` tab)**
   - Mark **In (`I`)** and **Out (`O`)** — or insert directly at the **Playhead** with configurable default duration (`4s`) — type any Bangla or English phrase (`|` for custom splits, `Cmd+Enter` to insert), choose **Static (No FX)** or 8 animation styles (`Soft Fade`, `Smooth Scale`, `Mask Wipe`, `Word Punch`, `Clean Rise`, `Pop Bounce`, `Slide Whip`, `Kinetic Stack`), and pick **Word**, **Chunk**, or **Card** mode with **Auto Empty-Space** frame scanning or a `3×3` placement grid.
4. **Subtitles (`Subtitles` tab)**
   - **Auto Transcription (`gemini-3.5-transcribe`)**: Extracts timeline audio chunks via Apple `vDSP` (`Full` or `In / Out` scope) and transcribes Bangla, English, or Auto code-switching with native word-level timestamps (`VERBATIM`).
   - **Instant Cancel**: Cancel in-flight transcription anytime (`Cancel Transcribe` / footer `Cancel`), immediately stopping the native helper and HTTPS request.
   - **Subtitles (`Cue` / `Word` modes)**: Applies native Premiere Pro Essential Graphics text layers with CoreText Bangla & Latin shaping, `Static` or 8 animation styles, BanglaMN tofu guard (`Fix এ`), `.SRT`/`.TXT` export, and in-place **Restyle Applied Text** (`Font / Size / Color`).
5. **Pro Timeline Utilities**
   - **Persistent Undo / Redo**: Per-project pre-edit `.prproj` snapshot stack (`~/.kahamatic-pro/history`) with one-click revert/restore.
   - **1-Click Clear I/O**: Clear Sequence In & Out points directly from the sequence strip.
   - **Named Version Backups**: Save `<ProjectName>_<label>.prproj` copies in-place without leaving your working project.
   - **Universal Presets & Persistent Settings**: Built-in 16:9, 9:16, and YouTube presets plus unlimited custom presets stored safely in `~/.kahamatic-pro/settings.json`.

---

## Development & Mac Deployment (`pnpm`)

### Prerequisites (Dev Machine)
- Node.js 22+ and **pnpm** (`corepack enable` / `pnpm@12.15.0`)
- No extra dependencies (Python/FFmpeg/Whisper/Node/Swift) are required on end-user Macs when installing `.zxp` releases.

### Commands
```bash
pnpm install      # Install workspace dependencies
pnpm test         # Run Vitest unit & XML/ExtendScript integration suite
pnpm check        # Run svelte-check + TypeScript strict check
pnpm build        # Build Chrome 99-safe IIFE bundle + ES3 JSX checks into dist-cep/
pnpm deploy:mac   # Build, stream to Mac via SSH, compile Swift helper, & live-reload panel
```

---

## GitHub Actions Release & In-App Auto-Updater

Push a version tag (`v*`):
```bash
git tag v0.2.0
git push origin v0.2.0
```
`.github/workflows/release.yml` runs on `macos-latest`:
- `pnpm install --frozen-lockfile && pnpm test && pnpm build`
- Compiles `native/KahamaticHelper.swift` (`arm64-apple-macos13.0`) + ad-hoc `codesign`
- Signs `KahamaticPRO.zxp` + packages `KahamaticPRO-update.zip` + `latest.json` onto GitHub Releases.
