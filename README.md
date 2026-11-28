<div align="center">

# KahamaticPRO

**An open-source, all-in-one Adobe Premiere Pro CEP extension for motion curves, live camera framing, kinetic Bangla & English typography, and AI word-level subtitles.**

[![Build & Release](https://github.com/kamru1i/KahamaticPRO/actions/workflows/release.yml/badge.svg)](https://github.com/kamru1i/KahamaticPRO/actions/workflows/release.yml)
[![Latest Release](https://img.shields.io/github/v/release/kamru1i/KahamaticPRO?include_prereleases&label=Release&color=f59e0b)](https://github.com/kamru1i/KahamaticPRO/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e.svg)](./LICENSE)
[![Host: Adobe Premiere Pro](https://img.shields.io/badge/Adobe%20Premiere%20Pro-2020%2B%20(CEP)-9999ff.svg)](https://www.adobe.com/products/premiere.html)
[![Platform: macOS Apple Silicon](https://img.shields.io/badge/macOS-Apple%20Silicon%20(arm64)-111827.svg)](https://github.com/kamru1i/KahamaticPRO/releases)

[Features](#features) · [Architecture & Tech Stack](#architecture--tech-stack) · [Installation](#installation) · [Development](#development) · [Roadmap](#roadmap) · [Contributing](#contributing) · [License](#license)

</div>

---

## Why KahamaticPRO?

Editing high-retention videos, explainers, tutorials, and short-form reels in **Adobe Premiere Pro** usually forces editors to jump between After Effects, third-party caption apps, manual keyframe graphs, and clunky workarounds for **Bangla / Indic Unicode shaping**.

**KahamaticPRO** (`com.kahamatic.pro`) brings these workflows into a single, native dark-mode Premiere Pro panel with **zero runtime dependencies on the user's Mac** — no Python, FFmpeg, Whisper, or Node installation required:

- **Direct Native Premiere Pro Edits** — Generates real Essential Graphics text layers (via reverse-engineered Adobe `AE.ADBE Text` FlatBuffer blobs), native GPU Motion/Crop keyframes, and true Premiere Pro Bezier handles directly inside `.prproj` sequences with automatic integrity checks and instant Undo/Redo.
- **Native Apple Silicon Speed** — Ships a compiled, zero-dependency Swift CLI (`AVFoundation`, `Accelerate/vDSP`, `vImage` NEON, `CoreText`, `CoreGraphics`) for frame analysis, audio chunking, empty-space detection, and exact Bangla & Latin glyph metrics.
- **Built for Multilingual & Bangla Creators** — Handles complex Bengali conjunct shaping, automatic BanglaMN `এ` vowel-sign fallback protection, code-switched Bangla/English transcription, and native word-level kinetic subtitles.

---

## Features

KahamaticPRO is organized into **4 focused workspaces** plus always-available timeline safety utilities in the panel header.

### 1. Flow — After Effects-Style Keyframe Easing (`Flow` Tab)
- **Interactive Cubic-Bezier Graph Editor**: Drag `P1` / `P2` handles directly or choose from **15 built-in curves** (`Easy Ease`, `Smooth`, `Linear`, `Hold`, `Sine`, `Quad`, `Cubic`, `Quart`, `Quint`, `Expo`, `Circ`, `Whip Snap`, `Overshoot`, `Bounce`, `Elastic`) with a live motion preview strip.
- **Flexible Direction & Scope**: Apply curves as `In`, `Out`, or `In & Out` across `All Keys`, `In / Out`, or around the `Playhead`.
- **Per-Property Filtering (`Props`)**: Target specific motion properties (Position, Scale, Rotation, Opacity, Anchor Point, etc.) cleanly.
- **True Native Injection**: Writes authentic Premiere Pro Bezier velocity/influence handles directly into keyframe streams, and automatically bakes smooth multi-keyframe subdivisions for `Bounce` and `Elastic` curves.

### 2. Camera — 2-Way Live Anchor & Smooth Framing (`Camera` Tab)
- **Unified 2-Way Live Anchor Monitor**: Proportional `16:9` / `9:16` monitor pad with live frame capture background and 9 quick alignment targets (`TL`–`BR`). Click or drag the anchor handle to reposition Premiere Pro's Motion Anchor Point live with **zero visual frame shift** — works on both static and keyframed clips and syncs bidirectionally with the Program Monitor.
- **Base-Scale Aware Smooth Zoom**: Reads the clip's actual Effect Controls base scale, prevents accidental no-op zoom runs, generates smooth 8-step Hermite zoom curves over `In / Out`, and preserves `AE.ADBE Crop` edges without clipping artifacts.
- **Multi-Stop Pan Paths & Stay-Zoomed Slide**: Build multi-waypoint pan choreography inside `In / Out`, or use **Slide Here (Stay Zoomed)** right at the playhead to smoothly reframe while remaining zoomed in.
- **Auto Track (`vImage` NEON)**: Detects active pen/ink strokes (`Active Ink`) or presentation slide motion deltas (`Slide Motion`) directly on Apple Silicon and automatically generates smooth camera follows.
- **1-Click Clip Reset**: Cleanly resets camera Motion transforms back to clip defaults.

### 3. Text — Playhead & I/O Kinetic Typography (`Text` Tab)
- **Insert Anywhere**: Drop graphics onto marked **In (`I`) / Out (`O`)** ranges — or directly at the **Playhead** with a configurable default duration (default `4s`) when no I/O range is set.
- **3 Rhythm Modes**: `Word`, `Chunk`, or `Card`, with custom `|` phrase splitting and `Cmd+Enter` quick insertion.
- **Smart Placement**: Either **Auto Empty-Space** frame scanning (analyzes the current video frame via CoreGraphics/vImage to find uncluttered areas) or a `3×3` placement grid.
- **Automatic Non-Overlapping Track Allocation**: Places generated graphics onto clean `V2+` tracks without overwriting existing clips.
- **9 Native Text & Subtitle Styles**:

| Style | Visual Motion | Native Premiere Mechanism |
| --- | --- | --- |
| **Static (No FX)** | Instant, crisp hold with zero movement | Essential Graphics text clip (no extra keyframes) |
| **Soft Fade** | Gentle fade-in and fade-out | Opacity keyframe curve |
| **Smooth Scale** | Subtle, weighted scale-in with ease | Motion Scale + Opacity |
| **Mask Wipe** | Clean directional line/wipe reveal | Native GPU `AE.ADBE Motion > Crop Right` |
| **Word Punch** | Dynamic punch with auto emphasis-word highlight | CoreText emphasis detection + Scale/Highlight |
| **Clean Rise** | Editorial upward slide-and-fade | Position Y + Opacity ease |
| **Pop Bounce** | Elastic overshoot pop-in | Overshoot Scale keyframes |
| **Slide Whip** | Fast directional whip-pan entrance | High-velocity Position X ease |
| **Kinetic Stack** | Energetic stacked multi-word kinetic reveal | Choreographed Position + Scale cadence |

### 4. Subtitles — Gemini 3.5 Word-Level AI Captions (`Subtitles` Tab)
- **Dedicated Gemini 3.5 Transcribe Engine (`gemini-3.5-transcribe`)**: Extracts sequence audio into voiced spans using Apple `vDSP` (`Full` timeline or `In / Out` scope) and transcribes **Bangla**, **English**, or **Auto code-switching** with `VERBATIM` word-level timestamps.
- **Instant Cancellation**: Cancel any in-flight transcription immediately (`Cancel Transcribe` / footer `Cancel`), aborting both the Swift audio helper and live HTTPS request via `AbortSignal`.
- **Inline Transcript Studio**: Edit cues inline, click any cue to seek the Premiere playhead, re-split cues by word count (`2 / 3 / 4 / 6` words per cue), copy text, or export standard **`.SRT`** and **`.TXT`** files.
- **Cue & Word Kinetic Injection**: Apply native Essential Graphics subtitles in either `Cue` or `Word` mode across all **9 styles**, complete with **CoreText** Bangla & Latin shaping and a **BanglaMN tofu guard (`Fix এ`)**.
- **In-Place Restyle Applied Text**: Collapsible tool to batch-update **Font**, **Size**, and **Color** across selected clips or all `V2+` text clips without breaking existing animations or camera zooms.

### Pro Timeline Utilities (Always Available)
- **Persistent Per-Project Undo / Redo**: Automatically snapshots `.prproj` state before structural edits (`~/.kahamatic-pro/history`, rolling FIFO cap of 15) for instant one-click rollback and redo.
- **1-Click Clear I/O**: Clears active Sequence In & Out points straight from the header bar.
- **Named Version Backups**: Saves `<ProjectName>_<label>.prproj` copies beside your project without switching away from your active timeline.
- **Universal Presets & Persistent Config**: Ships with built-in `16:9`, `9:16`, and `YouTube` presets plus unlimited custom presets saved in `~/.kahamatic-pro/settings.json`.
- **1-Click In-App Auto-Updater**: Checks GitHub Releases (`kamru1i/KahamaticPRO`) and updates the installed CEP panel in place.

---

## Architecture & Tech Stack

```mermaid
flowchart LR
    UI["Svelte 5 + Tailwind v4<br/>CEP Panel (Chromium)"]
    JSX["ExtendScript (ES3)<br/>cep/jsx/hostscript.jsx"]
    XML[".prproj XML DOM &<br/>Adobe Text FlatBuffer Engine"]
    SWIFT["Native Swift Helper<br/>(Apple Silicon arm64)"]
    AI["Google Gemini 3.5<br/>Transcribe API"]
    PPRO["Adobe Premiere Pro<br/>Timeline & Project"]

    UI <-->|"CSInterface / evalScript"| JSX
    UI <-->|"CEP Node.js (fs/zlib)"| XML
    UI <-->|"child_process"| SWIFT
    UI <-->|"HTTPS + AbortSignal"| AI
    JSX <--> PPRO
    XML -->|"Atomic Gzip Write<br/>+ Snapshot History"| PPRO
    SWIFT -->|"AVFoundation / vDSP /<br/>vImage / CoreText"| UI
```

| Layer | Technologies |
| --- | --- |
| **Panel UI** | [Svelte 5](https://svelte.dev/), [TypeScript 5.8](https://www.typescriptlang.org/), [Tailwind CSS v4](https://tailwindcss.com/) (downleveled for CEP Chromium 99 via [LightningCSS](https://lightningcss.dev/)), [Lucide Icons](https://lucide.dev/), [Zod v4](https://zod.dev/), [Vite 6](https://vite.dev/) |
| **Premiere Pro Bridge** | Adobe CEP (`CSXS 9.0+`), strict ES3 ASCII ExtendScript (`cep/jsx/hostscript.jsx`), atomic gzipped `.prproj` XML DOM engine (`@xmldom/xmldom`), reverse-engineered Adobe `AE.ADBE Text` FlatBuffer encoder/decoder |
| **Native macOS Engine** | Zero-dependency Swift CLI (`native/KahamaticHelper.swift`, `arm64-apple-macos13.0`) using `AVFoundation`, `Accelerate` (`vDSP`, `vImage` NEON), `CoreText`, and `CoreGraphics` |
| **AI Transcription** | Google Gemini API (`gemini-3.5-transcribe`) with verbatim word-level timestamps |
| **Tooling & CI/CD** | [pnpm 12](https://pnpm.io/), [Vitest 3](https://vitest.dev/), `svelte-check`, GitHub Actions (`macos-latest`, `swiftc -O`, Adobe `ZXPSignCmd` v4.1.3) |

---

## Installation

### System Requirements
- **macOS 13 (Ventura) or later** on **Apple Silicon (`arm64` — M1 / M2 / M3 / M4)**
- **Adobe Premiere Pro 2020 (v14.0) or later**
- *(Optional, for AI Subtitles)* A **Google Gemini API key** from [Google AI Studio](https://aistudio.google.com/)

### Option A: Install `.zxp` Release (Recommended for Editors)

1. Download the latest **`KahamaticPRO.zxp`** from the [GitHub Releases](https://github.com/kamru1i/KahamaticPRO/releases) page.
2. Install it using [Anastasiy's Extension Manager](https://install.anastasiy.com/) or [ZXP/UXP Installer](https://aescripts.com/learn/zxp-installer/).
3. Restart **Adobe Premiere Pro** and open:
   ```text
   Window -> Extensions -> KahamaticPRO
   ```
4. *(Optional)* Open the **Settings** drawer (gear icon) inside KahamaticPRO and paste your **Gemini API Key** to enable AI Transcription in the `Subtitles` tab.

> **Tip:** Once installed, future updates can be pulled directly from **Settings → Check for Updates** via GitHub Releases.

### Option B: Install from Source (Developers)

```bash
git clone https://github.com/kamru1i/KahamaticPRO.git
cd KahamaticPRO
pnpm install
pnpm build
```

On macOS, compile the native Swift helper into `dist-cep/bin/`:

```bash
mkdir -p dist-cep/bin
swiftc -O -target arm64-apple-macos13.0 native/KahamaticHelper.swift -o dist-cep/bin/kahamatic-helper
chmod 755 dist-cep/bin/kahamatic-helper
codesign --force --sign - dist-cep/bin/kahamatic-helper
```

Then symlink or copy `dist-cep/` into Adobe's CEP extensions folder and enable CEP unsigned debug mode:

```bash
cp -R dist-cep "$HOME/Library/Application Support/Adobe/CEP/extensions/com.kahamatic.pro"
defaults write com.adobe.CSXS.11 PlayerDebugMode 1
defaults write com.adobe.CSXS.12 PlayerDebugMode 1
```

Restart Premiere Pro and open `Window -> Extensions -> KahamaticPRO`.

---

## Development

KahamaticPRO uses **`pnpm`** (`pnpm@12.15.0`) and **Node.js 22+**.

```bash
pnpm install      # Install dependencies
pnpm dev          # Start Vite dev server for rapid UI iteration
pnpm test         # Run Vitest unit & real .prproj XML / ExtendScript integration tests
pnpm check        # Run svelte-check + strict TypeScript validation
pnpm build        # Build CEP-safe Chromium 99 bundle + ES3 JSX validation into dist-cep/
pnpm deploy:mac   # Build, stream to a Mac via SSH, compile Swift helper, and reload panel
```

### Repository Structure

```text
KahamaticPRO/
├── .github/workflows/
│   └── release.yml                # CI build, Swift compile, ZXP signing & GitHub Release
├── cep/
│   ├── CSXS/manifest.xml          # Adobe CEP panel manifest (com.kahamatic.pro)
│   ├── jsx/hostscript.jsx         # Strict ES3 ExtendScript Premiere Pro host bridge
│   └── templates/
│       └── premiere_templates.json # Verified native Motion, Crop & Essential Graphics templates
├── native/
│   └── KahamaticHelper.swift      # Zero-dependency Apple Silicon Swift media & CoreText CLI
├── scripts/
│   ├── assemble-cep.mjs           # Assembles dist-cep/ & checks ES3/ASCII JSX compliance
│   ├── deploy-mac.mjs             # Dev SSH deploy + remote swiftc build script
│   └── extract-templates.py       # Utility to extract verified XML templates from .prproj
├── src/
│   ├── App.svelte                 # Main panel shell, sequence strip, Undo/Redo & tab router
│   ├── components/
│   │   ├── FlowTab.svelte         # Interactive Bezier easing graph & curve presets
│   │   ├── CameraTab.svelte       # 2-way Anchor monitor, zoom/pan paths & Auto Track
│   │   ├── TextTab.svelte         # Playhead/I-O kinetic text composer & 9 styles
│   │   ├── SubtitlesTab.svelte    # Gemini 3.5 transcribe, cue editor, export & restyler
│   │   ├── PresetBar.svelte       # Built-in & custom preset switcher
│   │   ├── BackupBar.svelte       # Named .prproj version backups
│   │   └── SettingsDrawer.svelte  # API key, defaults & GitHub self-updater
│   └── lib/
│       ├── easing.ts              # 15 cubic-bezier curves, Premiere handles & Bounce/Elastic baker
│       ├── prproj-xml.ts          # Atomic gzipped .prproj XML reader/writer & validation
│       ├── flatbuffer-text.ts     # Adobe AE.ADBE Text FlatBuffer generator & restyler
│       ├── gemini.ts              # Gemini 3.5 Transcribe client + voiced-span chunking
│       ├── workflows.ts           # End-to-end orchestration for Flow, Camera, Text & Subtitles
│       ├── history.ts             # Persistent per-project .prproj Undo/Redo stack
│       ├── settings.ts            # Persistent user config & presets (~/.kahamatic-pro)
│       ├── updater.ts             # In-app GitHub Releases updater
│       └── cep-node.ts            # Safe CEP Node.js & CSInterface bridge
└── tests/
    ├── engine.test.ts             # Unit + real .prproj XML / FlatBuffer / easing test suite
    └── fixtures/minimal_sequence.xml
```

### Publishing a New Release

Every push to `main` builds and validates `KahamaticPRO.zxp` on `macos-latest` via GitHub Actions. Pushing a semantic version tag publishes a full GitHub Release (`.zxp`, `KahamaticPRO-update.zip`, and `latest.json` for the in-app updater):

```bash
git tag v0.2.0
git push origin v0.2.0
```

> **Optional Signed Certificate:** To sign releases with a persistent `.p12` certificate instead of a temporary self-signed certificate, add `CEP_CERT_BASE64` and `CEP_CERT_PASSWORD` to your repository's **GitHub Actions Secrets**.

---

## Roadmap

KahamaticPRO is actively developed and this README evolves alongside every release. Planned areas of expansion include:

- [ ] Additional kinetic typography styles & customizable animation timing controls
- [ ] Extended Bangla / multilingual typography presets & font pairing kits
- [ ] Expanded Auto Track camera modes & keyframe easing presets
- [ ] Windows native helper parity alongside macOS Apple Silicon
- [ ] Optional offline/local transcription backends alongside Gemini

Have an idea for a new workflow or animation style? [Open an issue](https://github.com/kamru1i/KahamaticPRO/issues) and describe your Premiere Pro use case!

---

## Contributing

Contributions, bug reports, feature ideas, and pull requests are warmly welcome!

1. **Fork** the repository and create a feature branch (`git checkout -b feat/your-feature`).
2. Install dependencies with **`pnpm install`**.
3. Keep `cep/jsx/hostscript.jsx` strictly **ES3 & pure ASCII** (ExtendScript requirement).
4. Ensure all tests and type checks pass before opening a PR:
   ```bash
   pnpm test
   pnpm check
   pnpm build
   ```
5. Update `README.md` if your PR introduces a user-facing feature, workflow, or animation style.
6. Open a **Pull Request** describing what you built and how you tested it.

---

## License

This project is open-source and licensed under the **[MIT License](./LICENSE)** — Copyright © 2026 [Kamrul Islam](https://kamrulislam.me).

You are free to use, modify, distribute, and build upon KahamaticPRO for both personal and commercial projects under the terms of the MIT License.

---

<div align="center">
  Built with care for Premiere Pro editors by <a href="https://kamrulislam.me">Kamrul Islam</a> (<a href="https://github.com/kamru1i">@kamru1i</a>)
</div>
