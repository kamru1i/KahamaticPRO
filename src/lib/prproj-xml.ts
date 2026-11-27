import { DOMParser as XmldomParser, XMLSerializer as XmldomSerializer, type Node as XmldomNode } from "@xmldom/xmldom";
import templatesData from "../../cep/templates/premiere_templates.json";
import { nodeRequire } from "./cep-node";
import { bezierToPremiereHandles, evaluateFlowCurve } from "./easing";
import {
  base64ToBytes,
  buildTextFlatBuffer,
  bytesToBase64,
  decodeTextFlatBuffer,
  hexToBytes,
} from "./flatbuffer-text";
import type {
  AlignedWordBox,
  CameraClipMove,
  CameraSegmentSpec,
  FlowCurveSpec,
  FlowEaseScope,
  KineticStyle,
  Phase1CutPlanItem,
} from "./types";

export const TICKS_PER_SEC = 254016000000n;
export const SYNTHETIC_ORIGIN = 914457600000000n;

export interface PremiereTemplates {
  h352BaseHex: string;
  emptyVideoTrack: string;
  text: {
    trackItem: string;
    componentChain: string;
    geom2: string;
    geom2Params: string[];
    dropShadow: string;
    dropShadowParams: string[];
    textComp: string;
    textParams: string[];
    subClip: string;
    videoClip: string;
    videoMediaSource: string;
    masterClip: string;
    loggingInfo: string;
    audioClipChannelGroups: string;
    masterClipItem: string;
    media: string;
    videoStream: string;
  };
}

const TEMPLATES = templatesData as PremiereTemplates;
const BASE_H352_BYTES = hexToBytes(TEMPLATES.h352BaseHex);

const GC_PRIVATE_TAGS = new Set([
  "VideoClipTrackItem",
  "VideoComponentChain",
  "VideoFilterComponent",
  "VideoComponentParam",
  "SubClip",
  "VideoClip",
]);

function canUseNativeDom(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.DOMParser === "function" &&
    typeof window.XMLSerializer === "function"
  );
}

function parseXmlDocument(xmlString: string): { doc: Document; native: boolean } {
  if (canUseNativeDom()) {
    const parser = new window.DOMParser();
    const doc = parser.parseFromString(xmlString, "application/xml");
    const parseErr = doc.getElementsByTagName("parsererror");
    if (parseErr && parseErr.length > 0) {
      throw new Error(`XML parse error: ${parseErr[0].textContent || "malformed XML"}`);
    }
    return { doc, native: true };
  }
  const parser = new XmldomParser({
    onError: (level: string, msg: string) => {
      if (level === "fatalError") {
        throw new Error(`XML parse error: ${msg}`);
      }
    },
  });
  return { doc: parser.parseFromString(xmlString, "text/xml") as unknown as Document, native: false };
}

function serializeXmlDocument(doc: Document, native: boolean): string {
  const raw = native
    ? new window.XMLSerializer().serializeToString(doc)
    : new XmldomSerializer().serializeToString(doc as unknown as XmldomNode);
  if (raw.startsWith("<?xml")) return raw;
  return `<?xml version="1.0" encoding="UTF-8" ?>\n${raw}`;
}

function isElement(n: Node | null | undefined): n is Element {
  return Boolean(n && n.nodeType === 1);
}

function childElements(el: Element, tagName?: string): Element[] {
  const out: Element[] = [];
  for (let i = 0; i < el.childNodes.length; i++) {
    const c = el.childNodes[i];
    if (isElement(c) && (!tagName || c.tagName === tagName)) {
      out.push(c);
    }
  }
  return out;
}

function findFirstDescendant(el: Element, tagName: string): Element | null {
  const queue: Element[] = [];
  for (let i = 0; i < el.childNodes.length; i++) {
    const c = el.childNodes[i];
    if (isElement(c)) {
      if (c.tagName === tagName) return c;
      queue.push(c);
    }
  }
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    for (let i = 0; i < cur.childNodes.length; i++) {
      const c = cur.childNodes[i];
      if (isElement(c)) {
        if (c.tagName === tagName) return c;
        queue.push(c);
      }
    }
  }
  return null;
}

function findByPath(el: Element, ...tags: string[]): Element | null {
  let cur: Element | null = el;
  for (let idx = 0; idx < tags.length; idx++) {
    if (!cur) return null;
    const curEl: Element = cur;
    const tag = tags[idx];
    let matched: Element | null = null;
    for (let i = 0; i < curEl.childNodes.length; i++) {
      const c = curEl.childNodes[i];
      if (isElement(c) && c.tagName === tag) {
        matched = c;
        break;
      }
    }
    cur = matched || findFirstDescendant(curEl, tag);
  }
  return cur;
}

function getText(el: Element | null, tagName?: string): string {
  if (!el) return "";
  const target = tagName ? findFirstDescendant(el, tagName) : el;
  return (target?.textContent ?? "").trim();
}

function setText(el: Element, value: string): void {
  el.textContent = value;
}

function stripBinaryHash(el: Element): void {
  if (el.hasAttribute("BinaryHash")) {
    el.removeAttribute("BinaryHash");
  }
  for (let i = 0; i < el.childNodes.length; i++) {
    const c = el.childNodes[i];
    if (isElement(c)) stripBinaryHash(c);
  }
}

export function fmtKfNum(v: number): string {
  if (Math.abs(v) < 1e-12) return "0";
  if (Math.abs(v - Math.round(v)) < 1e-9) return `${Math.round(v)}.`;
  return String(v);
}

export function secToFrameTicks(sec: number, frameTicks: bigint): bigint {
  const fpsApprox = Number(TICKS_PER_SEC) / Number(frameTicks);
  const frames = BigInt(Math.round(sec * fpsApprox));
  return frames * frameTicks;
}

export function frameToTicks(frame: number, frameTicks: bigint): bigint {
  return BigInt(frame) * frameTicks;
}

export class PrprojDocument {
  public readonly doc: Document;
  public readonly root: Element;
  public readonly oid = new Map<string, Element>();
  public readonly uid = new Map<string, Element>();
  private readonly nativeDom: boolean;
  private maxOid = 0;
  private readonly newElements: Element[] = [];
  private readonly addedTopSet = new Set<Element>();
  private readonly baselineDangling = new Set<string>();
  private readonly modifiedTrackItemsContainers = new Set<Element>();

  constructor(xmlString: string) {
    const parsed = parseXmlDocument(xmlString);
    this.doc = parsed.doc;
    this.nativeDom = parsed.native;
    this.root = this.doc.documentElement;

    for (let i = 0; i < this.root.childNodes.length; i++) {
      const node = this.root.childNodes[i];
      if (!isElement(node)) continue;
      const o = node.getAttribute("ObjectID");
      if (o) {
        this.oid.set(o, node);
        const n = parseInt(o, 10);
        if (Number.isFinite(n) && n > this.maxOid) this.maxOid = n;
      }
      const u = node.getAttribute("ObjectUID");
      if (u) {
        this.uid.set(u, node);
      }
    }

    const collectBaselineDangling = (el: Element): void => {
      const refId = el.getAttribute("ObjectRef");
      if (refId && !this.oid.has(refId)) {
        this.baselineDangling.add(`ref:${el.tagName}:${refId}`);
      }
      const urefId = el.getAttribute("ObjectURef");
      if (urefId && !this.uid.has(urefId)) {
        this.baselineDangling.add(`uref:${el.tagName}:${urefId}`);
      }
      for (let i = 0; i < el.childNodes.length; i++) {
        const c = el.childNodes[i];
        if (isElement(c)) collectBaselineDangling(c);
      }
    };
    collectBaselineDangling(this.root);
  }

  createEl(tagName: string): Element {
    return typeof this.doc.createElementNS === "function"
      ? this.doc.createElementNS(null, tagName)
      : this.doc.createElement(tagName);
  }

  allocOid(): string {
    this.maxOid += 1;
    return String(this.maxOid);
  }

  newUid(): string {
    const crypto = nodeRequire<typeof import("node:crypto")>("crypto");
    while (true) {
      const u = crypto.randomUUID();
      if (!this.uid.has(u)) {
        return u;
      }
    }
  }

  importXml(xmlSnippet: string): Element {
    const frag = parseXmlDocument(xmlSnippet).doc.documentElement;
    return this.doc.importNode(frag, true) as Element;
  }

  registerTopElement(el: Element): void {
    const o = el.getAttribute("ObjectID");
    if (o) {
      this.oid.set(o, el);
      const n = parseInt(o, 10);
      if (Number.isFinite(n) && n > this.maxOid) this.maxOid = n;
    }
    const u = el.getAttribute("ObjectUID");
    if (u) {
      this.uid.set(u, el);
    }
    this.addedTopSet.add(el);
    this.newElements.push(el);
  }

  flushNewElements(): void {
    for (const el of this.newElements) {
      this.root.appendChild(el);
    }
    this.newElements.length = 0;
  }

  /**
   * Premiere deduplicates repeated BinaryHash payloads (StartKeyframeValue, ModificationState,
   * PremiereFilterPrivateData, TranscriptData) into empty sibling tags referencing an earlier hash.
   * Hydrate empty nodes before any structural pruning so no blob loses its payload.
   */
  hydrateBinaryHashes(): number {
    this.flushNewElements();
    const hashValueMap = new Map<string, string>();
    const emptyNodes: Array<{ el: Element; hash: string }> = [];

    const stack: Element[] = [this.root];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      const h = cur.getAttribute("BinaryHash");
      if (h) {
        const txt = (cur.textContent ?? "").trim();
        if (txt) {
          if (!hashValueMap.has(h)) hashValueMap.set(h, txt);
        } else {
          emptyNodes.push({ el: cur, hash: h });
        }
      }
      for (let i = 0; i < cur.childNodes.length; i++) {
        const c = cur.childNodes[i];
        if (isElement(c)) stack.push(c);
      }
    }

