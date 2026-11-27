import { z } from "zod";
import { isCepEnvironment, nodeRequire } from "./cep-node";
import type { HistoryEntrySummary, ProjectHistoryStatus } from "./types";

export const MAX_HISTORY_ENTRIES = 15;

export interface HistoryEntry {
  id: string;
  label: string;
  fileName: string;
  createdAt: string;
  sequenceId: string;
  playheadTicks: string;
  projectPath: string;
  byteSize: number;
}

export interface ProjectHistoryManifest {
  version: 1;
  projectPath: string;
  undo: HistoryEntry[];
  redo: HistoryEntry[];
}

export interface StagedSnapshot {
  entry: HistoryEntry;
  filePath: string;
}

const HistoryEntrySchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  fileName: z.string().min(1),
  createdAt: z.string().min(1),
  sequenceId: z.string().catch(""),
  playheadTicks: z.string().catch("0"),
  projectPath: z.string().min(1),
  byteSize: z.number().int().nonnegative().catch(0),
});

const ManifestSchema = z.object({
  version: z.literal(1).catch(1),
  projectPath: z.string().catch(""),
  undo: z.array(HistoryEntrySchema).catch([]),
  redo: z.array(HistoryEntrySchema).catch([]),
});

export function getDefaultHistoryBaseDir(): string {
  const os = nodeRequire<typeof import("node:os")>("os");
  const path = nodeRequire<typeof import("node:path")>("path");
  return path.join(os.homedir(), ".kahamatic-pro", "history");
}

export function getProjectHistoryDir(projectPath: string, baseDir?: string): string {
  const crypto = nodeRequire<typeof import("node:crypto")>("crypto");
  const path = nodeRequire<typeof import("node:path")>("path");
  const normalized = path.resolve(projectPath || "").replace(/\\/g, "/");
  const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  return path.join(baseDir ?? getDefaultHistoryBaseDir(), hash);
}

function getManifestPath(projectPath: string, baseDir?: string): string {
  const path = nodeRequire<typeof import("node:path")>("path");
  return path.join(getProjectHistoryDir(projectPath, baseDir), "manifest.json");
}

function isValidPrprojPayload(buf: Buffer): boolean {
  if (!buf || buf.length < 32) return false;
  const isGzip = buf[0] === 0x1f && buf[1] === 0x8b;
  if (isGzip) return true;
  const head = buf.subarray(0, 64).toString("utf8").trimStart();
  return head.startsWith("<");
}

function safeUnlink(filePath: string): void {
  try {
    const fs = nodeRequire<typeof import("node:fs")>("fs");
    fs.rmSync(filePath, { force: true });
  } catch {
    // ignore cleanup failures
  }
}

function writeManifestAtomic(dir: string, manifest: ProjectHistoryManifest): void {
  const fs = nodeRequire<typeof import("node:fs")>("fs");
  const path = nodeRequire<typeof import("node:path")>("path");
  fs.mkdirSync(dir, { recursive: true });
  const manifestPath = path.join(dir, "manifest.json");
  const tmpPath = path.join(dir, `manifest_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.tmp`);
  fs.writeFileSync(tmpPath, JSON.stringify(manifest, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, manifestPath);
}

function pruneOrphanFiles(dir: string, manifest: ProjectHistoryManifest): void {
  try {
    const fs = nodeRequire<typeof import("node:fs")>("fs");
    const path = nodeRequire<typeof import("node:path")>("path");
    if (!fs.existsSync(dir)) return;
    const referenced = new Set<string>(["manifest.json"]);
    for (const e of manifest.undo) referenced.add(e.fileName);
    for (const e of manifest.redo) referenced.add(e.fileName);

    const nowMs = Date.now();
    for (const f of fs.readdirSync(dir)) {
      if (referenced.has(f)) continue;
      if (!f.endsWith(".prproj") && !f.endsWith(".tmp")) continue;
      const full = path.join(dir, f);
      try {
        const st = fs.statSync(full);
        // Only remove orphan files older than 60s so in-flight staged snapshots are never touched
        if (nowMs - st.mtimeMs > 60_000) {
          fs.rmSync(full, { force: true });
        }
      } catch {
        // ignore stat/rm race
      }
    }
  } catch {
    // ignore
  }
}

export function loadProjectHistory(projectPath: string, baseDir?: string): ProjectHistoryManifest {
  const empty: ProjectHistoryManifest = { version: 1, projectPath, undo: [], redo: [] };
  if (!projectPath || (!baseDir && !isCepEnvironment() && typeof process === "undefined")) {
    return empty;
  }
  const fs = nodeRequire<typeof import("node:fs")>("fs");
  const path = nodeRequire<typeof import("node:path")>("path");
  const dir = getProjectHistoryDir(projectPath, baseDir);
  const manifestPath = getManifestPath(projectPath, baseDir);
  if (!fs.existsSync(manifestPath)) {
    return empty;
  }

  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const parsed = ManifestSchema.safeParse(raw);
    if (!parsed.success) return empty;

    const filterLive = (entries: HistoryEntry[]): HistoryEntry[] =>
      entries.filter((e) => {
        const fp = path.join(dir, e.fileName);
        try {
          const st = fs.statSync(fp);
          return st.isFile() && st.size >= 32;
        } catch {
          return false;
        }
      });

    const manifest: ProjectHistoryManifest = {
      version: 1,
      projectPath: parsed.data.projectPath || projectPath,
      undo: filterLive(parsed.data.undo),
      redo: filterLive(parsed.data.redo),
    };
    return manifest;
  } catch {
    return empty;
  }
}