    let hydrated = 0;
    for (const item of emptyNodes) {
      const val = hashValueMap.get(item.hash);
      if (val) {
        item.el.textContent = val;
        hydrated += 1;
      }
    }
    return hydrated;
  }

  /**
   * Detach TrackItem reference tags and safely garbage-collect clip-private OIDs
   * that are no longer referenced anywhere else in the project.
   */
  removeTrackItemRefsWithGc(trackItemsList: Element, refsToRemove: Element[]): number {
    if (refsToRemove.length === 0) return 0;
    this.hydrateBinaryHashes();

    const seedOids: string[] = [];
    for (const r of refsToRemove) {
      const refId = r.getAttribute("ObjectRef");
      if (refId) seedOids.push(refId);
      if (r.parentNode === trackItemsList) {
        trackItemsList.removeChild(r);
      }
    }

    // Re-index any remaining TrackItem refs cleanly
    const remaining = childElements(trackItemsList, "TrackItem");
    for (let i = 0; i < remaining.length; i++) {
      remaining[i].setAttribute("Index", String(i));
    }

    // Walk outgoing ObjectRef links strictly into clip-private element tags
    const candidateOids = new Set<string>();
    const queue = [...seedOids];
    while (queue.length > 0) {
      const oidStr = queue.pop()!;
      if (candidateOids.has(oidStr)) continue;
      const el = this.oid.get(oidStr);
      if (!el || !GC_PRIVATE_TAGS.has(el.tagName)) continue;
      candidateOids.add(oidStr);

      const walkStack: Element[] = [el];
      while (walkStack.length > 0) {
        const cur = walkStack.pop()!;
        const ref = cur.getAttribute("ObjectRef");
        if (ref && !candidateOids.has(ref)) {
          queue.push(ref);
        }
        for (let i = 0; i < cur.childNodes.length; i++) {
          const c = cur.childNodes[i];
          if (isElement(c)) walkStack.push(c);
        }
      }
    }

    if (candidateOids.size === 0) return 0;

    // Protect any candidate still referenced by surviving elements (and transitively its descendants)
    const protectedOids = new Set<string>();
    const protectQueue: string[] = [];
    for (let i = 0; i < this.root.childNodes.length; i++) {
      const top = this.root.childNodes[i];
      if (!isElement(top)) continue;
      const topOid = top.getAttribute("ObjectID") || "";
      if (topOid && candidateOids.has(topOid)) continue;

      const scanStack: Element[] = [top];
      while (scanStack.length > 0) {
        const cur = scanStack.pop()!;
        const ref = cur.getAttribute("ObjectRef");
        if (ref && candidateOids.has(ref) && !protectedOids.has(ref)) {
          protectedOids.add(ref);
          protectQueue.push(ref);
        }
        for (let j = 0; j < cur.childNodes.length; j++) {
          const c = cur.childNodes[j];
          if (isElement(c)) scanStack.push(c);
        }
      }
    }
    while (protectQueue.length > 0) {
      const pid = protectQueue.pop()!;
      const pEl = this.oid.get(pid);
      if (!pEl) continue;
      const walkStack: Element[] = [pEl];
      while (walkStack.length > 0) {
        const cur = walkStack.pop()!;
        const ref = cur.getAttribute("ObjectRef");
        if (ref && candidateOids.has(ref) && !protectedOids.has(ref)) {
          protectedOids.add(ref);
          protectQueue.push(ref);
        }
        for (let j = 0; j < cur.childNodes.length; j++) {
          const c = cur.childNodes[j];
          if (isElement(c)) walkStack.push(c);
        }
      }
    }

    let removedCount = 0;
    for (const oidStr of candidateOids) {
      if (protectedOids.has(oidStr)) continue;
      const el = this.oid.get(oidStr);
      if (!el) continue;
      if (el.parentNode) {
        el.parentNode.removeChild(el);
      }
      this.oid.delete(oidStr);
      this.addedTopSet.delete(el);
      removedCount += 1;
    }
    this.modifiedTrackItemsContainers.add(trackItemsList);
    return removedCount;
  }

  findSequenceGroups(sequenceUid: string): {
    sequence: Element;
    videoTrackGroup: Element;
    audioTrackGroup: Element | null;
  } {
    let seq = this.uid.get(sequenceUid);
    if (!seq) {
      for (const el of this.uid.values()) {
        if (el.tagName === "Sequence") {
          seq = el;
          break;
        }
      }
    }
    if (!seq) {
      throw new Error(`Target Sequence ObjectUID='${sequenceUid}' not found in .prproj XML`);
    }
    const tgs = findFirstDescendant(seq, "TrackGroups");
    if (!tgs) throw new Error("Sequence is missing TrackGroups");
    let vtg: Element | null = null;
    let atg: Element | null = null;
    const refs = tgs.getElementsByTagName("Second");
    for (let i = 0; i < refs.length; i++) {
      const refId = refs[i].getAttribute("ObjectRef");
      if (!refId) continue;
      const grp = this.oid.get(refId);
      if (!grp) continue;
      if (grp.tagName === "VideoTrackGroup" && !vtg) vtg = grp;
      if (grp.tagName === "AudioTrackGroup" && !atg) atg = grp;
    }
    if (!vtg) {
      throw new Error(`VideoTrackGroup not found under Sequence ${sequenceUid}`);
    }
    return { sequence: seq, videoTrackGroup: vtg, audioTrackGroup: atg };
  }

  getVideoTracks(videoTrackGroup: Element): Array<{ trackNum: number; trackRefEl: Element; trackEl: Element }> {
    const tracksEl = findByPath(videoTrackGroup, "TrackGroup", "Tracks") || findFirstDescendant(videoTrackGroup, "Tracks");
    if (!tracksEl) throw new Error("VideoTrackGroup missing Tracks element");
    const refs = childElements(tracksEl, "Track");
    return refs.map((refEl, idx) => {
      const uref = refEl.getAttribute("ObjectURef") || "";
      const trEl = this.uid.get(uref);
      if (!trEl) throw new Error(`Dangling VideoTrack ObjectURef='${uref}'`);
      return { trackNum: idx + 1, trackRefEl: refEl, trackEl: trEl };
    });
  }

  ensureVideoTrackCount(videoTrackGroup: Element, desiredCount: number): Element[] {
    const tracksParent =
      findByPath(videoTrackGroup, "TrackGroup", "Tracks") || findFirstDescendant(videoTrackGroup, "Tracks");
    if (!tracksParent) throw new Error("Missing Tracks container in VideoTrackGroup");
    const nextTrackIdEl = findFirstDescendant(videoTrackGroup, "NextTrackID");

    const existing = this.getVideoTracks(videoTrackGroup);
    while (existing.length < desiredCount) {
      const nextNum = existing.length + 1;
      const newTrack = this.importXml(TEMPLATES.emptyVideoTrack);
      const newUid = this.newUid();
      newTrack.setAttribute("ObjectUID", newUid);

      const idEl = findByPath(newTrack, "Track", "ID");
      if (idEl) setText(idEl, String(nextNum));
      const idxEl = findByPath(newTrack, "Track", "Index");
      if (idxEl) setText(idxEl, String(nextNum - 1));
      const ciIdx = findByPath(newTrack, "ClipItems", "Index");
      if (ciIdx) setText(ciIdx, String(nextNum - 1));
      const tiIdx = findByPath(newTrack, "TransitionItems", "Index");
      if (tiIdx) setText(tiIdx, String(nextNum - 1));

      this.registerTopElement(newTrack);
      const refEl = this.createEl("Track");
      refEl.setAttribute("Index", String(nextNum - 1));
      refEl.setAttribute("ObjectURef", newUid);
      tracksParent.appendChild(refEl);
      existing.push({ trackNum: nextNum, trackRefEl: refEl, trackEl: newTrack });
    }

    if (nextTrackIdEl) {
      const curNext = parseInt(getText(nextTrackIdEl) || "1", 10);
      if (curNext <= desiredCount) {
        setText(nextTrackIdEl, String(desiredCount + 1));
      }
    }
    return existing.map((t) => t.trackEl);
  }

  getClipTrackItemsContainer(trackEl: Element): Element | null {
    const ci = findFirstDescendant(trackEl, "ClipItems");
    if (!ci) return null;
    return childElements(ci, "TrackItems")[0] || null;
  }

  ensureTrackItemsContainer(trackEl: Element): Element {
    const ci = findFirstDescendant(trackEl, "ClipItems");
    if (!ci) throw new Error("VideoTrack missing ClipItems element");
    let tis = childElements(ci, "TrackItems")[0] || null;
    if (!tis) {
      tis = this.createEl("TrackItems");
      tis.setAttribute("Version", "1");
      if (ci.firstChild) {
        ci.insertBefore(tis, ci.firstChild);
      } else {
        ci.appendChild(tis);
      }
    }
    return tis;
  }

  /**
   * Premiere Pro's timeline renderer requires <TrackItems> to be strictly sorted
   * by ascending <Start> ticks with contiguous sequential Index="0..N-1".
   * Out-of-order entries appended past later timestamps fail viewport range-culling
   * and render invisible on the timeline until clicked.
   */
  sortAndReindexTrackItems(trackItemsList: Element): void {
    const refs = childElements(trackItemsList, "TrackItem");
    const decorated = refs.map((refEl, origOrder) => {
      const refId = refEl.getAttribute("ObjectRef") || "";
      const itemEl = this.oid.get(refId);
      let start = 0n;
      let end = 0n;
      if (itemEl) {
        const ti =
          findByPath(itemEl, "ClipTrackItem", "TrackItem") ||
          findByPath(itemEl, "TransitionTrackItem", "TrackItem") ||
          findFirstDescendant(itemEl, "TrackItem");
        if (ti) {
          start = BigInt(getText(ti, "Start") || "0");
          end = BigInt(getText(ti, "End") || "0");
        }
      }
      return { refEl, start, end, origOrder };
    });

    decorated.sort((a, b) => {
      if (a.start < b.start) return -1;
      if (a.start > b.start) return 1;
      if (a.end < b.end) return -1;
      if (a.end > b.end) return 1;
      return a.origOrder - b.origOrder;
    });

    for (let i = 0; i < decorated.length; i++) {
      const refEl = decorated[i].refEl;
      refEl.setAttribute("Index", String(i));
      trackItemsList.appendChild(refEl);
    }
    this.modifiedTrackItemsContainers.add(trackItemsList);
  }

  getTrackItemIntervals(trackEl: Element): Array<{ start: bigint; end: bigint; itemEl: Element }> {
    const tis = this.getClipTrackItemsContainer(trackEl);
    if (!tis) return [];
    const refs = childElements(tis, "TrackItem");
    const out: Array<{ start: bigint; end: bigint; itemEl: Element }> = [];
    for (const r of refs) {
      const refId = r.getAttribute("ObjectRef") || "";
      const itemEl = this.oid.get(refId);
      if (!itemEl) continue;
      const ti =
        findByPath(itemEl, "ClipTrackItem", "TrackItem") ||
        findByPath(itemEl, "TransitionTrackItem", "TrackItem") ||
        findFirstDescendant(itemEl, "TrackItem");
      if (!ti) continue;
      const start = BigInt(getText(ti, "Start") || "0");
      const end = BigInt(getText(ti, "End") || "0");
      out.push({ start, end, itemEl });
    }
    return out;
  }

  setParamStatic(paramEl: Element, startKfText: string): void {
    const tv = findFirstDescendant(paramEl, "IsTimeVarying");
    if (tv) setText(tv, "false");
    const kf = findFirstDescendant(paramEl, "Keyframes");
    if (kf && kf.parentNode) {
      kf.parentNode.removeChild(kf);
    }
    let sk = findFirstDescendant(paramEl, "StartKeyframe");
    if (!sk) {
      sk = this.createEl("StartKeyframe");
      paramEl.appendChild(sk);
    }
    setText(sk, startKfText);
  }

  setParamTimeVarying(paramEl: Element, keyframesText: string): void {
    let tv = findFirstDescendant(paramEl, "IsTimeVarying");
    if (!tv) {
      tv = this.createEl("IsTimeVarying");
      const nameEl = findFirstDescendant(paramEl, "Name");
      if (nameEl && nameEl.nextSibling) {
        paramEl.insertBefore(tv, nameEl.nextSibling);
      } else {
        paramEl.appendChild(tv);
      }
    }
    setText(tv, "true");

    let kf = findFirstDescendant(paramEl, "Keyframes");
    if (!kf) {
      kf = this.createEl("Keyframes");
      const sk = findFirstDescendant(paramEl, "StartKeyframe");
      if (sk && sk.nextSibling) {
        paramEl.insertBefore(kf, sk.nextSibling);
      } else {
        paramEl.appendChild(kf);
      }
    }
    setText(kf, keyframesText);
  }

  validateIntegrity(): { topOidCount: number; topUidCount: number } {
    this.flushNewElements();
    const seenOids = new Set<string>();
    const seenUids = new Set<string>();

    for (let i = 0; i < this.root.childNodes.length; i++) {
      const node = this.root.childNodes[i];
      if (!isElement(node)) continue;
      const o = node.getAttribute("ObjectID");
      if (o) {
        if (seenOids.has(o)) throw new Error(`Duplicate top-level ObjectID='${o}'`);
        seenOids.add(o);
      }
      const u = node.getAttribute("ObjectUID");
      if (u) {
        if (seenUids.has(u)) throw new Error(`Duplicate top-level ObjectUID='${u}'`);
        seenUids.add(u);
      }
    }

    const verifyRefs = (el: Element, insideAddedTop: boolean): void => {
      const refId = el.getAttribute("ObjectRef");
      if (refId && !seenOids.has(refId)) {
        if (insideAddedTop || !this.baselineDangling.has(`ref:${el.tagName}:${refId}`)) {
          throw new Error(`Dangling ObjectRef='${refId}' in <${el.tagName}>`);
        }
      }
      const urefId = el.getAttribute("ObjectURef");
      if (urefId && !seenUids.has(urefId)) {
        if (insideAddedTop || !this.baselineDangling.has(`uref:${el.tagName}:${urefId}`)) {
          throw new Error(`Dangling ObjectURef='${urefId}' in <${el.tagName}>`);
        }
      }
      for (let i = 0; i < el.childNodes.length; i++) {
        const c = el.childNodes[i];
        if (isElement(c)) {
          const childInsideAdded = insideAddedTop || (el === this.root && this.addedTopSet.has(c));
          verifyRefs(c, childInsideAdded);
        }
      }
    };
    verifyRefs(this.root, false);

    // Enforce chronological <Start> order, sequential Index="0..N-1", and zero overlaps on all modified tracks
    for (const tis of this.modifiedTrackItemsContainers) {
      const refs = childElements(tis, "TrackItem");
      let prevStart: bigint | null = null;
      let prevEnd: bigint | null = null;
      for (let i = 0; i < refs.length; i++) {
        const idxAttr = refs[i].getAttribute("Index");
        if (idxAttr !== String(i)) {
          throw new Error(`Non-sequential TrackItem Index='${idxAttr}' (expected '${i}')`);
        }
        const itemEl = this.oid.get(refs[i].getAttribute("ObjectRef") || "");
        if (!itemEl) continue;
        const ti = findByPath(itemEl, "ClipTrackItem", "TrackItem");
        if (!ti) continue;
        const st = BigInt(getText(ti, "Start") || "0");
        const en = BigInt(getText(ti, "End") || "0");
        if (en <= st) {
          throw new Error(`TrackItem OID='${itemEl.getAttribute("ObjectID")}' has non-positive duration (${st}..${en})`);
        }
        if (prevStart !== null && st < prevStart) {
          throw new Error(`Out-of-order TrackItem at Index=${i}: start ${st} < prevStart ${prevStart}`);
        }
        if (prevEnd !== null && st < prevEnd) {
          throw new Error(`Overlapping TrackItem at Index=${i}: start ${st} < prevEnd ${prevEnd}`);
        }
        prevStart = st;
        prevEnd = en;
      }
    }

    return { topOidCount: seenOids.size, topUidCount: seenUids.size };
  }

  serialize(): string {
    this.flushNewElements();
    return serializeXmlDocument(this.doc, this.nativeDom);
  }
}

// =========================================================================
// 1. Universal Multi-Style Kinetic Text Injector
// =========================================================================

export interface InjectKineticTextOptions {
  sequenceId: string;
  frameWidth: number;
  frameHeight: number;
  frameTicks: bigint;
  style: KineticStyle;
  fontPostScript: string;
  defaultFontSize: number;
  defaultColorHex: string;
  words: AlignedWordBox[];
  minTrackNum?: number;
}

export function allocateFreeTracksForPhrase(
  doc: PrprojDocument,
  videoTrackGroup: Element,
  wordIntervals: Array<{ start: bigint; end: bigint }>,
  minTrackNum = 2
): number[] {
  const existingTracks = doc.getVideoTracks(videoTrackGroup);
  const trackOccupancy = new Map<number, Array<{ start: bigint; end: bigint }>>();
  for (const t of existingTracks) {
    trackOccupancy.set(
      t.trackNum,
      doc.getTrackItemIntervals(t.trackEl).map((iv) => ({ start: iv.start, end: iv.end }))
    );
  }

  const assigned: number[] = [];
  for (const w of wordIntervals) {
    let candidate = Math.max(2, minTrackNum);
    while (true) {
      const occ = trackOccupancy.get(candidate) || [];
      const overlaps = occ.some((iv) => w.start < iv.end && w.end > iv.start);
      if (!overlaps) {
        occ.push({ start: w.start, end: w.end });
        trackOccupancy.set(candidate, occ);
        assigned.push(candidate);
        break;
      }
      candidate += 1;
    }
  }
  const maxNeeded = Math.max(...assigned, existingTracks.length);
  doc.ensureVideoTrackCount(videoTrackGroup, maxNeeded);
  return assigned;
}

function build8StepScalarKf(
  timesTicks: bigint[],
  values: number[],
  ticksPerSecNum = Number(TICKS_PER_SEC)
): string {
  const dedupT: bigint[] = [];
  const dedupV: number[] = [];
  for (let i = 0; i < timesTicks.length; i++) {
    if (dedupT.length > 0 && timesTicks[i] <= dedupT[dedupT.length - 1]) {
      dedupV[dedupV.length - 1] = values[i];
    } else {
      dedupT.push(timesTicks[i]);
      dedupV.push(values[i]);
    }
  }
  const parts: string[] = [];
  const n = dedupT.length;
  for (let i = 0; i < n; i++) {
    const ti = dedupT[i];
    const si = dedupV[i];
    const dtPrev = i > 0 ? Number(ti - dedupT[i - 1]) / ticksPerSecNum : 0;
    const dtNext = i + 1 < n ? Number(dedupT[i + 1] - ti) / ticksPerSecNum : 0;
    const inS = dtPrev > 1e-9 ? (si - dedupV[i - 1]) / dtPrev : 0;
    const outS = dtNext > 1e-9 ? (dedupV[i + 1] - si) / dtNext : 0;
    parts.push(`${ti},${fmtKfNum(si)},0,0,${fmtKfNum(inS)},0.16666666666666666,${fmtKfNum(outS)},0.16666666666666666`);
  }
  return parts.join(";") + ";";
}

function buildLinearSlidePosKf(
  tStart: bigint,
  tEnd: bigint,
  p0: [number, number],
  p1: [number, number],
  steps = 8
): string {
  const ptsT: bigint[] = [];
  const ptsP: Array<[number, number]> = [];
  const safeEnd = tEnd > tStart ? tEnd : tStart + 1n;
  const dt = Number(safeEnd - tStart);
  for (let k = 0; k <= steps; k++) {
    const u = k / steps;
    const e = 1 - Math.pow(1 - u, 3);
    const tk = tStart + BigInt(Math.round(dt * u));
    const pk: [number, number] = [p0[0] + (p1[0] - p0[0]) * e, p0[1] + (p1[1] - p0[1]) * e];
    if (ptsT.length > 0 && tk <= ptsT[ptsT.length - 1]) {
      ptsP[ptsP.length - 1] = pk;
    } else {
      ptsT.push(tk);
      ptsP.push(pk);
    }
  }
  const ticksPerSecNum = Number(TICKS_PER_SEC);
  const parts: string[] = [];
  for (let i = 0; i < ptsT.length; i++) {
    const [xi, yi] = ptsP[i];
    const dtPrev = i > 0 ? Number(ptsT[i] - ptsT[i - 1]) / ticksPerSecNum : 0;
    const dtNext = i + 1 < ptsT.length ? Number(ptsT[i + 1] - ptsT[i]) / ticksPerSecNum : 0;
    const inSpd =
      dtPrev > 1e-9 ? Math.hypot(xi - ptsP[i - 1][0], yi - ptsP[i - 1][1]) / dtPrev : 0;
    const outSpd =
      dtNext > 1e-9 ? Math.hypot(ptsP[i + 1][0] - xi, ptsP[i + 1][1] - yi) / dtNext : 0;
    parts.push(
      `${ptsT[i]},${fmtKfNum(xi)}:${fmtKfNum(yi)},0,0,${fmtKfNum(inSpd)},0.16666666666666666,${fmtKfNum(outSpd)},0.16666666666666666,5,4,0,0,0,0`
    );
  }
  return parts.join(";") + ";";
}

export function injectKineticTextPhrase(
  doc: PrprojDocument,
  opts: InjectKineticTextOptions
): { insertedCount: number; tracksUsed: number[] } {
  if (opts.words.length === 0) {
    return { insertedCount: 0, tracksUsed: [] };
  }
  const { videoTrackGroup } = doc.findSequenceGroups(opts.sequenceId);

  const intervals = opts.words.map((w) => {
    const st = secToFrameTicks(w.startSec, opts.frameTicks);
    const en = secToFrameTicks(w.endSec, opts.frameTicks);
    if (en <= st) throw new Error(`Word '${w.word}' has non-positive frame duration`);
    return { start: st, end: en };
  });

  const assignedTracks = allocateFreeTracksForPhrase(
    doc,
    videoTrackGroup,
    intervals,
    opts.minTrackNum ?? 2
  );
  const allTracks = doc.getVideoTracks(videoTrackGroup);
  const frameRectStr = `0,0,${opts.frameWidth},${opts.frameHeight}`;

  const txtT = TEMPLATES.text;
  const crypto = nodeRequire<typeof import("node:crypto")>("crypto");
  const touchedTrackContainers = new Set<Element>();

  for (let idx = 0; idx < opts.words.length; idx++) {
    const w = opts.words[idx];
    const stTicks = intervals[idx].start;
    const enTicks = intervals[idx].end;
    const durTicks = enTicks - stTicks;
    const trkNum = assignedTracks[idx];
    const trackEl = allTracks[trkNum - 1].trackEl;
    const trackItemsList = doc.ensureTrackItemsContainer(trackEl);
    touchedTrackContainers.add(trackItemsList);

    const fontSize = w.fontSize ?? opts.defaultFontSize;
    const colorHex = w.colorHex ?? opts.defaultColorHex;
    const rawH352 = buildTextFlatBuffer(
      w.word,
      opts.fontPostScript,
      fontSize,
      colorHex,
      BASE_H352_BYTES
    );
    const b64H352 = bytesToBase64(rawH352);
    const bhRand = crypto.randomBytes(10).toString("hex");
    const lenHex = (rawH352.length + 12).toString(16).padStart(8, "0");
    const bhStr = `${bhRand.slice(0, 8)}-${bhRand.slice(8, 12)}-${bhRand.slice(12, 16)}-${bhRand.slice(16, 20)}-${crypto.randomBytes(2).toString("hex")}${lenHex}`;

    // Visual center (cx, cy) used as Transform Anchor/Position so scale/skew pivot symmetrically
    const cx = w.centerX ?? w.posX;
    const cy = w.centerY ?? w.posY;

    // 1. AE.ADBE Geometry2 keyframes based on chosen kinetic style
    const g2El = doc.importXml(txtT.geom2);
    const g2Oid = doc.allocOid();
    g2El.setAttribute("ObjectID", g2Oid);
    const g2RefNodes = g2El.getElementsByTagName("Param");
    const g2ParamEls: Element[] = [];

    const maxAnimTicks = durTicks - 2n * opts.frameTicks;
    const clampAnimTicks = (frames: number): bigint => {
      const target = BigInt(frames) * opts.frameTicks;
      const minT = 4n * opts.frameTicks;
      let res: bigint;
      if (maxAnimTicks < minT) {
        res = durTicks > 2n * opts.frameTicks ? durTicks - opts.frameTicks : durTicks;
      } else {
        res = target <= maxAnimTicks ? target : maxAnimTicks;
      }
      return res >= 1n ? res : 1n;
    };

    const riseStartY =
      opts.frameHeight === 1080
        ? "0.64814811944961548"
        : String(0.5 + Math.min(0.14814811944961548, 160 / Math.max(320, opts.frameHeight)));
    const riseTangentY =
      opts.frameHeight === 1080
        ? "-0.024691353241602581"
        : String(-(Number(riseStartY) - 0.5) / 6);

    for (let pidx = 0; pidx < txtT.geom2Params.length; pidx++) {
      const pe = doc.importXml(txtT.geom2Params[pidx]);
      const pOid = doc.allocOid();
      pe.setAttribute("ObjectID", pOid);
      g2RefNodes[pidx].setAttribute("ObjectRef", pOid);

      if (opts.style === "clean-rise") {
        const riseTicks = clampAnimTicks(14);
        const riseEnd = SYNTHETIC_ORIGIN + riseTicks;
        if (pidx === 1) {
          doc.setParamTimeVarying(
            pe,
            `${SYNTHETIC_ORIGIN},0.5:${riseStartY},5,0,0,0.16666666666666666,0,0.79127725845582986,5,4,0,0,0,${riseTangentY};` +
              `${riseEnd},0.5:0.5,5,0,0,0.92211837991940038,0,0.16666666666666666,5,4,0,0,0,0;`
          );
        } else if (pidx === 8) {
          doc.setParamTimeVarying(
            pe,
            `${SYNTHETIC_ORIGIN},0.,5,0,0,0.16666666666666666,0,0.75856697808993723;` +
              `${riseEnd},100.,5,0,0,0.85669781918761512,0,0.16666666666666666;`
          );
        }
      } else if (opts.style === "pop-bounce" || opts.style === "kinetic-stack") {
        const centerStr = `-91445760000000000,${cx}:${cy},0,0,0,0,0,0,5,4,0,0,0,0`;
        const popTicks = clampAnimTicks(opts.style === "pop-bounce" ? 10 : 8);
        const fadeTicks = clampAnimTicks(5);
        if (pidx === 0 || pidx === 1) {
          doc.setParamStatic(pe, centerStr);
        } else if (pidx === 3) {
          const pts: Array<[bigint, number]> = [
            [SYNTHETIC_ORIGIN, opts.style === "pop-bounce" ? 58 : 65],
            [SYNTHETIC_ORIGIN + (popTicks * 45n) / 100n, 108],
            [SYNTHETIC_ORIGIN + (popTicks * 70n) / 100n, 112],
            [SYNTHETIC_ORIGIN + (popTicks * 88n) / 100n, 98],
            [SYNTHETIC_ORIGIN + popTicks, 100],
          ];
          doc.setParamTimeVarying(
            pe,
            build8StepScalarKf(
              pts.map((p) => p[0]),
              pts.map((p) => p[1])
            )
          );
        } else if (pidx === 8) {
          const fadeEnd = SYNTHETIC_ORIGIN + fadeTicks;
          doc.setParamTimeVarying(
            pe,
            `${SYNTHETIC_ORIGIN},0.,0,0,0,0.16666666666666666,300,0.16666666666666666;` +
              `${fadeEnd},100.,0,0,300,0.16666666666666666,0,0.16666666666666666;`
          );
        }
      } else if (opts.style === "slide-whip") {
        const slideTicks = clampAnimTicks(10);
        const slideEnd = SYNTHETIC_ORIGIN + slideTicks;
        const fadeEnd = SYNTHETIC_ORIGIN + clampAnimTicks(5);
        if (pidx === 0) {
          doc.setParamStatic(pe, `-91445760000000000,${cx}:${cy},0,0,0,0,0,0,5,4,0,0,0,0`);
        } else if (pidx === 1) {
          doc.setParamTimeVarying(
            pe,
            buildLinearSlidePosKf(SYNTHETIC_ORIGIN, slideEnd, [cx - 0.09, cy], [cx, cy], 8)
          );
        } else if (pidx === 5) {
          doc.setParamTimeVarying(
            pe,
            build8StepScalarKf(
              [SYNTHETIC_ORIGIN, SYNTHETIC_ORIGIN + (slideTicks * 60n) / 100n, slideEnd],
              [-11, -3, 0]
            )
          );
        } else if (pidx === 8) {
          doc.setParamTimeVarying(
            pe,
            `${SYNTHETIC_ORIGIN},0.,0,0,0,0.16666666666666666,300,0.16666666666666666;` +
              `${fadeEnd},100.,0,0,300,0.16666666666666666,0,0.16666666666666666;`
          );
        } else if (pidx === 10) {
          doc.setParamStatic(pe, "-91445760000000000,180.,0,0,0,0,0,0");
        }
      }
      g2ParamEls.push(pe);
    }

    // 2. AE.ADBE Drop Shadow
    const dsEl = doc.importXml(txtT.dropShadow);
    const dsOid = doc.allocOid();
    dsEl.setAttribute("ObjectID", dsOid);
    const dsRefs = dsEl.getElementsByTagName("Param");
    const dsParamEls: Element[] = [];
    for (let pidx = 0; pidx < txtT.dropShadowParams.length; pidx++) {
      const pe = doc.importXml(txtT.dropShadowParams[pidx]);
      const pOid = doc.allocOid();
      pe.setAttribute("ObjectID", pOid);
      dsRefs[pidx].setAttribute("ObjectRef", pOid);
      dsParamEls.push(pe);
    }

    // 3. AE.ADBE Text (left-aligned baseline posX:posY)
    const tcEl = doc.importXml(txtT.textComp);
    const tcOid = doc.allocOid();
    tcEl.setAttribute("ObjectID", tcOid);
    const instEl = findFirstDescendant(tcEl, "InstanceName");
    if (instEl) setText(instEl, w.word);
    const tcRefs = tcEl.getElementsByTagName("Param");
    const tcParamEls: Element[] = [];
    for (let pidx = 0; pidx < txtT.textParams.length; pidx++) {
      const pe = doc.importXml(txtT.textParams[pidx]);
      const pOid = doc.allocOid();
      pe.setAttribute("ObjectID", pOid);
      tcRefs[pidx].setAttribute("ObjectRef", pOid);
      if (pidx === 0) {
        const skv = findFirstDescendant(pe, "StartKeyframeValue");
        if (skv) {
          skv.setAttribute("BinaryHash", bhStr);
          setText(skv, b64H352);
        }
      } else if (pidx === 2) {
        const sk = findFirstDescendant(pe, "StartKeyframe");
        if (sk) {
          setText(sk, `-91445760000000000,${w.posX}:${w.posY},0,0,0,0,0,0,5,4,0,0,0,0`);
        }
      }
      tcParamEls.push(pe);
    }

    // 4. ComponentChain + Synthetic Media + SubClip + TrackItem
    const chEl = doc.importXml(txtT.componentChain);
    const chOid = doc.allocOid();
    chEl.setAttribute("ObjectID", chOid);
    const chComps = chEl.getElementsByTagName("Component");
    chComps[0].setAttribute("ObjectRef", g2Oid);
    chComps[1].setAttribute("ObjectRef", dsOid);
    chComps[2].setAttribute("ObjectRef", tcOid);

    const vsEl = doc.importXml(txtT.videoStream);
    const vsOid = doc.allocOid();
    vsEl.setAttribute("ObjectID", vsOid);
    const frVs = findFirstDescendant(vsEl, "FrameRect");
    if (frVs) setText(frVs, frameRectStr);
    const fpsVs = findFirstDescendant(vsEl, "FrameRate");
    if (fpsVs) setText(fpsVs, opts.frameTicks.toString());

    const medEl = doc.importXml(txtT.media);
    stripBinaryHash(medEl);
    const medUid = doc.newUid();
    medEl.setAttribute("ObjectUID", medUid);
    const medVs = findFirstDescendant(medEl, "VideoStream");
    if (medVs) medVs.setAttribute("ObjectRef", vsOid);
    // Preserve Adobe's fixed Essential Graphics importer ImplementationID GUID (42008e7a-de6f-4270-96de-7e287abb9b4b)
    const modEl = findFirstDescendant(medEl, "ModificationState");
    if (modEl) setText(modEl, Buffer.from(doc.newUid(), "utf16le").toString("base64"));

    const msEl = doc.importXml(txtT.videoMediaSource);
    const msOid = doc.allocOid();
    msEl.setAttribute("ObjectID", msOid);
    const msMed = findFirstDescendant(msEl, "Media");
    if (msMed) msMed.setAttribute("ObjectURef", medUid);

    const mcLogEl = doc.importXml(txtT.loggingInfo);
    const mcLogOid = doc.allocOid();
    mcLogEl.setAttribute("ObjectID", mcLogOid);
    const mcLogFps = findFirstDescendant(mcLogEl, "MediaFrameRate");
    if (mcLogFps) setText(mcLogFps, opts.frameTicks.toString());

    const mcAccgEl = doc.importXml(txtT.audioClipChannelGroups);
    const mcAccgOid = doc.allocOid();
    mcAccgEl.setAttribute("ObjectID", mcAccgOid);

    const mcClipEl = doc.importXml(txtT.masterClipItem);
    const mcClipOid = doc.allocOid();
    mcClipEl.setAttribute("ObjectID", mcClipOid);
    findFirstDescendant(mcClipEl, "Source")?.setAttribute("ObjectRef", msOid);
    const mcClipId = findFirstDescendant(mcClipEl, "ClipID");
    if (mcClipId) setText(mcClipId, doc.newUid());
    const mcIn = findFirstDescendant(mcClipEl, "InPoint");
    if (mcIn) setText(mcIn, "0");
    const mcOut = findFirstDescendant(mcClipEl, "OutPoint");
    if (mcOut) setText(mcOut, durTicks.toString());

    const mcEl = doc.importXml(txtT.masterClip);
    const mcUid = doc.newUid();
    mcEl.setAttribute("ObjectUID", mcUid);
    findFirstDescendant(mcEl, "LoggingInfo")?.setAttribute("ObjectRef", mcLogOid);
    findByPath(mcEl, "Clips", "Clip")?.setAttribute("ObjectRef", mcClipOid);
    findFirstDescendant(mcEl, "AudioClipChannelGroups")?.setAttribute("ObjectRef", mcAccgOid);

    const vcEl = doc.importXml(txtT.videoClip);
    const vcOid = doc.allocOid();
    vcEl.setAttribute("ObjectID", vcOid);
    findFirstDescendant(vcEl, "Source")?.setAttribute("ObjectRef", msOid);
    const vcCid = findFirstDescendant(vcEl, "ClipID");
    if (vcCid) setText(vcCid, doc.newUid());
    const vcIn = findFirstDescendant(vcEl, "InPoint");
    if (vcIn) setText(vcIn, SYNTHETIC_ORIGIN.toString());
    const vcOut = findFirstDescendant(vcEl, "OutPoint");
    if (vcOut) setText(vcOut, (SYNTHETIC_ORIGIN + durTicks).toString());

    const scEl = doc.importXml(txtT.subClip);
    const scOid = doc.allocOid();
    scEl.setAttribute("ObjectID", scOid);
    findFirstDescendant(scEl, "Clip")?.setAttribute("ObjectRef", vcOid);
    findFirstDescendant(scEl, "MasterClip")?.setAttribute("ObjectURef", mcUid);

    const itEl = doc.importXml(txtT.trackItem);
    const itOid = doc.allocOid();
    itEl.setAttribute("ObjectID", itOid);
    findByPath(itEl, "ComponentOwner", "Components")?.setAttribute("ObjectRef", chOid);
    const ti = findByPath(itEl, "ClipTrackItem", "TrackItem");
    if (ti) {
      let stEl = childElements(ti, "Start")[0] || null;
      if (!stEl) {
        stEl = doc.createEl("Start");
        ti.insertBefore(stEl, ti.firstChild);
      }
      setText(stEl, stTicks.toString());
      let enEl = childElements(ti, "End")[0] || null;
      if (!enEl) {
        enEl = doc.createEl("End");
        ti.appendChild(enEl);
      }
      setText(enEl, enTicks.toString());
    }
    const frIt = findFirstDescendant(itEl, "FrameRect");
    if (frIt) setText(frIt, frameRectStr);
    findFirstDescendant(itEl, "SubClip")?.setAttribute("ObjectRef", scOid);

    const refNode = doc.createEl("TrackItem");
    refNode.setAttribute("Index", "0");
    refNode.setAttribute("ObjectRef", itOid);
    trackItemsList.appendChild(refNode);

    const added: Element[] = [
      itEl,
      chEl,
      g2El,
      ...g2ParamEls,
      dsEl,
      ...dsParamEls,
      tcEl,
      ...tcParamEls,
      scEl,
      vcEl,
      msEl,
      mcEl,
      mcLogEl,
      mcAccgEl,
      mcClipEl,
      medEl,
      vsEl,
    ];
    for (const a of added) doc.registerTopElement(a);
  }

  for (const tis of touchedTrackContainers) {
    doc.sortAndReindexTrackItems(tis);
  }

  return { insertedCount: opts.words.length, tracksUsed: Array.from(new Set(assignedTracks)).sort((a, b) => a - b) };
}