export function buildHistoryStatus(manifest: ProjectHistoryManifest): ProjectHistoryStatus {
  const topUndo = manifest.undo.length > 0 ? manifest.undo[manifest.undo.length - 1] : null;
  const topRedo = manifest.redo.length > 0 ? manifest.redo[manifest.redo.length - 1] : null;
  const undoEntries: HistoryEntrySummary[] = manifest.undo
    .slice()
    .reverse()
    .map((e) => ({ id: e.id, label: e.label, createdAt: e.createdAt }));
  return {
    canUndo: manifest.undo.length > 0,
    canRedo: manifest.redo.length > 0,
    undoCount: manifest.undo.length,
    redoCount: manifest.redo.length,
    nextUndoLabel: topUndo ? topUndo.label : null,
    nextRedoLabel: topRedo ? topRedo.label : null,
    undoEntries,
  };
}

export function getHistoryStatus(projectPath: string, baseDir?: string): ProjectHistoryStatus {
  if (!projectPath) {
    return {
      canUndo: false,
      canRedo: false,
      undoCount: 0,
      redoCount: 0,
      nextUndoLabel: null,
      nextRedoLabel: null,
      undoEntries: [],
    };
  }
  return buildHistoryStatus(loadProjectHistory(projectPath, baseDir));
}