export interface RestyleClipTarget {
  trackNum: number;
  startTicks: string;
  endTicks: string;
}

export interface RestyleExistingTextOptions {
  sequenceId: string;
  targetClips?: RestyleClipTarget[];
  fontPostScript?: string;
  fontSize?: number;
  colorHex?: string;
}

/**
 * Restyles existing AE.ADBE Text graphics in-place across all V2+ tracks or only
 * specific selected clips, preserving animations, timings, positions, and Drop Shadows.
 */
export function restyleExistingTextClips(
  doc: PrprojDocument,
  opts: RestyleExistingTextOptions
): { updatedCount: number; skippedCount: number } {
  doc.hydrateBinaryHashes();
  const { videoTrackGroup } = doc.findSequenceGroups(opts.sequenceId);
  const tracks = doc.getVideoTracks(videoTrackGroup);
  const crypto = nodeRequire<typeof import("node:crypto")>("crypto");

  const targets = opts.targetClips && opts.targetClips.length > 0 ? opts.targetClips : null;
  const matchesTarget = (trackNum: number, start: bigint, end: bigint): boolean => {
    if (!targets) return true;
    return targets.some((t) => {
      if (t.trackNum !== trackNum) return false;
      const ts = BigInt(t.startTicks);
      const te = BigInt(t.endTicks);
      const diffS = start >= ts ? start - ts : ts - start;
      const diffE = end >= te ? end - te : te - end;
      return diffS <= 1000000n && diffE <= 1000000n;
    });
  };

  let updatedCount = 0;
  let skippedCount = 0;

  for (const tr of tracks) {
    if (tr.trackNum < 2) continue;
    const intervals = doc.getTrackItemIntervals(tr.trackEl);
    for (const iv of intervals) {
      if (!matchesTarget(tr.trackNum, iv.start, iv.end)) continue;

      const chRef = findByPath(iv.itemEl, "ComponentOwner", "Components")?.getAttribute("ObjectRef") || "";
      const ch = doc.oid.get(chRef);
      if (!ch) continue;

      const compRefs = childElements(findFirstDescendant(ch, "Components") || ch, "Component");
      for (const cr of compRefs) {
        const comp = doc.oid.get(cr.getAttribute("ObjectRef") || "");
        if (!comp || getText(comp, "MatchName") !== "AE.ADBE Text") continue;

        const paramRefs = childElements(findFirstDescendant(comp, "Params") || comp, "Param");
        const p0 = paramRefs[0] ? doc.oid.get(paramRefs[0].getAttribute("ObjectRef") || "") : undefined;
        const skv = p0 ? findFirstDescendant(p0, "StartKeyframeValue") : null;
        if (!skv) {
          skippedCount += 1;
          continue;
        }

        const existingB64 = (skv.textContent ?? "").trim();
        let decoded = null;
        if (existingB64) {
          try {
            decoded = decodeTextFlatBuffer(base64ToBytes(existingB64));
          } catch {
            decoded = null;
          }
        }

        const fallbackWord = getText(comp, "InstanceName");
        const word = decoded ? decoded.word : fallbackWord;
        if (!word) {
          skippedCount += 1;
          continue;
        }

        const nextFont = opts.fontPostScript?.trim() || decoded?.fontPostScript || "BanglaMN-Bold";
        const nextSize = opts.fontSize ?? decoded?.fontSize ?? 80;
        const nextColor = opts.colorHex?.trim() || decoded?.colorHex || "#F4AD00";

        const rawH352 = buildTextFlatBuffer(word, nextFont, nextSize, nextColor, BASE_H352_BYTES);
        const b64H352 = bytesToBase64(rawH352);
        const bhRand = crypto.randomBytes(10).toString("hex");
        const lenHex = (rawH352.length + 12).toString(16).padStart(8, "0");
        const bhStr = `${bhRand.slice(0, 8)}-${bhRand.slice(8, 12)}-${bhRand.slice(12, 16)}-${bhRand.slice(16, 20)}-${crypto.randomBytes(2).toString("hex")}${lenHex}`;

        skv.setAttribute("BinaryHash", bhStr);
        setText(skv, b64H352);
        updatedCount += 1;
      }
    }
  }

  return { updatedCount, skippedCount };
}

export interface RemoveExistingTextOptions {
  sequenceId: string;
  targetClips?: RestyleClipTarget[];
}

/**
 * Removes existing AE.ADBE Text graphic clips from V2+ tracks (all or selected),
 * preserving V1 footage, A1 audio, and non-text overlays (such as PNG badges),
 * while garbage-collecting unreferenced clip-private XML nodes cleanly.
 */
export function removeExistingTextClips(
  doc: PrprojDocument,
  opts: RemoveExistingTextOptions
): { removedCount: number; tracksTouched: number[] } {
  doc.hydrateBinaryHashes();
  const { videoTrackGroup } = doc.findSequenceGroups(opts.sequenceId);
  const tracks = doc.getVideoTracks(videoTrackGroup);

  const targets = opts.targetClips && opts.targetClips.length > 0 ? opts.targetClips : null;
  const matchesTarget = (trackNum: number, start: bigint, end: bigint): boolean => {
    if (!targets) return true;
    return targets.some((t) => {
      if (t.trackNum !== trackNum) return false;
      const ts = BigInt(t.startTicks);
      const te = BigInt(t.endTicks);
      const diffS = start >= ts ? start - ts : ts - start;
      const diffE = end >= te ? end - te : te - end;
      return diffS <= 1000000n && diffE <= 1000000n;
    });
  };

  let removedCount = 0;
  const tracksTouched: number[] = [];

  for (const tr of tracks) {
    if (tr.trackNum < 2) continue;
    const tis = doc.getClipTrackItemsContainer(tr.trackEl);
    if (!tis) continue;
    const refs = childElements(tis, "TrackItem");
    const toRemove: Element[] = [];

    for (const r of refs) {
      const itemEl = doc.oid.get(r.getAttribute("ObjectRef") || "");
      if (!itemEl) continue;
      const ti = findByPath(itemEl, "ClipTrackItem", "TrackItem");
      if (!ti) continue;
      const start = BigInt(getText(ti, "Start") || "0");
      const end = BigInt(getText(ti, "End") || "0");
      if (!matchesTarget(tr.trackNum, start, end)) continue;

      const chRef = findByPath(itemEl, "ComponentOwner", "Components")?.getAttribute("ObjectRef") || "";
      const ch = doc.oid.get(chRef);
      if (!ch) continue;

      const compRefs = childElements(findFirstDescendant(ch, "Components") || ch, "Component");
      const hasTextComp = compRefs.some((cr) => {
        const comp = doc.oid.get(cr.getAttribute("ObjectRef") || "");
        return Boolean(comp && getText(comp, "MatchName") === "AE.ADBE Text");
      });
      if (hasTextComp) {
        toRemove.push(r);
      }
    }

    if (toRemove.length > 0) {
      doc.removeTrackItemRefsWithGc(tis, toRemove);
      doc.sortAndReindexTrackItems(tis);
      removedCount += toRemove.length;
      tracksTouched.push(tr.trackNum);
    }
  }

  return { removedCount, tracksTouched };
}

// =========================================================================
// 2. Universal Crop-Safe Camera Zoom/Pan Keyframer
// =========================================================================

export function clampCameraPos(
  posX: number,
  posY: number,
  scalePct: number,
  anchorX = 0.5,
  anchorY = 0.5,
  cropPct = { left: 0, top: 0, right: 0, bottom: 0 }
): [number, number] {
  const s = scalePct / 100.0;
  const cl = cropPct.left / 100.0;
  const cr = cropPct.right / 100.0;
  const ct = cropPct.top / 100.0;
  const cb = cropPct.bottom / 100.0;

  const minPx = 1.0 - s * (1.0 - cr - anchorX);
  const maxPx = s * (anchorX - cl);
  const minPy = 1.0 - s * (1.0 - cb - anchorY);
  const maxPy = s * (anchorY - ct);

  const clampedX = minPx <= maxPx ? Math.max(minPx, Math.min(maxPx, posX)) : (minPx + maxPx) / 2;
  const clampedY = minPy <= maxPy ? Math.max(minPy, Math.min(maxPy, posY)) : (minPy + maxPy) / 2;
  return [clampedX, clampedY];
}

function parseScalarStartKf(paramEl: Element | null, fallback: number): number {
  if (!paramEl) return fallback;
  const sk = getText(paramEl, "StartKeyframe");
  const parts = sk.split(",");
  if (parts.length >= 2) {
    const v = parseFloat(parts[1]);
    if (Number.isFinite(v)) return v;
  }
  return fallback;
}

function parsePointStartKf(paramEl: Element | null, fallback: [number, number]): [number, number] {
  if (!paramEl) return fallback;
  const sk = getText(paramEl, "StartKeyframe");
  const parts = sk.split(",");
  if (parts.length >= 2 && parts[1].includes(":")) {
    const [xs, ys] = parts[1].split(":");
    const x = parseFloat(xs);
    const y = parseFloat(ys);
    if (Number.isFinite(x) && Number.isFinite(y)) return [x, y];
  }
  return fallback;
}

function parseExistingScalarKeyframes(paramEl: Element | null): Array<[bigint, number]> {
  if (!paramEl || getText(paramEl, "IsTimeVarying") !== "true") return [];
  const raw = getText(paramEl, "Keyframes");
  if (!raw) return [];
  const out: Array<[bigint, number]> = [];
  for (const token of raw.split(";")) {
    const t = token.trim();
    if (!t) continue;
    const parts = t.split(",");
    if (parts.length < 2 || !/^-?\d+$/.test(parts[0].trim())) continue;
    const val = parseFloat(parts[1]);
    if (Number.isFinite(val)) {
      out.push([BigInt(parts[0].trim()), val]);
    }
  }
  out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return out;
}

function parseExistingPointKeyframes(paramEl: Element | null): Array<[bigint, [number, number]]> {
  if (!paramEl || getText(paramEl, "IsTimeVarying") !== "true") return [];
  const raw = getText(paramEl, "Keyframes");
  if (!raw) return [];
  const out: Array<[bigint, [number, number]]> = [];
  for (const token of raw.split(";")) {
    const t = token.trim();
    if (!t) continue;
    const parts = t.split(",");
    if (parts.length < 2 || !/^-?\d+$/.test(parts[0].trim()) || !parts[1].includes(":")) continue;
    const [xs, ys] = parts[1].split(":");
    const x = parseFloat(xs);
    const y = parseFloat(ys);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      out.push([BigInt(parts[0].trim()), [x, y]]);
    }
  }
  out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return out;
}

function formatCameraKeyframes(
  ptsS: Array<[bigint, number]>,
  ptsP: Array<[bigint, [number, number]]>
): { scaleKf: string; posKf: string } {
  const ticksPerSecNum = Number(TICKS_PER_SEC);
  const scaleParts: string[] = [];
  const posParts: string[] = [];

  for (let i = 0; i < ptsS.length; i++) {
    const [ti, si] = ptsS[i];
    const dtPrev = i > 0 ? Number(ti - ptsS[i - 1][0]) / ticksPerSecNum : 0;
    const dtNext = i + 1 < ptsS.length ? Number(ptsS[i + 1][0] - ti) / ticksPerSecNum : 0;
    const inS = dtPrev > 1e-9 ? (si - ptsS[i - 1][1]) / dtPrev : 0;
    const outS = dtNext > 1e-9 ? (ptsS[i + 1][1] - si) / dtNext : 0;
    scaleParts.push(
      `${ti},${fmtKfNum(si)},0,0,${fmtKfNum(inS)},0.16666666666666666,${fmtKfNum(outS)},0.16666666666666666`
    );
  }

  for (let i = 0; i < ptsP.length; i++) {
    const [ti, [xi, yi]] = ptsP[i];
    const dtPrev = i > 0 ? Number(ti - ptsP[i - 1][0]) / ticksPerSecNum : 0;
    const dtNext = i + 1 < ptsP.length ? Number(ptsP[i + 1][0] - ti) / ticksPerSecNum : 0;
    const inSpd =
      dtPrev > 1e-9
        ? Math.hypot(xi - ptsP[i - 1][1][0], yi - ptsP[i - 1][1][1]) / dtPrev
        : 0;
    const outSpd =
      dtNext > 1e-9
        ? Math.hypot(ptsP[i + 1][1][0] - xi, ptsP[i + 1][1][1] - yi) / dtNext
        : 0;

    let txIn = 0;
    let tyIn = 0;
    let txOut = 0;
    let tyOut = 0;
    if (i > 0 && i < ptsP.length - 1) {
      const dxIn = xi - ptsP[i - 1][1][0];
      const dyIn = yi - ptsP[i - 1][1][1];
      const dxOut = ptsP[i + 1][1][0] - xi;
      const dyOut = ptsP[i + 1][1][1] - yi;
      if (dxIn === 0 && dyIn === 0 && (dxOut !== 0 || dyOut !== 0)) {
        txOut = dxOut / 6;
        tyOut = dyOut / 6;
      } else if (dxOut === 0 && dyOut === 0 && (dxIn !== 0 || dyIn !== 0)) {
        txIn = -dxIn / 6;
        tyIn = -dyIn / 6;
      } else {
        txOut = (ptsP[i + 1][1][0] - ptsP[i - 1][1][0]) / 6;
        tyOut = (ptsP[i + 1][1][1] - ptsP[i - 1][1][1]) / 6;
        txIn = -txOut;
        tyIn = -tyOut;
      }
    } else if (i === 0 && ptsP.length > 1) {
      txOut = (ptsP[1][1][0] - xi) / 6;
      tyOut = (ptsP[1][1][1] - yi) / 6;
    } else if (i > 0) {
      txIn = -(xi - ptsP[i - 1][1][0]) / 6;
      tyIn = -(yi - ptsP[i - 1][1][1]) / 6;
    }

    posParts.push(
      `${ti},${fmtKfNum(xi)}:${fmtKfNum(yi)},0,0,${fmtKfNum(inSpd)},0.16666666666666666,${fmtKfNum(outSpd)},0.16666666666666666,5,4,${fmtKfNum(txIn)},${fmtKfNum(tyIn)},${fmtKfNum(txOut)},${fmtKfNum(tyOut)}`
    );
  }

  return { scaleKf: scaleParts.join(";") + ";", posKf: posParts.join(";") + ";" };
}

function build8StepHermiteCameraPoints(params: {
  segments: CameraSegmentSpec[];
  tlStartTicks: bigint;
  vcInTicks: bigint;
  vcOutTicks: bigint;
  frameTicks: bigint;
  baseScale: number;
  basePos: [number, number];
  anchor?: [number, number];
  cropPct?: { left: number; top: number; right: number; bottom: number };
  easeStyle?: "smooth" | "snappy";
}): { ptsS: Array<[bigint, number]>; ptsP: Array<[bigint, [number, number]]> } {
  const { segments, tlStartTicks, vcInTicks, vcOutTicks, frameTicks, baseScale, basePos } = params;
  const anchor = params.anchor ?? [0.5, 0.5];
  const cropPct = params.cropPct ?? { left: 0, top: 0, right: 0, bottom: 0 };

  const segTick = (s: CameraSegmentSpec): bigint => {
    const tlT = frameToTicks(s.tlFrame, frameTicks);
    const src = vcInTicks + (tlT - tlStartTicks);
    if (src < vcInTicks) return vcInTicks;
    if (src > vcOutTicks) return vcOutTicks;
    return src;
  };

  const sBase = Math.max(1.0, baseScale / 100.0);
  const effectiveCropPct = {
    left: Math.max(cropPct.left, (anchor[0] - basePos[0] / sBase) * 100),
    top: Math.max(cropPct.top, (anchor[1] - basePos[1] / sBase) * 100),
    right: Math.max(cropPct.right, (1 - (anchor[0] + (1 - basePos[0]) / sBase)) * 100),
    bottom: Math.max(cropPct.bottom, (1 - (anchor[1] + (1 - basePos[1]) / sBase)) * 100),
  };

  const resolveScalePos = (s: CameraSegmentSpec): { scale: number; pos: [number, number] } => {
    if (s.useClipBase) {
      return { scale: baseScale, pos: basePos };
    }
    const sc = Math.max(baseScale, s.scale ?? baseScale);
    let rawX: number;
    let rawY: number;
    if (s.targetViewportX !== undefined && s.targetViewportY !== undefined) {
      // Project viewport target on already base-framed footage so zooming at (0.5, 0.5) has 0 jump
      rawX = 0.5 + (basePos[0] - s.targetViewportX) * (sc / Math.max(1, baseScale));
      rawY = 0.5 + (basePos[1] - s.targetViewportY) * (sc / Math.max(1, baseScale));
    } else if (s.targetSrcX !== undefined && s.targetSrcY !== undefined) {
      rawX = 0.5 - (s.targetSrcX - anchor[0]) * (sc / 100.0);
      rawY = 0.5 - (s.targetSrcY - anchor[1]) * (sc / 100.0);
    } else {
      rawX = s.posX ?? basePos[0];
      rawY = s.posY ?? basePos[1];
    }
    return { scale: sc, pos: clampCameraPos(rawX, rawY, sc, anchor[0], anchor[1], effectiveCropPct) };
  };

  const ptsS: Array<[bigint, number]> = [];
  const ptsP: Array<[bigint, [number, number]]> = [];

  for (let i = 0; i < segments.length - 1; i++) {
    const a = segments[i];
    const b = segments[i + 1];
    const ta = segTick(a);
    const tb = segTick(b);
    if (tb <= ta) continue;

    const va = resolveScalePos(a);
    const vb = resolveScalePos(b);
    const moving =
      Math.abs(vb.scale - va.scale) > 1e-7 ||
      Math.abs(vb.pos[0] - va.pos[0]) > 1e-7 ||
      Math.abs(vb.pos[1] - va.pos[1]) > 1e-7;

    if (!moving) {
      if (ptsS.length === 0 || ta > ptsS[ptsS.length - 1][0]) {
        ptsS.push([ta, va.scale]);
        ptsP.push([ta, va.pos]);
      }
      if (ptsS.length === 0 || tb > ptsS[ptsS.length - 1][0]) {
        ptsS.push([tb, vb.scale]);
        ptsP.push([tb, vb.pos]);
      }
    } else {
      const steps = 8;
      const dt = Number(tb - ta);
      for (let k = 0; k <= steps; k++) {
        const u = k / steps;
        const h =
          params.easeStyle === "snappy"
            ? 1 - Math.pow(1 - u, 3)
            : 3 * u * u - 2 * u * u * u;
        const tk = ta + BigInt(Math.round(dt * u));
        if (ptsS.length > 0 && tk <= ptsS[ptsS.length - 1][0]) continue;
        const sk = va.scale + (vb.scale - va.scale) * h;
        const xk = va.pos[0] + (vb.pos[0] - va.pos[0]) * h;
        const yk = va.pos[1] + (vb.pos[1] - va.pos[1]) * h;
        ptsS.push([tk, sk]);
        ptsP.push([tk, [xk, yk]]);
      }
    }
  }

  if (ptsS.length < 2) {
    throw new Error(`Expected >= 2 keyframes for camera curve, got ${ptsS.length}`);
  }

  return { ptsS, ptsP };
}

export function build8StepHermiteCameraKfs(params: {
  segments: CameraSegmentSpec[];
  tlStartTicks: bigint;
  vcInTicks: bigint;
  vcOutTicks: bigint;
  frameTicks: bigint;
  baseScale: number;
  basePos: [number, number];
  anchor?: [number, number];
  cropPct?: { left: number; top: number; right: number; bottom: number };
  easeStyle?: "smooth" | "snappy";
}): { scaleKf: string; posKf: string } {
  const { ptsS, ptsP } = build8StepHermiteCameraPoints(params);
  return formatCameraKeyframes(ptsS, ptsP);
}

export function injectCameraMoves(
  doc: PrprojDocument,
  opts: {
    sequenceId: string;
    frameTicks: bigint;
    moves: CameraClipMove[];
    easeStyle?: "smooth" | "snappy";
  }
): number {
  const { videoTrackGroup } = doc.findSequenceGroups(opts.sequenceId);
  const v1Track = doc.getVideoTracks(videoTrackGroup)[0]?.trackEl;
  if (!v1Track) throw new Error("V1 track not found");
  const tis = doc.getClipTrackItemsContainer(v1Track);
  if (!tis) return 0;

  const v1Clips: Element[] = [];
  for (const r of childElements(tis, "TrackItem")) {
    const it = doc.oid.get(r.getAttribute("ObjectRef") || "");
    if (it && it.tagName === "VideoClipTrackItem") v1Clips.push(it);
  }

  let applied = 0;
  for (const mv of opts.moves) {
    const it = v1Clips[mv.clipIdx];
    if (!it) continue;
    const ti = findByPath(it, "ClipTrackItem", "TrackItem");
    if (!ti) continue;
    const tlStartTicks = BigInt(getText(ti, "Start") || "0");
    const sc = doc.oid.get(findFirstDescendant(it, "SubClip")?.getAttribute("ObjectRef") || "");
    const vc = sc ? doc.oid.get(findFirstDescendant(sc, "Clip")?.getAttribute("ObjectRef") || "") : undefined;
    if (!vc) continue;
    const vcInTicks = BigInt(getText(vc, "InPoint") || "0");
    const vcOutTicks = BigInt(getText(vc, "OutPoint") || "0");

    const ch = doc.oid.get(findByPath(it, "ComponentOwner", "Components")?.getAttribute("ObjectRef") || "");
    if (!ch) continue;
    const compRefs = childElements(findFirstDescendant(ch, "Components") || ch, "Component");
    const comps = compRefs
      .map((cr) => doc.oid.get(cr.getAttribute("ObjectRef") || ""))
      .filter((c): c is Element => Boolean(c));

    const mot = comps.find((c) => getText(c, "MatchName") === "AE.ADBE Motion");
    if (!mot) continue;

    const pRefs = childElements(findFirstDescendant(mot, "Params") || mot, "Param");
    const paramEls = pRefs.map((pr) => doc.oid.get(pr.getAttribute("ObjectRef") || "") || null);
    const pPos = paramEls[0];
    const pScale = paramEls[1];
    const pAnchor = paramEls[5];
    if (!pPos || !pScale) continue;

    const existingScaleKfs = parseExistingScalarKeyframes(pScale);
    const rawExistingPosKfs = parseExistingPointKeyframes(pPos);
    const isAlreadyKeyframed = existingScaleKfs.length >= 2 || rawExistingPosKfs.length >= 2;

    const anchorKfs = parseExistingPointKeyframes(pAnchor);
    const userAnchor: [number, number] =
      anchorKfs.length > 0
        ? anchorKfs[anchorKfs.length - 1][1]
        : parsePointStartKf(pAnchor, [0.5, 0.5]);

    const baseScale = parseScalarStartKf(pScale, existingScaleKfs[0]?.[1] ?? 100);
    const sBase = Math.max(1.0, baseScale / 100.0);

    // Canonicalize base framing to Anchor Point = (0.5, 0.5) so Premiere Anchor Point moves
    // zoom accurately into the chosen corner/spot AND multiple zooms on the same clip stay compatible.
    let canonBasePos: [number, number];
    if (isAlreadyKeyframed) {
      canonBasePos = parsePointStartKf(pPos, rawExistingPosKfs[0]?.[1] ?? [0.5, 0.5]);
    } else {
      const rawBasePos = parsePointStartKf(pPos, [0.5, 0.5]);
      canonBasePos = [
        rawBasePos[0] + sBase * (0.5 - userAnchor[0]),
        rawBasePos[1] + sBase * (0.5 - userAnchor[1]),
      ];
    }

    // If setClipAnchorPoint relocated Anchor Point on an already-keyframed clip by shifting all
    // Position keyframes by +s_k*(userAnchor - 0.5), un-shift them cleanly back to canonical (0.5, 0.5).
    const existingPosKfs = canonicalizeShiftedPosKfs(
      rawExistingPosKfs,
      existingScaleKfs,
      canonBasePos,
      baseScale,
      userAnchor
    );

    // Exact on-screen viewport coordinate where Premiere's Anchor Point sits at base framing
    const anchorViewportX = Math.max(0, Math.min(1, canonBasePos[0] + sBase * (userAnchor[0] - 0.5)));
    const anchorViewportY = Math.max(0, Math.min(1, canonBasePos[1] + sBase * (userAnchor[1] - 0.5)));

    const resolvedSegments: CameraSegmentSpec[] = mv.segments.map((seg) =>
      seg.usePremiereAnchor
        ? {
            ...seg,
            targetViewportX: anchorViewportX,
            targetViewportY: anchorViewportY,
          }
        : seg
    );

    const cropComp = comps.find((c) => getText(c, "MatchName") === "AE.ADBE Crop");
    const cropCompParams = cropComp
      ? childElements(findFirstDescendant(cropComp, "Params") || cropComp, "Param").map(
          (pr) => doc.oid.get(pr.getAttribute("ObjectRef") || "") || null
        )
      : [];

    const cropPct = {
      left: Math.max(parseScalarStartKf(paramEls[7], 0), parseScalarStartKf(cropCompParams[0] || null, 0)),
      top: Math.max(parseScalarStartKf(paramEls[8], 0), parseScalarStartKf(cropCompParams[1] || null, 0)),
      right: Math.max(parseScalarStartKf(paramEls[9], 0), parseScalarStartKf(cropCompParams[2] || null, 0)),
      bottom: Math.max(parseScalarStartKf(paramEls[10], 0), parseScalarStartKf(cropCompParams[3] || null, 0)),
    };

    const { ptsS: newPtsS, ptsP: newPtsP } = build8StepHermiteCameraPoints({
      segments: resolvedSegments,
      tlStartTicks,
      vcInTicks,
      vcOutTicks,
      frameTicks: opts.frameTicks,
      baseScale,
      basePos: canonBasePos,
      anchor: [0.5, 0.5],
      cropPct,
      easeStyle: opts.easeStyle,
    });

    let finalPtsS = newPtsS;
    let finalPtsP = newPtsP;

    if (mv.mergeExisting && isAlreadyKeyframed) {
      const winStart = newPtsS[0][0];
      const winEnd = newPtsS[newPtsS.length - 1][0];
      const keptScale = existingScaleKfs.filter(([t]) => t < winStart || t > winEnd);
      const keptScaleTickSet = new Set(keptScale.map(([t]) => t.toString()));
      // Drop stray Position-only keyframes Premiere inserts when dragging Anchor Point outside I/O
      const keptPos = existingPosKfs.filter(
        ([t]) => (t < winStart || t > winEnd) && (keptScaleTickSet.size === 0 || keptScaleTickSet.has(t.toString()))
      );
      finalPtsS = [...keptScale, ...newPtsS].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      finalPtsP = [...keptPos, ...newPtsP].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    }

    const { scaleKf, posKf } = formatCameraKeyframes(finalPtsS, finalPtsP);

    // Keep canonical base StartKeyframe on Position/Scale and canonical (0.5, 0.5) on Anchor Point
    let posSk = findFirstDescendant(pPos, "StartKeyframe");
    if (!posSk) {
      posSk = doc.createEl("StartKeyframe");
      pPos.appendChild(posSk);
    }
    setText(
      posSk,
      `-91445760000000000,${fmtKfNum(canonBasePos[0])}:${fmtKfNum(canonBasePos[1])},0,0,0,0,0,0,5,4,0,0,0,0`
    );

    let scSk = findFirstDescendant(pScale, "StartKeyframe");
    if (!scSk) {
      scSk = doc.createEl("StartKeyframe");
      pScale.appendChild(scSk);
    }
    setText(scSk, `-91445760000000000,${fmtKfNum(baseScale)},0,0,0,0,0,0`);

    if (pAnchor) {
      doc.setParamStatic(pAnchor, "-91445760000000000,0.5:0.5,0,0,0,0,0,0,5,4,0,0,0,0");
    }

    doc.setParamTimeVarying(pPos, posKf);
    doc.setParamTimeVarying(pScale, scaleKf);
    applied += 1;
  }

  return applied;
}