export function stageSnapshotFile(
  projectPath: string,
  rawPrprojBuf: Buffer,
  meta: { label: string; sequenceId: string; playheadTicks: string },
  baseDir?: string
): StagedSnapshot {
  if (!isValidPrprojPayload(rawPrprojBuf)) {
    throw new Error("Refusing to snapshot invalid or empty .prproj buffer.");
  }
  const fs = nodeRequire<typeof import("node:fs")>("fs");
  const path = nodeRequire<typeof import("node:path")>("path");
  const dir = getProjectHistoryDir(projectPath, baseDir);
  fs.mkdirSync(dir, { recursive: true });

  const id = `snap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const fileName = `${id}.prproj`;
  const filePath = path.join(dir, fileName);
  const tmpPath = `${filePath}.tmp`;

  fs.writeFileSync(tmpPath, rawPrprojBuf);
  fs.renameSync(tmpPath, filePath);

  return {
    filePath,
    entry: {
      id,
      label: (meta.label || "KahamaticPRO Edit").trim().slice(0, 120),
      fileName,
      createdAt: new Date().toISOString(),
      sequenceId: meta.sequenceId || "",
      playheadTicks: meta.playheadTicks || "0",
      projectPath,
      byteSize: rawPrprojBuf.length,
    },
  };
}

export function discardStagedSnapshot(staged: StagedSnapshot | null | undefined): void {
  if (!staged) return;
  safeUnlink(staged.filePath);
}

export function commitUndoSnapshot(
  projectPath: string,
  entry: HistoryEntry,
  baseDir?: string,
  maxEntries = MAX_HISTORY_ENTRIES
): ProjectHistoryStatus {
  const path = nodeRequire<typeof import("node:path")>("path");
  const dir = getProjectHistoryDir(projectPath, baseDir);
  const manifest = loadProjectHistory(projectPath, baseDir);

  // Starting a new edit invalidates any Redo branch — delete old redo files cleanly
  for (const oldRedo of manifest.redo) {
    safeUnlink(path.join(dir, oldRedo.fileName));
  }
  manifest.redo = [];
  manifest.undo.push(entry);

  const cap = Math.max(1, Math.round(maxEntries));
  while (manifest.undo.length > cap) {
    const dropped = manifest.undo.shift();
    if (dropped) safeUnlink(path.join(dir, dropped.fileName));
  }

  manifest.projectPath = projectPath;
  writeManifestAtomic(dir, manifest);
  pruneOrphanFiles(dir, manifest);
  return buildHistoryStatus(manifest);
}

export function peekUndoEntry(
  projectPath: string,
  baseDir?: string
): { entry: HistoryEntry; filePath: string } | null {
  const fs = nodeRequire<typeof import("node:fs")>("fs");
  const path = nodeRequire<typeof import("node:path")>("path");
  const dir = getProjectHistoryDir(projectPath, baseDir);
  const manifest = loadProjectHistory(projectPath, baseDir);
  if (manifest.undo.length === 0) return null;
  const entry = manifest.undo[manifest.undo.length - 1];
  const filePath = path.join(dir, entry.fileName);
  if (!fs.existsSync(filePath)) return null;
  return { entry, filePath };
}

export function peekRedoEntry(
  projectPath: string,
  baseDir?: string
): { entry: HistoryEntry; filePath: string } | null {
  const fs = nodeRequire<typeof import("node:fs")>("fs");
  const path = nodeRequire<typeof import("node:path")>("path");
  const dir = getProjectHistoryDir(projectPath, baseDir);
  const manifest = loadProjectHistory(projectPath, baseDir);
  if (manifest.redo.length === 0) return null;
  const entry = manifest.redo[manifest.redo.length - 1];
  const filePath = path.join(dir, entry.fileName);
  if (!fs.existsSync(filePath)) return null;
  return { entry, filePath };
}

export function commitUndoTransition(
  projectPath: string,
  consumedUndoId: string,
  newRedoEntry: HistoryEntry,
  baseDir?: string,
  maxEntries = MAX_HISTORY_ENTRIES
): ProjectHistoryStatus {
  const path = nodeRequire<typeof import("node:path")>("path");
  const dir = getProjectHistoryDir(projectPath, baseDir);
  const manifest = loadProjectHistory(projectPath, baseDir);

  const idx = manifest.undo.findIndex((e) => e.id === consumedUndoId);
  if (idx >= 0) {
    const [removed] = manifest.undo.splice(idx, 1);
    safeUnlink(path.join(dir, removed.fileName));
  }

  manifest.redo.push(newRedoEntry);
  const cap = Math.max(1, Math.round(maxEntries));
  while (manifest.redo.length > cap) {
    const dropped = manifest.redo.shift();
    if (dropped) safeUnlink(path.join(dir, dropped.fileName));
  }

  manifest.projectPath = projectPath;
  writeManifestAtomic(dir, manifest);
  pruneOrphanFiles(dir, manifest);
  return buildHistoryStatus(manifest);
}

export function commitRedoTransition(
  projectPath: string,
  consumedRedoId: string,
  newUndoEntry: HistoryEntry,
  baseDir?: string,
  maxEntries = MAX_HISTORY_ENTRIES
): ProjectHistoryStatus {
  const path = nodeRequire<typeof import("node:path")>("path");
  const dir = getProjectHistoryDir(projectPath, baseDir);
  const manifest = loadProjectHistory(projectPath, baseDir);

  const idx = manifest.redo.findIndex((e) => e.id === consumedRedoId);
  if (idx >= 0) {
    const [removed] = manifest.redo.splice(idx, 1);
    safeUnlink(path.join(dir, removed.fileName));
  }

  manifest.undo.push(newUndoEntry);
  const cap = Math.max(1, Math.round(maxEntries));
  while (manifest.undo.length > cap) {
    const dropped = manifest.undo.shift();
    if (dropped) safeUnlink(path.join(dir, dropped.fileName));
  }

  manifest.projectPath = projectPath;
  writeManifestAtomic(dir, manifest);
  pruneOrphanFiles(dir, manifest);
  return buildHistoryStatus(manifest);
}