function canonicalizeShiftedPosKfs(
  rawPosKfs: Array<[bigint, [number, number]]>,
  scaleKfs: Array<[bigint, number]>,
  canonBasePos: [number, number],
  baseScale: number,
  userAnchor: [number, number]
): Array<[bigint, [number, number]]> {
  if (rawPosKfs.length === 0) return rawPosKfs;
  const dx = userAnchor[0] - 0.5;
  const dy = userAnchor[1] - 0.5;
  if (Math.abs(dx) < 1e-4 && Math.abs(dy) < 1e-4) return rawPosKfs;

  const [t0, p0] = rawPosKfs[0];
  const s0 = Math.max(1.0, sampleScalarKfs(scaleKfs, t0, baseScale) / 100.0);
  const expX = canonBasePos[0] + s0 * dx;
  const expY = canonBasePos[1] + s0 * dy;
  const distShifted = Math.hypot(p0[0] - expX, p0[1] - expY);
  const distUnshifted = Math.hypot(p0[0] - canonBasePos[0], p0[1] - canonBasePos[1]);

  if (distShifted < 0.025 && distShifted < distUnshifted) {
    return rawPosKfs.map(([tk, [px, py]]) => {
      const sK = Math.max(1.0, sampleScalarKfs(scaleKfs, tk, baseScale) / 100.0);
      return [tk, [px - sK * dx, py - sK * dy]];
    });
  }
  return rawPosKfs;
}

function sampleScalarKfs(kfs: Array<[bigint, number]>, tick: bigint, fallback: number): number {
  if (kfs.length === 0) return fallback;
  if (tick <= kfs[0][0]) return kfs[0][1];
  if (tick >= kfs[kfs.length - 1][0]) return kfs[kfs.length - 1][1];
  for (let i = 0; i < kfs.length - 1; i++) {
    const [ta, va] = kfs[i];
    const [tb, vb] = kfs[i + 1];
    if (tick >= ta && tick <= tb) {
      if (tb <= ta) return va;
      const u = Number(tick - ta) / Number(tb - ta);
      return va + (vb - va) * u;
    }
  }
  return fallback;
}

function samplePointKfs(
  kfs: Array<[bigint, [number, number]]>,
  tick: bigint,
  fallback: [number, number]
): [number, number] {
  if (kfs.length === 0) return fallback;
  if (tick <= kfs[0][0]) return kfs[0][1];
  if (tick >= kfs[kfs.length - 1][0]) return kfs[kfs.length - 1][1];
  for (let i = 0; i < kfs.length - 1; i++) {
    const [ta, va] = kfs[i];
    const [tb, vb] = kfs[i + 1];
    if (tick >= ta && tick <= tb) {
      if (tb <= ta) return va;
      const u = Number(tick - ta) / Number(tb - ta);
      return [va[0] + (vb[0] - va[0]) * u, va[1] + (vb[1] - va[1]) * u];
    }
  }
  return fallback;
}

export interface ZoomedPanMoveOptions {
  sequenceId: string;
  clipIdx: number;
  frameTicks: bigint;
  panStartTlFrame: number;
  transitionSec: number;
  targetViewportX: number;
  targetViewportY: number;
  usePremiereAnchor?: boolean;
  targetScalePct?: number;
  easeStyle?: "smooth" | "snappy";
}

/**
 * Splices a smooth Position (and optional Scale) pan/slide inside an ALREADY-zoomed
 * region on a V1 clip without zooming out first! Holds the new position cleanly until
 * the existing zoom-out ramp and then smoothly eases out back to base framing.
 */
export function injectZoomedPanMove(
  doc: PrprojDocument,
  opts: ZoomedPanMoveOptions
): { applied: boolean; panScale: number; clampedPos: [number, number] } {
  const { videoTrackGroup } = doc.findSequenceGroups(opts.sequenceId);
  const v1Track = doc.getVideoTracks(videoTrackGroup)[0]?.trackEl;
  if (!v1Track) throw new Error("V1 track not found");
  const tis = doc.getClipTrackItemsContainer(v1Track);
  if (!tis) throw new Error("V1 track has no clips");

  const v1Clips: Element[] = [];
  for (const r of childElements(tis, "TrackItem")) {
    const it = doc.oid.get(r.getAttribute("ObjectRef") || "");
    if (it && it.tagName === "VideoClipTrackItem") v1Clips.push(it);
  }
  const it = v1Clips[opts.clipIdx];
  if (!it) throw new Error(`V1 clip #${opts.clipIdx} not found.`);

  const ti = findByPath(it, "ClipTrackItem", "TrackItem");
  const sc = doc.oid.get(findFirstDescendant(it, "SubClip")?.getAttribute("ObjectRef") || "");
  const vc = sc ? doc.oid.get(findFirstDescendant(sc, "Clip")?.getAttribute("ObjectRef") || "") : undefined;
  if (!ti || !vc) throw new Error("Target clip is missing TrackItem/VideoClip metadata.");

  const tlStartTicks = BigInt(getText(ti, "Start") || "0");
  const vcInTicks = BigInt(getText(vc, "InPoint") || "0");
  const vcOutTicks = BigInt(getText(vc, "OutPoint") || "0");

  const ch = doc.oid.get(findByPath(it, "ComponentOwner", "Components")?.getAttribute("ObjectRef") || "");
  if (!ch) throw new Error("Target clip has no ComponentChain.");
  const comps = childElements(findFirstDescendant(ch, "Components") || ch, "Component")
    .map((cr) => doc.oid.get(cr.getAttribute("ObjectRef") || ""))
    .filter((c): c is Element => Boolean(c));
  const mot = comps.find((c) => getText(c, "MatchName") === "AE.ADBE Motion");
  if (!mot) throw new Error("Target clip has no AE.ADBE Motion component.");

  const paramEls = childElements(findFirstDescendant(mot, "Params") || mot, "Param").map(
    (pr) => doc.oid.get(pr.getAttribute("ObjectRef") || "") || null
  );
  const pPos = paramEls[0];
  const pScale = paramEls[1];
  const pAnchor = paramEls[5];
  if (!pPos || !pScale) throw new Error("Motion Position/Scale parameters missing.");

  const existingScaleKfs = parseExistingScalarKeyframes(pScale);
  const rawExistingPosKfs = parseExistingPointKeyframes(pPos);
  const baseScale = parseScalarStartKf(pScale, existingScaleKfs[0]?.[1] ?? 100);
  const sBase = Math.max(1.0, baseScale / 100.0);
  const canonBasePos = parsePointStartKf(pPos, rawExistingPosKfs[0]?.[1] ?? [0.5, 0.5]);

  const anchorKfs = parseExistingPointKeyframes(pAnchor);
  const userAnchor: [number, number] =
    anchorKfs.length > 0 ? anchorKfs[anchorKfs.length - 1][1] : parsePointStartKf(pAnchor, [0.5, 0.5]);

  const existingPosKfs = canonicalizeShiftedPosKfs(
    rawExistingPosKfs,
    existingScaleKfs,
    canonBasePos,
    baseScale,
    userAnchor
  );

  const panTlTicks = frameToTicks(opts.panStartTlFrame, opts.frameTicks);
  const rawPanTick = vcInTicks + (panTlTicks - tlStartTicks);
  const panTick = rawPanTick < vcInTicks ? vcInTicks : rawPanTick > vcOutTicks ? vcOutTicks : rawPanTick;

  const scaleAtPan = sampleScalarKfs(existingScaleKfs, panTick, baseScale);
  const posAtPan = samplePointKfs(existingPosKfs, panTick, canonBasePos);

  if (scaleAtPan <= baseScale + 0.5) {
    throw new Error(
      `Playhead is not inside a zoomed section (Scale is ${scaleAtPan.toFixed(0)}%, Base is ${baseScale.toFixed(0)}%). Apply a Zoom Punch-In first, then move the playhead inside the zoomed range to Slide/Pan.`
    );
  }

  // Locate the upcoming zoom-out ramp of the current zoomed block (if any)
  let zoomOutEndIdx = -1;
  for (let i = 0; i < existingScaleKfs.length; i++) {
    if (existingScaleKfs[i][0] > panTick && existingScaleKfs[i][1] <= baseScale + 0.5) {
      zoomOutEndIdx = i;
      break;
    }
  }

  let zoomOutStartTick = vcOutTicks;
  let zoomOutEndTick: bigint | null = null;
  if (zoomOutEndIdx >= 0) {
    zoomOutEndTick = existingScaleKfs[zoomOutEndIdx][0];
    let startIdx = zoomOutEndIdx - 1;
    while (
      startIdx > 0 &&
      existingScaleKfs[startIdx][0] > panTick &&
      existingScaleKfs[startIdx - 1][1] > existingScaleKfs[startIdx][1] + 0.05
    ) {
      startIdx -= 1;
    }
    zoomOutStartTick = startIdx >= 0 ? existingScaleKfs[startIdx][0] : panTick;
    if (zoomOutStartTick <= panTick) {
      zoomOutStartTick = panTick + opts.frameTicks * 4n;
    }
    if (zoomOutEndTick <= zoomOutStartTick) {
      zoomOutEndTick = zoomOutStartTick + opts.frameTicks * 4n;
    }
  }

  const rampTicks = BigInt(Math.max(Number(opts.frameTicks * 3n), Math.round(opts.transitionSec * Number(TICKS_PER_SEC))));
  const maxPanEnd = zoomOutStartTick > panTick + opts.frameTicks * 2n ? zoomOutStartTick - opts.frameTicks : zoomOutStartTick;
  const panStartTick = panTick;
  const panEndTick = panStartTick + rampTicks <= maxPanEnd ? panStartTick + rampTicks : maxPanEnd;
  if (panEndTick <= panStartTick) {
    throw new Error("Playhead is too close to the zoom-out transition. Move the playhead slightly earlier inside the zoomed hold.");
  }

  const panScale = Math.max(baseScale + 1, opts.targetScalePct && opts.targetScalePct > baseScale ? opts.targetScalePct : scaleAtPan);

  const cropComp = comps.find((c) => getText(c, "MatchName") === "AE.ADBE Crop");
  const cropCompParams = cropComp
    ? childElements(findFirstDescendant(cropComp, "Params") || cropComp, "Param").map(
        (pr) => doc.oid.get(pr.getAttribute("ObjectRef") || "") || null
      )
    : [];
  const cropPct = {
    left: Math.max(parseScalarStartKf(paramEls[7], 0), parseScalarStartKf(cropCompParams[0] || null, 0)),
    top: Math.max(parseScalarStartKf(paramEls[8], 0), parseScalarStartKf(cropCompParams[1] || null, 0)),
    right: Math.max(parseScalarStartKf(paramEls[9], 0), parseScalarStartKf(cropCompParams[2] || null, 0)),
    bottom: Math.max(parseScalarStartKf(paramEls[10], 0), parseScalarStartKf(cropCompParams[3] || null, 0)),
  };
  const effectiveCropPct = {
    left: Math.max(cropPct.left, (0.5 - canonBasePos[0] / sBase) * 100),
    top: Math.max(cropPct.top, (0.5 - canonBasePos[1] / sBase) * 100),
    right: Math.max(cropPct.right, (1 - (0.5 + (1 - canonBasePos[0]) / sBase)) * 100),
    bottom: Math.max(cropPct.bottom, (1 - (0.5 + (1 - canonBasePos[1]) / sBase)) * 100),
  };

  const targetVpX = opts.usePremiereAnchor
    ? Math.max(0, Math.min(1, canonBasePos[0] + sBase * (userAnchor[0] - 0.5)))
    : opts.targetViewportX;
  const targetVpY = opts.usePremiereAnchor
    ? Math.max(0, Math.min(1, canonBasePos[1] + sBase * (userAnchor[1] - 0.5)))
    : opts.targetViewportY;

  const rawTargetX = 0.5 + (canonBasePos[0] - targetVpX) * (panScale / Math.max(1, baseScale));
  const rawTargetY = 0.5 + (canonBasePos[1] - targetVpY) * (panScale / Math.max(1, baseScale));
  const targetPos = clampCameraPos(rawTargetX, rawTargetY, panScale, 0.5, 0.5, effectiveCropPct);

  const easeVal = (u: number) =>
    opts.easeStyle === "snappy" ? 1 - Math.pow(1 - u, 3) : 3 * u * u - 2 * u * u * u;

  // Build spliced middle curve: Pan ramp -> Hold new position -> Zoom-out from new position
  const midS: Array<[bigint, number]> = [];
  const midP: Array<[bigint, [number, number]]> = [];
  const pushPt = (t: bigint, s: number, p: [number, number]) => {
    if (midS.length > 0 && t <= midS[midS.length - 1][0]) return;
    midS.push([t, s]);
    midP.push([t, p]);
  };

  const panSteps = 8;
  const panDt = Number(panEndTick - panStartTick);
  for (let k = 0; k <= panSteps; k++) {
    const u = k / panSteps;
    const h = easeVal(u);
    const tk = k === 0 ? panStartTick : k === panSteps ? panEndTick : panStartTick + BigInt(Math.round(panDt * u));
    pushPt(tk, scaleAtPan + (panScale - scaleAtPan) * h, [
      posAtPan[0] + (targetPos[0] - posAtPan[0]) * h,
      posAtPan[1] + (targetPos[1] - posAtPan[1]) * h,
    ]);
  }

  if (zoomOutStartTick > panEndTick) {
    pushPt(zoomOutStartTick, panScale, targetPos);
  }

  if (zoomOutEndTick !== null && zoomOutEndTick > zoomOutStartTick) {
    const outSteps = 8;
    const outDt = Number(zoomOutEndTick - zoomOutStartTick);
    for (let k = 1; k <= outSteps; k++) {
      const u = k / outSteps;
      const h = easeVal(u);
      const tk = k === outSteps ? zoomOutEndTick : zoomOutStartTick + BigInt(Math.round(outDt * u));
      pushPt(tk, panScale + (baseScale - panScale) * h, [
        targetPos[0] + (canonBasePos[0] - targetPos[0]) * h,
        targetPos[1] + (canonBasePos[1] - targetPos[1]) * h,
      ]);
    }
  }

  const spliceEnd = zoomOutEndTick ?? vcOutTicks;
  const keptBeforeS = existingScaleKfs.filter(([t]) => t < panStartTick);
  const keptAfterS = existingScaleKfs.filter(([t]) => t > spliceEnd);

  const keptBeforeP = existingPosKfs.filter(([t]) => t < panStartTick);
  const keptAfterP = existingPosKfs.filter(([t]) => t > spliceEnd);

  const finalS = [...keptBeforeS, ...midS, ...keptAfterS].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const finalP = [...keptBeforeP, ...midP, ...keptAfterP].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const { scaleKf, posKf } = formatCameraKeyframes(finalS, finalP);
  if (pAnchor) {
    doc.setParamStatic(pAnchor, "-91445760000000000,0.5:0.5,0,0,0,0,0,0,5,4,0,0,0,0");
  }
  doc.setParamTimeVarying(pPos, posKf);
  doc.setParamTimeVarying(pScale, scaleKf);

  return { applied: true, panScale, clampedPos: targetPos };
}

export function resetClipCamera(doc: PrprojDocument, sequenceId: string, clipIdx: number): boolean {
  const { videoTrackGroup } = doc.findSequenceGroups(sequenceId);
  const v1Track = doc.getVideoTracks(videoTrackGroup)[0]?.trackEl;
  if (!v1Track) return false;
  const tis = doc.getClipTrackItemsContainer(v1Track);
  if (!tis) return false;

  const v1Clips: Element[] = [];
  for (const r of childElements(tis, "TrackItem")) {
    const it = doc.oid.get(r.getAttribute("ObjectRef") || "");
    if (it && it.tagName === "VideoClipTrackItem") v1Clips.push(it);
  }
  const it = v1Clips[clipIdx];
  if (!it) return false;
  const ch = doc.oid.get(findByPath(it, "ComponentOwner", "Components")?.getAttribute("ObjectRef") || "");
  if (!ch) return false;
  const comps = childElements(findFirstDescendant(ch, "Components") || ch, "Component")
    .map((cr) => doc.oid.get(cr.getAttribute("ObjectRef") || ""))
    .filter((c): c is Element => Boolean(c));
  const mot = comps.find((c) => getText(c, "MatchName") === "AE.ADBE Motion");
  if (!mot) return false;
  const pRefs = childElements(findFirstDescendant(mot, "Params") || mot, "Param");
  const pPos = doc.oid.get(pRefs[0]?.getAttribute("ObjectRef") || "") || null;
  const pScale = doc.oid.get(pRefs[1]?.getAttribute("ObjectRef") || "") || null;
  const pAnchor = doc.oid.get(pRefs[5]?.getAttribute("ObjectRef") || "") || null;

  const baseScale = parseScalarStartKf(pScale, 100);
  const sBase = Math.max(1.0, baseScale / 100.0);
  const rawPos = parsePointStartKf(pPos, [0.5, 0.5]);
  const isAlreadyKeyframed =
    getText(pScale, "IsTimeVarying") === "true" || getText(pPos, "IsTimeVarying") === "true";
  const anchor = parsePointStartKf(pAnchor, [0.5, 0.5]);
  const canonPos: [number, number] = isAlreadyKeyframed
    ? rawPos
    : [rawPos[0] + sBase * (0.5 - anchor[0]), rawPos[1] + sBase * (0.5 - anchor[1])];

  if (pPos) {
    doc.setParamStatic(
      pPos,
      `-91445760000000000,${fmtKfNum(canonPos[0])}:${fmtKfNum(canonPos[1])},0,0,0,0,0,0,5,4,0,0,0,0`
    );
  }
  if (pScale) {
    doc.setParamStatic(pScale, `-91445760000000000,${fmtKfNum(baseScale)},0,0,0,0,0,0`);
  }
  if (pAnchor) {
    doc.setParamStatic(pAnchor, "-91445760000000000,0.5:0.5,0,0,0,0,0,0,5,4,0,0,0,0");
  }
  return true;
}

// =========================================================================
// 2b. Flow-Style Keyframe Easing Applier (Native Premiere Bezier + Sampled Curves)
// =========================================================================

export interface EasingParamFilter {
  componentMatchName: string;
  paramName: string;
}

export interface ApplyFlowEasingOptions {
  sequenceId: string;
  targetClips: RestyleClipTarget[];
  curve: FlowCurveSpec;
  scope: FlowEaseScope;
  inTicks?: string | null;
  outTicks?: string | null;
  playheadTicks?: string | null;
  paramFilters?: EasingParamFilter[];
}

interface ParsedKfToken {
  tick: bigint;
  isPoint: boolean;
  scalarVal: number;
  pointVal: [number, number];
  interpType: number;
  flags: number;
  inSlope: number;
  inInfluence: number;
  outSlope: number;
  outInfluence: number;
  spatialSuffix: string[]; // fields [8..13] for PointComponentParam
}

function parseGenericKeyframes(paramEl: Element): ParsedKfToken[] {
  if (getText(paramEl, "IsTimeVarying") !== "true") return [];
  const raw = getText(paramEl, "Keyframes");
  if (!raw) return [];
  const out: ParsedKfToken[] = [];
  for (const token of raw.split(";")) {
    const t = token.trim();
    if (!t) continue;
    const parts = t.split(",");
    if (parts.length < 8 || !/^-?\d+$/.test(parts[0].trim())) continue;
    const tick = BigInt(parts[0].trim());
    const valStr = parts[1].trim();
    let isPoint = false;
    let scalarVal = 0;
    let pointVal: [number, number] = [0, 0];
    if (valStr.includes(":")) {
      const [xs, ys] = valStr.split(":");
      const x = parseFloat(xs);
      const y = parseFloat(ys);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      isPoint = true;
      pointVal = [x, y];
    } else {
      const v = parseFloat(valStr);
      if (!Number.isFinite(v)) continue;
      scalarVal = v;
    }
    const interpType = parseInt(parts[2], 10);
    const flags = parseInt(parts[3], 10);
    const inSlope = parseFloat(parts[4]);
    const inInfluence = parseFloat(parts[5]);
    const outSlope = parseFloat(parts[6]);
    const outInfluence = parseFloat(parts[7]);
    out.push({
      tick,
      isPoint,
      scalarVal,
      pointVal,
      interpType: Number.isFinite(interpType) ? interpType : 0,
      flags: Number.isFinite(flags) ? flags : 0,
      inSlope: Number.isFinite(inSlope) ? inSlope : 0,
      inInfluence: Number.isFinite(inInfluence) ? inInfluence : 1 / 6,
      outSlope: Number.isFinite(outSlope) ? outSlope : 0,
      outInfluence: Number.isFinite(outInfluence) ? outInfluence : 1 / 6,
      spatialSuffix: isPoint ? (parts.length >= 14 ? parts.slice(8, 14) : ["5", "4", "0", "0", "0", "0"]) : [],
    });
  }
  out.sort((a, b) => (a.tick < b.tick ? -1 : a.tick > b.tick ? 1 : 0));
  return out;
}

function serializeGenericKeyframes(kfs: ParsedKfToken[]): string {
  return (
    kfs
      .map((k) => {
        const valStr = k.isPoint
          ? `${fmtKfNum(k.pointVal[0])}:${fmtKfNum(k.pointVal[1])}`
          : fmtKfNum(k.scalarVal);
        const base = `${k.tick},${valStr},${k.interpType},${k.flags},${fmtKfNum(k.inSlope)},${fmtKfNum(k.inInfluence)},${fmtKfNum(k.outSlope)},${fmtKfNum(k.outInfluence)}`;
        if (k.isPoint) {
          const suf = k.spatialSuffix.length === 6 ? k.spatialSuffix : ["5", "4", "0", "0", "0", "0"];
          return `${base},${suf.join(",")}`;
        }
        return base;
      })
      .join(";") + ";"
  );
}

function selectActiveSegmentIndices(
  kfs: ParsedKfToken[],
  scope: FlowEaseScope,
  localInTicks: bigint | null,
  localOutTicks: bigint | null,
  localPhTicks: bigint | null
): Set<number> {
  const segCount = kfs.length - 1;
  const active = new Set<number>();
  if (segCount <= 0) return active;

  if (scope === "all") {
    for (let i = 0; i < segCount; i++) active.add(i);
    return active;
  }

  if (scope === "io" && localInTicks !== null && localOutTicks !== null && localOutTicks > localInTicks) {
    const tol = TICKS_PER_SEC / 60n; // half-frame tolerance on I/O marks
    for (let i = 0; i < segCount; i++) {
      const a = kfs[i].tick;
      const b = kfs[i + 1].tick;
      const mid = (a + b) / 2n;
      if (mid >= localInTicks - tol && mid <= localOutTicks + tol) {
        active.add(i);
      }
    }
    return active;
  }

  if (scope === "playhead" && localPhTicks !== null) {
    for (let i = 0; i < segCount; i++) {
      if (localPhTicks >= kfs[i].tick && localPhTicks <= kfs[i + 1].tick) {
        active.add(i);
        return active;
      }
    }
    // Nearest segment to playhead
    let bestIdx = 0;
    let bestDist = -1n;
    for (let i = 0; i < segCount; i++) {
      const mid = (kfs[i].tick + kfs[i + 1].tick) / 2n;
      const d = localPhTicks >= mid ? localPhTicks - mid : mid - localPhTicks;
      if (bestDist < 0n || d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    active.add(bestIdx);
    return active;
  }

  for (let i = 0; i < segCount; i++) active.add(i);
  return active;
}

/**
 * Applies Flow-style cubic-bezier / linear / hold / bounce / elastic easing to keyframed
 * parameters on target clip(s) across V1..Vn cleanly in-place, preserving flat holds without
 * boomerang wobble and writing native Premiere Bezier handles whenever possible.
 */
export function applyEasingToClipKeyframes(
  doc: PrprojDocument,
  opts: ApplyFlowEasingOptions
): { updatedParams: number; updatedSegments: number; updatedClips: number } {
  const { videoTrackGroup } = doc.findSequenceGroups(opts.sequenceId);
  const tracks = doc.getVideoTracks(videoTrackGroup);
  const targets = opts.targetClips;
  if (!targets || targets.length === 0) {
    return { updatedParams: 0, updatedSegments: 0, updatedClips: 0 };
  }

  const matchesClip = (trackNum: number, start: bigint, end: bigint): boolean =>
    targets.some((t) => {
      if (t.trackNum !== trackNum) return false;
      const ts = BigInt(t.startTicks);
      const te = BigInt(t.endTicks);
      const diffS = start >= ts ? start - ts : ts - start;
      const diffE = end >= te ? end - te : te - end;
      return diffS <= 1000000n && diffE <= 1000000n;
    });

  const filters =
    opts.paramFilters && opts.paramFilters.length > 0
      ? opts.paramFilters.map((f) => ({
          matchName: f.componentMatchName.trim().toLowerCase(),
          paramName: f.paramName.trim().toLowerCase(),
        }))
      : null;

  const matchesParam = (matchName: string, paramName: string): boolean => {
    if (!filters) return true;
    const mn = matchName.trim().toLowerCase();
    const pn = paramName.trim().toLowerCase();
    return filters.some((f) => f.matchName === mn && f.paramName === pn);
  };

  const tpsNum = Number(TICKS_PER_SEC);
  const tlIn = opts.inTicks && /^-?\d+$/.test(opts.inTicks) ? BigInt(opts.inTicks) : null;
  const tlOut = opts.outTicks && /^-?\d+$/.test(opts.outTicks) ? BigInt(opts.outTicks) : null;
  const tlPh = opts.playheadTicks && /^-?\d+$/.test(opts.playheadTicks) ? BigInt(opts.playheadTicks) : null;
  const { curve } = opts;

  let updatedParams = 0;
  let updatedSegments = 0;
  let updatedClips = 0;

  for (const tr of tracks) {
    const intervals = doc.getTrackItemIntervals(tr.trackEl);
    for (const iv of intervals) {
      if (!matchesClip(tr.trackNum, iv.start, iv.end)) continue;

      const sc = doc.oid.get(findFirstDescendant(iv.itemEl, "SubClip")?.getAttribute("ObjectRef") || "");
      const vc = sc ? doc.oid.get(findFirstDescendant(sc, "Clip")?.getAttribute("ObjectRef") || "") : undefined;
      const vcInTicks = vc ? BigInt(getText(vc, "InPoint") || "0") : 0n;

      const toClipLocal = (tlTick: bigint | null): bigint | null =>
        tlTick === null ? null : vcInTicks + (tlTick - iv.start);

      const localIn = toClipLocal(tlIn);
      const localOut = toClipLocal(tlOut);
      const localPh = toClipLocal(tlPh);

      const chRef = findByPath(iv.itemEl, "ComponentOwner", "Components")?.getAttribute("ObjectRef") || "";
      const ch = doc.oid.get(chRef);
      if (!ch) continue;

      const compRefs = childElements(findFirstDescendant(ch, "Components") || ch, "Component");
      let clipModified = false;

      for (const cr of compRefs) {
        const comp = doc.oid.get(cr.getAttribute("ObjectRef") || "");
        if (!comp) continue;
        const matchName = getText(comp, "MatchName");
        const paramRefs = childElements(findFirstDescendant(comp, "Params") || comp, "Param");

        for (const pr of paramRefs) {
          const paramEl = doc.oid.get(pr.getAttribute("ObjectRef") || "");
          if (!paramEl) continue;
          const paramName = getText(paramEl, "Name");
          if (!matchesParam(matchName, paramName)) continue;

          const kfs = parseGenericKeyframes(paramEl);
          if (kfs.length < 2) continue;

          const activeSegs = selectActiveSegmentIndices(kfs, opts.scope, localIn, localOut, localPh);
          if (activeSegs.size === 0) continue;

          const isPointParam = kfs[0].isPoint;
          const hasOvershoot = curve.kind === "bezier" && (curve.y1 < 0 || curve.y1 > 1 || curve.y2 < 0 || curve.y2 > 1);
          const needsSampling =
            curve.kind === "bounce" ||
            curve.kind === "elastic" ||
            (isPointParam && hasOvershoot);

          let paramSegsTouched = 0;

          if (!needsSampling) {
            // Native Premiere Pro Bezier / Linear / Hold handles — keeps exact user keyframe count!
            for (const segIdx of activeSegs) {
              const a = kfs[segIdx];
              const b = kfs[segIdx + 1];
              const dtSec = Number(b.tick - a.tick) / tpsNum;
              if (dtSec <= 1e-9) continue;

              const dv = isPointParam
                ? Math.hypot(b.pointVal[0] - a.pointVal[0], b.pointVal[1] - a.pointVal[1])
                : b.scalarVal - a.scalarVal;

              paramSegsTouched += 1;

              if (curve.kind === "linear") {
                a.interpType = 0;
                a.flags = 0;
                a.outSlope = dv / dtSec;
                a.outInfluence = 1 / 6;
                b.interpType = 0;
                b.flags = 0;
                b.inSlope = dv / dtSec;
                b.inInfluence = 1 / 6;
              } else if (curve.kind === "hold") {
                a.interpType = 4;
                a.flags = 0;
                a.outSlope = 0;
                a.outInfluence = 1 / 6;
              } else {
                // Smooth Bezier (interpType = 5, independent handles flags = 0 so adjacent segments never clash)
                a.interpType = 5;
                a.flags = 0;
                b.interpType = 5;
                b.flags = 0;
                if (Math.abs(dv) <= 1e-9) {
                  // Flat hold: lock zero slope so hold never wobbles/overshoots
                  a.outSlope = 0;
                  a.outInfluence = 1 / 6;
                  b.inSlope = 0;
                  b.inInfluence = 1 / 6;
                } else {
                  const h = bezierToPremiereHandles({
                    x1: curve.x1,
                    y1: curve.y1,
                    x2: curve.x2,
                    y2: curve.y2,
                    dtSec,
                    dv,
                  });
                  a.outSlope = h.outSlope;
                  a.outInfluence = h.outInfluence;
                  b.inSlope = h.inSlope;
                  b.inInfluence = h.inInfluence;
                }
              }

              if (isPointParam) {
                // Keep linear spatial motion path to eliminate Premiere's boomerang curve artifact
                a.spatialSuffix = ["5", "4", "0", "0", "0", "0"];
                b.spatialSuffix = ["5", "4", "0", "0", "0", "0"];
              }
            }

            if (paramSegsTouched > 0) {
              doc.setParamTimeVarying(paramEl, serializeGenericKeyframes(kfs));
              updatedParams += 1;
              updatedSegments += paramSegsTouched;
              clipModified = true;
            }
          } else {
            // Sampled curve baking for Elastic, Bounce, and 2D-Point Overshoot curves
            const baked: ParsedKfToken[] = [];
            for (let i = 0; i < kfs.length - 1; i++) {
              const a = kfs[i];
              const b = kfs[i + 1];
              const dtTicks = b.tick - a.tick;
              const dv = isPointParam
                ? Math.hypot(b.pointVal[0] - a.pointVal[0], b.pointVal[1] - a.pointVal[1])
                : b.scalarVal - a.scalarVal;

              if (!activeSegs.has(i) || dtTicks <= 0n || Math.abs(dv) <= 1e-9) {
                if (baked.length === 0 || a.tick > baked[baked.length - 1].tick) {
                  baked.push({ ...a });
                }
                if (i === kfs.length - 2 && b.tick > baked[baked.length - 1].tick) {
                  baked.push({ ...b });
                }
                continue;
              }

              paramSegsTouched += 1;
              const steps = 16;
              const dtNum = Number(dtTicks);
              for (let s = 0; s <= steps; s++) {
                const u = s / steps;
                const tk = s === 0 ? a.tick : s === steps ? b.tick : a.tick + BigInt(Math.round(dtNum * u));
                if (baked.length > 0 && tk <= baked[baked.length - 1].tick) continue;
                const f = evaluateFlowCurve(curve, u);
                const tok: ParsedKfToken = {
                  tick: tk,
                  isPoint: isPointParam,
                  scalarVal: isPointParam ? 0 : a.scalarVal + (b.scalarVal - a.scalarVal) * f,
                  pointVal: isPointParam
                    ? [
                        a.pointVal[0] + (b.pointVal[0] - a.pointVal[0]) * f,
                        a.pointVal[1] + (b.pointVal[1] - a.pointVal[1]) * f,
                      ]
                    : [0, 0],
                  interpType: 0,
                  flags: 0,
                  inSlope: 0,
                  inInfluence: 1 / 6,
                  outSlope: 0,
                  outInfluence: 1 / 6,
                  spatialSuffix: isPointParam ? ["5", "4", "0", "0", "0", "0"] : [],
                };
                baked.push(tok);
              }
            }

            if (paramSegsTouched > 0 && baked.length >= 2) {
              // Compute clean slopes between sampled points
              for (let i = 0; i < baked.length; i++) {
                const cur = baked[i];
                const prev = i > 0 ? baked[i - 1] : null;
                const next = i + 1 < baked.length ? baked[i + 1] : null;
                if (prev) {
                  const dtP = Number(cur.tick - prev.tick) / tpsNum;
                  const dvP = isPointParam
                    ? Math.hypot(cur.pointVal[0] - prev.pointVal[0], cur.pointVal[1] - prev.pointVal[1])
                    : cur.scalarVal - prev.scalarVal;
                  cur.inSlope = dtP > 1e-9 ? dvP / dtP : 0;
                }
                if (next) {
                  const dtN = Number(next.tick - cur.tick) / tpsNum;
                  const dvN = isPointParam
                    ? Math.hypot(next.pointVal[0] - cur.pointVal[0], next.pointVal[1] - cur.pointVal[1])
                    : next.scalarVal - cur.scalarVal;
                  cur.outSlope = dtN > 1e-9 ? dvN / dtN : 0;
                }
              }
              doc.setParamTimeVarying(paramEl, serializeGenericKeyframes(baked));
              updatedParams += 1;
              updatedSegments += paramSegsTouched;
              clipModified = true;
            }
          }
        }
      }

      if (clipModified) updatedClips += 1;
    }
  }

  return { updatedParams, updatedSegments, updatedClips };
}

// =========================================================================
// 3. Phase 1 Clip Colorizer (Synced to Premiere Pro 26.0 LabelColors)
// =========================================================================

const LABEL_COLORS: Record<Phase1CutPlanItem["category"], { name: string; color: string }> = {
  KEEP: { name: "BE.Prefs.LabelColors.13", color: "2579725" }, // Green
  SILENCE: { name: "BE.Prefs.LabelColors.2", color: "480554" }, // Caribbean (Cyan)
  BAD_TAKE: { name: "BE.Prefs.LabelColors.6", color: "3474060" }, // Rose (Red)
};

function setClipLabelProps(doc: PrprojDocument, clipEl: Element, label: { name: string; color: string }): void {
  const innerClip = findFirstDescendant(clipEl, "Clip");
  if (!innerClip) return;
  let nodeEl = childElements(innerClip, "Node")[0] || null;
  if (!nodeEl) {
    nodeEl = doc.createEl("Node");
    nodeEl.setAttribute("Version", "1");
    innerClip.insertBefore(nodeEl, innerClip.firstChild);
  }
  let propsEl = childElements(nodeEl, "Properties")[0] || null;
  if (!propsEl) {
    propsEl = doc.createEl("Properties");
    propsEl.setAttribute("Version", "1");
    nodeEl.appendChild(propsEl);
  }
  let colorEl = childElements(propsEl, "asl.clip.label.color")[0] || null;
  if (!colorEl) {
    colorEl = doc.createEl("asl.clip.label.color");
    propsEl.appendChild(colorEl);
  }
  setText(colorEl, label.color);

  let nameEl = childElements(propsEl, "asl.clip.label.name")[0] || null;
  if (!nameEl) {
    nameEl = doc.createEl("asl.clip.label.name");
    propsEl.appendChild(nameEl);
  }
  setText(nameEl, label.name);
}

function getClipTimelineSpan(it: Element): { start: bigint; end: bigint } {
  const ti = findByPath(it, "ClipTrackItem", "TrackItem");
  return {
    start: BigInt(getText(ti, "Start") || "0"),
    end: BigInt(getText(ti, "End") || "0"),
  };
}

export function colorizePhase1Clips(
  doc: PrprojDocument,
  sequenceId: string,
  items: Phase1CutPlanItem[]
): number {
  const { videoTrackGroup, audioTrackGroup } = doc.findSequenceGroups(sequenceId);
  const v1Track = doc.getVideoTracks(videoTrackGroup)[0]?.trackEl;
  const a1Ref = audioTrackGroup
    ? (findByPath(audioTrackGroup, "TrackGroup", "Tracks") || findFirstDescendant(audioTrackGroup, "Tracks"))
        ?.getElementsByTagName("Track")[0]
    : null;
  const a1Track = a1Ref ? doc.uid.get(a1Ref.getAttribute("ObjectURef") || "") : null;

  const v1Clips: Array<{ el: Element; start: bigint; end: bigint }> = [];
  if (v1Track) {
    const tis = doc.getClipTrackItemsContainer(v1Track);
    if (tis) {
      for (const r of childElements(tis, "TrackItem")) {
        const it = doc.oid.get(r.getAttribute("ObjectRef") || "");
        if (it && it.tagName === "VideoClipTrackItem") {
          const span = getClipTimelineSpan(it);
          v1Clips.push({ el: it, ...span });
        }
      }
    }
  }

  const a1Clips: Array<{ el: Element; start: bigint; end: bigint }> = [];
  if (a1Track) {
    const tis = doc.getClipTrackItemsContainer(a1Track);
    if (tis) {
      for (const r of childElements(tis, "TrackItem")) {
        const it = doc.oid.get(r.getAttribute("ObjectRef") || "");
        if (it && it.tagName === "AudioClipTrackItem") {
          const span = getClipTimelineSpan(it);
          a1Clips.push({ el: it, ...span });
        }
      }
    }
  }

  let colored = 0;
  for (const item of items) {
    const label = LABEL_COLORS[item.category];
    if (!label) continue;
    const vEntry = v1Clips[item.seq_clip_idx];
    if (vEntry) {
      const sc = doc.oid.get(findFirstDescendant(vEntry.el, "SubClip")?.getAttribute("ObjectRef") || "");
      const vc = sc ? doc.oid.get(findFirstDescendant(sc, "Clip")?.getAttribute("ObjectRef") || "") : undefined;
      if (vc) {
        setClipLabelProps(doc, vc, label);
        colored += 1;
      }

      // Match A1 clips by timeline midpoint overlap against this V1 clip's [start, end]
      const vMid = (vEntry.start + vEntry.end) / 2n;
      const aMatches = a1Clips.filter((a) => a.end > a.start && a.start <= vMid && vMid <= a.end);
      if (aMatches.length > 0) {
        for (const aEntry of aMatches) {
          const asc = doc.oid.get(findFirstDescendant(aEntry.el, "SubClip")?.getAttribute("ObjectRef") || "");
          const ac = asc ? doc.oid.get(findFirstDescendant(asc, "Clip")?.getAttribute("ObjectRef") || "") : undefined;
          if (ac) setClipLabelProps(doc, ac, label);
        }
      } else if (a1Clips[item.seq_clip_idx]) {
        const ait = a1Clips[item.seq_clip_idx].el;
        const scA = doc.oid.get(findFirstDescendant(ait, "SubClip")?.getAttribute("ObjectRef") || "");
        const ac = scA ? doc.oid.get(findFirstDescendant(scA, "Clip")?.getAttribute("ObjectRef") || "") : undefined;
        if (ac) setClipLabelProps(doc, ac, label);
      }
    }
  }
  return colored;
}

export function loadPrprojFromBuffer(gzOrXml: Buffer): PrprojDocument {
  const zlib = nodeRequire<typeof import("node:zlib")>("zlib");
  const isGzip = gzOrXml.length >= 2 && gzOrXml[0] === 0x1f && gzOrXml[1] === 0x8b;
  const xmlStr = (isGzip ? zlib.gunzipSync(gzOrXml) : gzOrXml).toString("utf8");
  return new PrprojDocument(xmlStr);
}

export function savePrprojAtomic(doc: PrprojDocument, projectDir: string): string {
  const fs = nodeRequire<typeof import("node:fs")>("fs");
  const path = nodeRequire<typeof import("node:path")>("path");
  const zlib = nodeRequire<typeof import("node:zlib")>("zlib");

  doc.validateIntegrity();
  const xmlText = doc.serialize();
  const gz = zlib.gzipSync(Buffer.from(xmlText, "utf8"));
  const stagingPath = path.join(projectDir, `.kahamatic_staging_${Date.now()}.prproj`);
  fs.writeFileSync(stagingPath, gz);
  return stagingPath;
}
