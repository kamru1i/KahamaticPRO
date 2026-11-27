/* KahamaticPRO - Pure ES3 Strict ASCII ExtendScript Host (Adobe Premiere Pro) */
if (typeof $._Kahamatic === "undefined") {
  $._Kahamatic = {};
}

(function (ns) {
  function kmJsonStr(s) {
    if (s === null || s === undefined) return "null";
    var str = String(s);
    var out = '"';
    for (var i = 0; i < str.length; i++) {
      var c = str.charAt(i);
      var code = str.charCodeAt(i);
      if (c === '"') out += '\\"';
      else if (c === '\\') out += '\\\\';
      else if (c === '\b') out += '\\b';
      else if (c === '\f') out += '\\f';
      else if (c === '\n') out += '\\n';
      else if (c === '\r') out += '\\r';
      else if (c === '\t') out += '\\t';
      else if (code < 32 || code > 126) {
        var hex = code.toString(16);
        while (hex.length < 4) hex = "0" + hex;
        out += "\\u" + hex;
      } else {
        out += c;
      }
    }
    return out + '"';
  }

  function kmJsonVal(v) {
    if (v === null || v === undefined) return "null";
    var t = typeof v;
    if (t === "boolean") return v ? "true" : "false";
    if (t === "number") return isFinite(v) ? String(v) : "null";
    if (t === "string") return kmJsonStr(v);
    if (v instanceof Array) {
      var arr = [];
      for (var i = 0; i < v.length; i++) arr.push(kmJsonVal(v[i]));
      return "[" + arr.join(",") + "]";
    }
    var parts = [];
    for (var k in v) {
      if (v.hasOwnProperty(k) && v[k] !== undefined && typeof v[k] !== "function") {
        parts.push(kmJsonStr(k) + ":" + kmJsonVal(v[k]));
      }
    }
    return "{" + parts.join(",") + "}";
  }

  function kmParseJson(str) {
    var text = String(str || "");
    var len = text.length;
    var at = 0;

    function skipWs() {
      while (at < len) {
        var ch = text.charAt(at);
        if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
          at++;
        } else {
          break;
        }
      }
    }

    function parseString() {
      var out = "";
      at++; // skip opening quote
      while (at < len) {
        var ch = text.charAt(at++);
        if (ch === '"') return out;
        if (ch === "\\") {
          if (at >= len) throw new Error("Unterminated escape in JSON string");
          var esc = text.charAt(at++);
          if (esc === '"' || esc === "\\" || esc === "/") out += esc;
          else if (esc === "b") out += "\b";
          else if (esc === "f") out += "\f";
          else if (esc === "n") out += "\n";
          else if (esc === "r") out += "\r";
          else if (esc === "t") out += "\t";
          else if (esc === "u") {
            var hex = text.substring(at, at + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error("Invalid \\u escape in JSON");
            out += String.fromCharCode(parseInt(hex, 16));
            at += 4;
          } else {
            out += esc;
          }
        } else {
          out += ch;
        }
      }
      throw new Error("Unterminated JSON string");
    }

    function parseNumber() {
      var start = at;
      if (text.charAt(at) === "-") at++;
      while (at < len && text.charAt(at) >= "0" && text.charAt(at) <= "9") at++;
      if (at < len && text.charAt(at) === ".") {
        at++;
        while (at < len && text.charAt(at) >= "0" && text.charAt(at) <= "9") at++;
      }
      if (at < len && (text.charAt(at) === "e" || text.charAt(at) === "E")) {
        at++;
        if (at < len && (text.charAt(at) === "+" || text.charAt(at) === "-")) at++;
        while (at < len && text.charAt(at) >= "0" && text.charAt(at) <= "9") at++;
      }
      var num = Number(text.substring(start, at));
      if (!isFinite(num)) throw new Error("Invalid JSON number at " + start);
      return num;
    }

    function parseArray() {
      var arr = [];
      at++; // skip [
      skipWs();
      if (at < len && text.charAt(at) === "]") {
        at++;
        return arr;
      }
      while (at < len) {
        arr.push(parseValue());
        skipWs();
        if (at < len && text.charAt(at) === ",") {
          at++;
          continue;
        }
        if (at < len && text.charAt(at) === "]") {
          at++;
          return arr;
        }
        throw new Error("Expected ',' or ']' in JSON array at " + at);
      }
      throw new Error("Unterminated JSON array");
    }

    function parseObject() {
      var obj = {};
      at++; // skip {
      skipWs();
      if (at < len && text.charAt(at) === "}") {
        at++;
        return obj;
      }
      while (at < len) {
        skipWs();
        if (text.charAt(at) !== '"') throw new Error("Expected string key in JSON object at " + at);
        var key = parseString();
        skipWs();
        if (text.charAt(at) !== ":") throw new Error("Expected ':' after JSON key at " + at);
        at++;
        obj[key] = parseValue();
        skipWs();
        if (at < len && text.charAt(at) === ",") {
          at++;
          continue;
        }
        if (at < len && text.charAt(at) === "}") {
          at++;
          return obj;
        }
        throw new Error("Expected ',' or '}' in JSON object at " + at);
      }
      throw new Error("Unterminated JSON object");
    }

    function parseValue() {
      skipWs();
      if (at >= len) throw new Error("Unexpected end of JSON input");
      var ch = text.charAt(at);
      if (ch === "{") return parseObject();
      if (ch === "[") return parseArray();
      if (ch === '"') return parseString();
      if (ch === "-" || (ch >= "0" && ch <= "9")) return parseNumber();
      if (text.substring(at, at + 4) === "true") {
        at += 4;
        return true;
      }
      if (text.substring(at, at + 5) === "false") {
        at += 5;
        return false;
      }
      if (text.substring(at, at + 4) === "null") {
        at += 4;
        return null;
      }
      throw new Error("Unexpected JSON token '" + ch + "' at " + at);
    }

    if (typeof JSON !== "undefined" && typeof JSON.parse === "function") {
      return JSON.parse(text);
    }
    var val = parseValue();
    skipWs();
    if (at !== len) {
      throw new Error("Trailing characters in JSON at " + at);
    }
    return val;
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function frameToTc(frame, fps, isDropFrame) {
    var f = Math.max(0, Math.round(frame));
    var sep = ":";
    if (isDropFrame && (fps === 30 || fps === 60)) {
      sep = ";";
      var dropFrames = fps === 60 ? 4 : 2;
      var framesPerHour = fps * 3600 - dropFrames * 54;
      var framesPer24Hours = framesPerHour * 24;
      var framesPer10Min = fps * 600 - dropFrames * 9;
      var framesPerMin = fps * 60 - dropFrames;

      f = f % framesPer24Hours;
      var d = Math.floor(f / framesPer10Min);
      var m = f % framesPer10Min;
      if (m > dropFrames) {
        f = f + dropFrames * 9 * d + dropFrames * Math.floor((m - dropFrames) / framesPerMin);
      } else {
        f = f + dropFrames * 9 * d;
      }
      var ffD = f % fps;
      var ssD = Math.floor(f / fps) % 60;
      var mmD = Math.floor(f / (fps * 60)) % 60;
      var hhD = Math.floor(f / (fps * 3600));
      return pad2(hhD) + ":" + pad2(mmD) + ":" + pad2(ssD) + sep + pad2(ffD);
    }
    var ff = f % fps;
    var sTot = Math.floor(f / fps);
    var ss = sTot % 60;
    var mTot = Math.floor(sTot / 60);
    var mm = mTot % 60;
    var hh = Math.floor(mTot / 60);
    return pad2(hh) + ":" + pad2(mm) + ":" + pad2(ss) + sep + pad2(ff);
  }

  function maxTicksStr(aStr, bStr) {
    var a = String(aStr || "0").replace(/[^0-9]/g, "") || "0";
    var b = String(bStr || "0").replace(/[^0-9]/g, "") || "0";
    if (a.length !== b.length) return a.length > b.length ? a : b;
    return a >= b ? a : b;
  }

  function parentDirOf(filePath) {
    var s = String(filePath);
    var idx = s.lastIndexOf("/");
    if (idx < 0) idx = s.lastIndexOf("\\");
    return idx >= 0 ? s.substring(0, idx) : s;
  }

  function findProjectByPath(targetPath) {
    for (var i = 0; i < app.projects.numProjects; i++) {
      if (String(app.projects[i].path) === String(targetPath)) {
        return app.projects[i];
      }
    }
    return null;
  }

  function findSequenceById(proj, seqId) {
    for (var i = 0; i < proj.sequences.numSequences; i++) {
      if (String(proj.sequences[i].sequenceID) === String(seqId)) {
        return proj.sequences[i];
      }
    }
    return null;
  }

  function countOfflineClips(seq) {
    var off = 0;
    var vt, k, c;
    for (var t = 0; t < seq.videoTracks.numTracks; t++) {
      vt = seq.videoTracks[t];
      for (k = 0; k < vt.clips.numItems; k++) {
        c = vt.clips[k];
        if (c.projectItem && c.projectItem.isOffline && c.projectItem.isOffline()) {
          off++;
        }
      }
    }
    for (var a = 0; a < seq.audioTracks.numTracks; a++) {
      vt = seq.audioTracks[a];
      for (k = 0; k < vt.clips.numItems; k++) {
        c = vt.clips[k];
        if (c.projectItem && c.projectItem.isOffline && c.projectItem.isOffline()) {
          off++;
        }
      }
    }
    return off;
  }

  ns.getProjectContext = function (lightweight) {
    try {
      var proj = app.project;
      if (!proj || !proj.path) {
        return kmJsonVal({ ok: false, error: "No saved Premiere Pro project is active." });
      }
      var seq = proj.activeSequence;
      if (!seq) {
        return kmJsonVal({ ok: false, error: "No active sequence in current project." });
      }

      var ticksPerSec = 254016000000;
      var frameTicks = parseInt(String(seq.timebase), 10);
      if (!frameTicks || frameTicks <= 0) frameTicks = 8467200000;
      var fpsExact = ticksPerSec / frameTicks;
      var fps = Math.round(fpsExact);
      if (fps <= 0) {
        fps = 30;
        fpsExact = 30;
      }

      var isDropFrame = false;
      try {
        if (seq.getSettings) {
          var sSettings = seq.getSettings();
          if (sSettings && (sSettings.videoDisplayFormat === 102 || sSettings.videoDisplayFormat === 104 || sSettings.videoDisplayFormat === 110)) {
            isDropFrame = true;
          }
        }
      } catch (ignoreDfErr) {}

      var inTimeObj = seq.getInPointAsTime ? seq.getInPointAsTime() : null;
      var outTimeObj = seq.getOutPointAsTime ? seq.getOutPointAsTime() : null;
      var inSecVal = inTimeObj ? Number(inTimeObj.seconds) : parseFloat(String(seq.getInPoint()));
      var outSecVal = outTimeObj ? Number(outTimeObj.seconds) : parseFloat(String(seq.getOutPoint()));
      var hasIO = isFinite(inSecVal) && isFinite(outSecVal) && inSecVal >= 0 && outSecVal > inSecVal;

      var inTicks = hasIO ? (inTimeObj ? String(inTimeObj.ticks) : String(Math.round(inSecVal * ticksPerSec))) : null;
      var outTicks = hasIO ? (outTimeObj ? String(outTimeObj.ticks) : String(Math.round(outSecVal * ticksPerSec))) : null;
      var inSecNum = hasIO ? inSecVal : null;
      var outSecNum = hasIO ? outSecVal : null;

      var pos = seq.getPlayerPosition();
      var playheadTicks = pos ? String(pos.ticks) : "0";
      var playheadSec = pos ? Number(pos.seconds) : 0;

      var v1 = seq.videoTracks.numTracks > 0 ? seq.videoTracks[0] : null;
      var v1ClipCount = v1 ? Number(v1.clips.numItems) : 0;
      var v1Clips = [];
      var v1Transitions = [];
      var seqEndTicks = String(seq.end || "0");

      if (v1) {
        if (v1.clips.numItems > 0) {
          seqEndTicks = maxTicksStr(seqEndTicks, String(v1.clips[v1.clips.numItems - 1].end.ticks));
        }
        if (!lightweight) {
          for (var i = 0; i < v1.clips.numItems; i++) {
            var c = v1.clips[i];
            var mp = "";
            if (c.projectItem && c.projectItem.getMediaPath) {
              mp = String(c.projectItem.getMediaPath() || "");
            }
            v1Clips.push({
              idx: i,
              name: String(c.name || ""),
              mediaPath: mp,
              startTicks: String(c.start.ticks),
              endTicks: String(c.end.ticks),
              inTicks: String(c.inPoint.ticks),
              outTicks: String(c.outPoint.ticks),
              startSec: Number(c.start.seconds),
              endSec: Number(c.end.seconds),
              inSec: Number(c.inPoint.seconds),
              outSec: Number(c.outPoint.seconds)
            });
          }
          try {
            if (v1.transitions) {
              for (var ti = 0; ti < v1.transitions.numItems; ti++) {
                var tr = v1.transitions[ti];
                if (tr && tr.start && tr.end) {
                  v1Transitions.push({
                    startTicks: Number(tr.start.ticks),
                    endTicks: Number(tr.end.ticks),
                    name: String(tr.name || "")
                  });
                }
              }
            }
          } catch (ignoreTransErr) {}
        }
      }

      var activeAnchor = null;
      if (v1 && v1.clips.numItems > 0) {
        try {
          var probeSec = playheadSec;
          var anchorClip = null;
          for (var ai = 0; ai < v1.clips.numItems; ai++) {
            var acItem = v1.clips[ai];
            if (probeSec >= acItem.start.seconds - 0.001 && probeSec <= acItem.end.seconds + 0.001) {
              anchorClip = acItem;
              break;
            }
          }
          if (!anchorClip && hasIO) {
            for (var bi = 0; bi < v1.clips.numItems; bi++) {
              var bcItem = v1.clips[bi];
              if (inSecNum >= bcItem.start.seconds - 0.001 && inSecNum <= bcItem.end.seconds + 0.001) {
                anchorClip = bcItem;
                break;
              }
            }
          }
          if (!anchorClip) anchorClip = v1.clips[0];
          if (anchorClip && anchorClip.components) {
            for (var ci = 0; ci < anchorClip.components.numItems; ci++) {
              var mComp = anchorClip.components[ci];
              if (String(mComp.matchName || "") === "AE.ADBE Motion" && mComp.properties) {
                var posVal = null;
                var ancVal = null;
                var scVal = 100;
                var baseScVal = 100;
                var scTv = false;
                var clipLocalSec = Number(anchorClip.inPoint.seconds) + Math.max(0, playheadSec - Number(anchorClip.start.seconds));
                for (var pi = 0; pi < mComp.properties.numItems; pi++) {
                  var prop = mComp.properties[pi];
                  var pName = String(prop.displayName || "").toLowerCase();
                  if (pi === 0 || pName === "position") {
                    posVal = prop.getValue();
                  } else if (pi === 1 || pName === "scale") {
                    scTv = Boolean(prop.isTimeVarying && prop.isTimeVarying());
                    var rawSc = Number(prop.getValue());
                    scVal = isFinite(rawSc) && rawSc > 0 ? rawSc : 100;
                    baseScVal = scVal;
                    if (scTv) {
                      try {
                        if (prop.getValueAtTime) {
                          var phT = new Time();
                          phT.seconds = clipLocalSec;
                          var phSc = Number(prop.getValueAtTime(phT));
                          if (isFinite(phSc) && phSc > 0) scVal = phSc;
                          var inT = new Time();
                          inT.seconds = Number(anchorClip.inPoint.seconds);
                          var inSc = Number(prop.getValueAtTime(inT));
                          if (isFinite(inSc) && inSc > 0) baseScVal = inSc;
                        }
                        if (prop.getKeys && prop.getValueAtKey) {
                          var ks = prop.getKeys();
                          if (ks && ks.length > 0) {
                            var k0Sc = Number(prop.getValueAtKey(ks[0]));
                            if (isFinite(k0Sc) && k0Sc > 0 && k0Sc < baseScVal) {
                              baseScVal = k0Sc;
                            }
                          }
                        }
                      } catch (ignoreScTvErr) {}
                    }
                  } else if (pi === 5 || pName === "anchor point") {
                    ancVal = prop.getValue();
                  }
                }
                if (ancVal && ancVal.length >= 2) {
                  var ax = Number(ancVal[0]);
                  var ay = Number(ancVal[1]);
                  if (isFinite(ax) && isFinite(ay)) {
                    var sBaseNorm = (isFinite(baseScVal) && baseScVal > 1) ? (baseScVal / 100.0) : 1.0;
                    var pxNum = (posVal && posVal.length >= 2 && isFinite(Number(posVal[0]))) ? Number(posVal[0]) : ax;
                    var pyNum = (posVal && posVal.length >= 2 && isFinite(Number(posVal[1]))) ? Number(posVal[1]) : ay;
                    var vpX = !scTv ? pxNum : Math.max(0, Math.min(1, ax));
                    var vpY = !scTv ? pyNum : Math.max(0, Math.min(1, ay));
                    if (scTv && mComp.properties[0] && mComp.properties[0].getKeys && mComp.properties[0].getValueAtKey) {
                      try {
                        var pKeys0 = mComp.properties[0].getKeys();
                        if (pKeys0 && pKeys0.length > 0) {
                          var k0Pos = mComp.properties[0].getValueAtKey(pKeys0[0]);
                          if (k0Pos && k0Pos.length >= 2 && isFinite(Number(k0Pos[0])) && isFinite(Number(k0Pos[1]))) {
                            var k0x = Number(k0Pos[0]);
                            var k0y = Number(k0Pos[1]);
                            // If keyframe[0] was anchor-shifted with ax/ay, k0Pos equals the exact viewport target
                            if (Math.abs(k0x - 0.5) > 0.005 || Math.abs(k0y - 0.5) > 0.005 || (Math.abs(ax - 0.5) < 0.005 && Math.abs(ay - 0.5) < 0.005)) {
                              vpX = Math.max(0, Math.min(1, k0x));
                              vpY = Math.max(0, Math.min(1, k0y));
                            } else {
                              vpX = Math.max(0, Math.min(1, 0.5 + sBaseNorm * (ax - 0.5)));
                              vpY = Math.max(0, Math.min(1, 0.5 + sBaseNorm * (ay - 0.5)));
                            }
                          }
                        }
                      } catch (ignoreVpErr) {}
                    }
                    activeAnchor = {
                      x: vpX,
                      y: vpY,
                      posX: pxNum,
                      posY: pyNum,
                      scale: isFinite(scVal) ? scVal : 100,
                      baseScale: isFinite(baseScVal) ? baseScVal : (isFinite(scVal) ? scVal : 100),
                      isTimeVarying: scTv
                    };
                  }
                }
                break;
              }
            }
          }
        } catch (ignoreAnchorErr) {}
      }

      return kmJsonVal({
        ok: true,
        projectPath: String(proj.path),
        projectName: String(proj.name),
        projectDir: parentDirOf(proj.path),
        sequenceId: String(seq.sequenceID),
        sequenceName: String(seq.name),
        frameWidth: Number(seq.frameSizeHorizontal) || 1920,
        frameHeight: Number(seq.frameSizeVertical) || 1080,
        fps: fps,
        fpsExact: fpsExact,
        isDropFrame: isDropFrame,
        frameTicks: String(frameTicks),
        seqEndTicks: seqEndTicks,
        inTicks: inTicks,
        outTicks: outTicks,
        inSec: inSecNum,
        outSec: outSecNum,
        playheadTicks: playheadTicks,
        playheadSec: playheadSec,
        videoTrackCount: Number(seq.videoTracks.numTracks),
        audioTrackCount: Number(seq.audioTracks.numTracks),
        v1ClipCount: v1ClipCount,
        v1Clips: v1Clips,
        v1Transitions: v1Transitions,
        activeAnchor: activeAnchor
      });
    } catch (e) {
      return kmJsonVal({ ok: false, error: e.toString() });
    }
  };

  ns.saveCurrentProject = function (expectedPath) {
    try {
      var proj = expectedPath ? findProjectByPath(expectedPath) : app.project;
      if (!proj) return "ERROR: Target project is not open.";
      proj.save();
      return kmJsonVal({ ok: true, path: String(proj.path) });
    } catch (e) {
      return "ERROR: saveCurrentProject failed: " + e.toString();
    }
  };

  ns.setPlayheadTicks = function (ticksStr, seqId) {
    try {
      var proj = app.project;
      if (!proj) return "ERROR: No active project.";
      var seq = seqId ? findSequenceById(proj, seqId) : proj.activeSequence;
      if (!seq) return "ERROR: Target sequence not found.";
      seq.setPlayerPosition(String(ticksStr));
      return kmJsonVal({ ok: true, playheadTicks: String(ticksStr) });
    } catch (e) {
      return "ERROR: setPlayheadTicks failed: " + e.toString();
    }
  };

  ns.clearSequenceInOut = function (seqId) {
    try {
      var proj = app.project;
      if (!proj) return "ERROR: No active project.";
      var seq = seqId ? findSequenceById(proj, seqId) : proj.activeSequence;
      if (!seq) return "ERROR: Target sequence not found.";

      try {
        if (seq.projectItem) {
          if (seq.projectItem.clearInPoint) seq.projectItem.clearInPoint();
          if (seq.projectItem.clearOutPoint) seq.projectItem.clearOutPoint();
        }
      } catch (ignoreProjClearErr) {}

      try {
        var inAfter = parseFloat(String(seq.getInPoint()));
        var outAfter = parseFloat(String(seq.getOutPoint()));
        if (isFinite(inAfter) && inAfter >= 0) {
          seq.setInPoint(-400000);
        }
        if (isFinite(outAfter) && outAfter >= 0) {
          seq.setOutPoint(-400000);
        }
      } catch (ignoreSentinelErr) {}

      return kmJsonVal({
        ok: true,
        inPoint: String(seq.getInPoint()),
        outPoint: String(seq.getOutPoint())
      });
    } catch (e) {
      return "ERROR: clearSequenceInOut failed: " + e.toString();
    }
  };

  ns.setClipAnchorPoint = function (vpX, vpY, seqId) {
    try {
      var proj = app.project;
      if (!proj) return "ERROR: No active project.";
      var seq = seqId ? findSequenceById(proj, seqId) : proj.activeSequence;
      if (!seq) return "ERROR: Target sequence not found.";
      var v1 = seq.videoTracks.numTracks > 0 ? seq.videoTracks[0] : null;
      if (!v1 || v1.clips.numItems === 0) {
        return kmJsonVal({ ok: true, synced: false, reason: "no_clip" });
      }

      var pos = seq.getPlayerPosition();
      var phSec = pos ? Number(pos.seconds) : 0;
      var targetClip = null;
      for (var i = 0; i < v1.clips.numItems; i++) {
        var item = v1.clips[i];
        if (phSec >= item.start.seconds - 0.001 && phSec <= item.end.seconds + 0.001) {
          targetClip = item;
          break;
        }
      }
      if (!targetClip) targetClip = v1.clips[0];
      if (!targetClip || !targetClip.components) {
        return kmJsonVal({ ok: true, synced: false, reason: "no_motion" });
      }

      var mot = null;
      for (var ci = 0; ci < targetClip.components.numItems; ci++) {
        if (String(targetClip.components[ci].matchName || "") === "AE.ADBE Motion") {
          mot = targetClip.components[ci];
          break;
        }
      }
      if (!mot || !mot.properties) {
        return kmJsonVal({ ok: true, synced: false, reason: "no_motion" });
      }

      var pPos = null;
      var pScale = null;
      var pAnc = null;
      for (var pi = 0; pi < mot.properties.numItems; pi++) {
        var pr = mot.properties[pi];
        var nm = String(pr.displayName || "").toLowerCase();
        if (pi === 0 || nm === "position") pPos = pr;
        else if (pi === 1 || nm === "scale") pScale = pr;
        else if (pi === 5 || nm === "anchor point") pAnc = pr;
      }
      if (!pPos || !pScale || !pAnc) {
        return kmJsonVal({ ok: true, synced: false, reason: "missing_props" });
      }

      var posTv = Boolean(pPos.isTimeVarying && pPos.isTimeVarying());
      var scTv = Boolean(pScale.isTimeVarying && pScale.isTimeVarying());
      var ancTv = Boolean(pAnc.isTimeVarying && pAnc.isTimeVarying());
      if (ancTv) {
        return kmJsonVal({ ok: true, synced: false, reason: "anchor_keyframed" });
      }

      var oldAnc = pAnc.getValue();
      var oldAx = (oldAnc && oldAnc.length >= 2 && isFinite(Number(oldAnc[0]))) ? Number(oldAnc[0]) : 0.5;
      var oldAy = (oldAnc && oldAnc.length >= 2 && isFinite(Number(oldAnc[1]))) ? Number(oldAnc[1]) : 0.5;

      var targetVpX = Math.max(0, Math.min(1, Number(vpX)));
      var targetVpY = Math.max(0, Math.min(1, Number(vpY)));
      if (!isFinite(targetVpX)) targetVpX = 0.5;
      if (!isFinite(targetVpY)) targetVpY = 0.5;

      var posKeys = (posTv && pPos.getKeys) ? pPos.getKeys() : null;
      var hasPosKeys = Boolean(posTv && posKeys && posKeys.length > 0 && pPos.getValueAtKey && pPos.setValueAtKey);

      var sBase = 1.0;
      var refPx = 0.5;
      var refPy = 0.5;

      if (hasPosKeys) {
        var k0 = posKeys[0];
        var p0 = pPos.getValueAtKey(k0);
        if (p0 && p0.length >= 2 && isFinite(Number(p0[0])) && isFinite(Number(p0[1]))) {
          refPx = Number(p0[0]);
          refPy = Number(p0[1]);
        }
        var sc0 = (scTv && pScale.getValueAtTime) ? Number(pScale.getValueAtTime(k0)) : Number(pScale.getValue());
        sBase = (isFinite(sc0) && sc0 > 1) ? (sc0 / 100.0) : 1.0;
      } else {
        var oldPos = pPos.getValue();
        refPx = (oldPos && oldPos.length >= 2 && isFinite(Number(oldPos[0]))) ? Number(oldPos[0]) : 0.5;
        refPy = (oldPos && oldPos.length >= 2 && isFinite(Number(oldPos[1]))) ? Number(oldPos[1]) : 0.5;
        var rawSc = Number(pScale.getValue());
        sBase = (isFinite(rawSc) && rawSc > 1) ? (rawSc / 100.0) : 1.0;
      }

      // Exact zero-shift frame-preserving anchor relocation across static or keyframed Position!
      var canonPx = refPx + sBase * (0.5 - oldAx);
      var canonPy = refPy + sBase * (0.5 - oldAy);
      var newAx = 0.5 + (targetVpX - canonPx) / sBase;
      var newAy = 0.5 + (targetVpY - canonPy) / sBase;
      var dx = newAx - oldAx;
      var dy = newAy - oldAy;

      if (Math.abs(dx) < 1e-5 && Math.abs(dy) < 1e-5) {
        return kmJsonVal({
          ok: true,
          synced: true,
          x: targetVpX,
          y: targetVpY,
          posX: refPx,
          posY: refPy
        });
      }

      if (hasPosKeys) {
        pAnc.setValue([newAx, newAy], false);
        for (var ki = 0; ki < posKeys.length; ki++) {
          var kt = posKeys[ki];
          var kp = pPos.getValueAtKey(kt);
          if (!kp || kp.length < 2) continue;
          var kpx = Number(kp[0]);
          var kpy = Number(kp[1]);
          var ksVal = (scTv && pScale.getValueAtTime) ? Number(pScale.getValueAtTime(kt)) : Number(pScale.getValue());
          var sK = (isFinite(ksVal) && ksVal > 1) ? (ksVal / 100.0) : sBase;
          var isLast = (ki === posKeys.length - 1);
          pPos.setValueAtKey(kt, [kpx + sK * dx, kpy + sK * dy], isLast);
        }
        return kmJsonVal({
          ok: true,
          synced: true,
          x: targetVpX,
          y: targetVpY,
          posX: refPx + sBase * dx,
          posY: refPy + sBase * dy
        });
      }

      var newPx = refPx + sBase * dx;
      var newPy = refPy + sBase * dy;
      pAnc.setValue([newAx, newAy], false);
      pPos.setValue([newPx, newPy], true);

      return kmJsonVal({
        ok: true,
        synced: true,
        x: targetVpX,
        y: targetVpY,
        posX: newPx,
        posY: newPy
      });
    } catch (e) {
      return "ERROR: setClipAnchorPoint failed: " + e.toString();
    }
  };

  ns.getSelectedVideoClips = function (seqId) {
    try {
      var proj = app.project;
      if (!proj) return "ERROR: No active project.";
      var seq = seqId ? findSequenceById(proj, seqId) : proj.activeSequence;
      if (!seq) return "ERROR: Target sequence not found.";
      var out = [];
      for (var t = 1; t < seq.videoTracks.numTracks; t++) {
        var vt = seq.videoTracks[t];
        for (var k = 0; k < vt.clips.numItems; k++) {
          var c = vt.clips[k];
          var sel = false;
          try {
            sel = Boolean(c.isSelected && c.isSelected());
          } catch (ignoreSelErr) {
            sel = false;
          }
          if (sel) {
            out.push({
              trackNum: t + 1,
              startTicks: String(c.start.ticks),
              endTicks: String(c.end.ticks),
              name: String(c.name || "")
            });
          }
        }
      }
      return kmJsonVal(out);
    } catch (e) {
      return "ERROR: getSelectedVideoClips failed: " + e.toString();
    }
  };

  ns.getSelectedClipsKeyframes = function (seqId) {
    try {
      var proj = app.project;
      if (!proj) return "ERROR: No active project.";
      var seq = seqId ? findSequenceById(proj, seqId) : proj.activeSequence;
      if (!seq) return "ERROR: Target sequence not found.";

      var pos = seq.getPlayerPosition();
      var phSec = pos ? Number(pos.seconds) : 0;
      var selectedClips = [];
      var playheadFallback = null;

      for (var t = 0; t < seq.videoTracks.numTracks; t++) {
        var vt = seq.videoTracks[t];
        for (var k = 0; k < vt.clips.numItems; k++) {
          var c = vt.clips[k];
          var isSel = false;
          try {
            isSel = Boolean(c.isSelected && c.isSelected());
          } catch (ignoreSel) {
            isSel = false;
          }
          if (isSel) {
            selectedClips.push({ trackNum: t + 1, clip: c });
          } else if (
            t === 0 &&
            !playheadFallback &&
            phSec >= c.start.seconds - 0.001 &&
            phSec <= c.end.seconds + 0.001
          ) {
            playheadFallback = { trackNum: t + 1, clip: c };
          }
        }
      }

      var usedFallback = false;
      if (selectedClips.length === 0 && playheadFallback) {
        selectedClips.push(playheadFallback);
        usedFallback = true;
      }

      var outClips = [];
      for (var si = 0; si < selectedClips.length; si++) {
        var entry = selectedClips[si];
        var clip = entry.clip;
        var params = [];
        if (clip.components) {
          for (var ci = 0; ci < clip.components.numItems; ci++) {
            var comp = clip.components[ci];
            var matchName = String(comp.matchName || "");
            var compName = String(comp.displayName || matchName || "Effect");
            if (!comp.properties) continue;
            for (var pi = 0; pi < comp.properties.numItems; pi++) {
              var pr = comp.properties[pi];
              var isTv = false;
              var keyCount = 0;
              try {
                isTv = Boolean(pr.isTimeVarying && pr.isTimeVarying());
                if (isTv && pr.getKeys) {
                  var keys = pr.getKeys();
                  keyCount = keys ? keys.length : 0;
                }
              } catch (ignoreProp) {
                isTv = false;
              }
              if (isTv && keyCount >= 2) {
                params.push({
                  componentMatchName: matchName,
                  componentName: compName,
                  paramName: String(pr.displayName || ("Param " + pi)),
                  paramIndex: pi,
                  keyframeCount: keyCount
                });
              }
            }
          }
        }
        outClips.push({
          trackNum: entry.trackNum,
          startTicks: String(clip.start.ticks),
          endTicks: String(clip.end.ticks),
          name: String(clip.name || ""),
          params: params
        });
      }

      return kmJsonVal({
        ok: true,
        usedPlayheadFallback: usedFallback,
        clips: outClips
      });
    } catch (e) {
      return "ERROR: getSelectedClipsKeyframes failed: " + e.toString();
    }
  };

  ns.exportFrameAtTicks = function (ticksStr, outBaseNoExt, seqId) {
    try {
      var proj = app.project;
      if (!proj) return "ERROR: No active project.";
      var seq = seqId ? findSequenceById(proj, seqId) : proj.activeSequence;
      if (!seq) return "ERROR: Target sequence not found.";
      proj.activeSequence = seq;
      proj.openSequence(seq.sequenceID);
      seq.setPlayerPosition(String(ticksStr));
      $.sleep(60);
      app.enableQE();
      var qeseq = qe.project.getActiveSequence();
      if (!qeseq) return "ERROR: QE active sequence unavailable.";
      var tc = qeseq.CTI.timecode;
      qeseq.exportFramePNG(tc, String(outBaseNoExt));
      $.sleep(80);
      var outPng = new File(String(outBaseNoExt) + ".png");
      if (!outPng.exists) return "ERROR: exportFramePNG did not produce PNG at " + tc;
      return kmJsonStr(String(outPng.fsName));
    } catch (e) {
      return "ERROR: exportFrameAtTicks failed: " + e.toString();
    }
  };

  ns.applyPhase1RazorAndNames = function (planJsonStr) {
    try {
      var plan = kmParseJson(planJsonStr);
      var proj = app.project;
      if (!proj) return "ERROR: No active project.";
      var seq = findSequenceById(proj, plan.sequenceId);
      if (!seq) return "ERROR: Sequence not found for Phase 1 cuts.";

      proj.activeSequence = seq;
      proj.openSequence(seq.sequenceID);
      app.enableQE();
      var qeseq = qe.project.getActiveSequence();
      if (!qeseq || String(qeseq.guid).replace(/[{}]/g, "").toLowerCase() !== String(plan.sequenceId).replace(/[{}]/g, "").toLowerCase()) {
        return "ERROR: QE sequence mismatch.";
      }

      var fps = Number(plan.fps) || 30;
      var fpsExact = Number(plan.fpsExact) || fps;
      var isDropFrame = Boolean(plan.isDropFrame);
      var qevt = qeseq.getVideoTrackAt(0);
      var qeat = seq.audioTracks.numTracks > 0 ? qeseq.getAudioTrackAt(0) : null;
      var v1 = seq.videoTracks[0];
      var a1 = seq.audioTracks.numTracks > 0 ? seq.audioTracks[0] : null;

      var existingBounds = {};
      var i;
      for (i = 0; i < v1.clips.numItems; i++) {
        existingBounds[Math.round(v1.clips[i].start.seconds * fpsExact)] = true;
        existingBounds[Math.round(v1.clips[i].end.seconds * fpsExact)] = true;
      }

      var razors = plan.razor_frames || [];
      var applied = 0;
      for (i = 0; i < razors.length; i++) {
        var f = Number(razors[i]);
        if (f > 0 && !existingBounds[f]) {
          var tc = frameToTc(f, fps, isDropFrame);
          qevt.razor(tc);
          if (qeat) qeat.razor(tc);
          existingBounds[f] = true;
          applied++;
        }
      }

      var clips = plan.clips || [];
      var renamed = 0;
      for (i = 0; i < clips.length; i++) {
        var item = clips[i];
        var midSec = (item.start_frame + item.end_frame) / (2.0 * fpsExact);
        for (var vcIdx = 0; vcIdx < v1.clips.numItems; vcIdx++) {
          var vc = v1.clips[vcIdx];
          if (midSec >= vc.start.seconds - 0.005 && midSec <= vc.end.seconds + 0.005) {
            vc.name = String(item.clip_label);
            renamed++;
            break;
          }
        }
        if (a1) {
          for (var acIdx = 0; acIdx < a1.clips.numItems; acIdx++) {
            var ac = a1.clips[acIdx];
            if (midSec >= ac.start.seconds - 0.005 && midSec <= ac.end.seconds + 0.005) {
              ac.name = String(item.clip_label);
              break;
            }
          }
        }
      }

      seq.setPlayerPosition("0");
      proj.save();
      return kmJsonVal({
        ok: true,
        razorsApplied: applied,
        clipsRenamed: renamed,
        v1Count: v1.clips.numItems,
        a1Count: a1 ? a1.clips.numItems : 0
      });
    } catch (e) {
      return "ERROR: applyPhase1RazorAndNames failed: " + e.toString();
    }
  };

  ns.hotSwapEditedProject = function (origPath, stagingPath, seqId, restorePlayheadTicks) {
    try {
      var oldProj = findProjectByPath(origPath);
      var oldSeq = oldProj ? findSequenceById(oldProj, seqId) : null;
      var baselineOffline = oldSeq ? countOfflineClips(oldSeq) : 0;

      app.openDocument(String(stagingPath), 1, 1, 1);

      var stagingProj = findProjectByPath(stagingPath);
      if (!stagingProj) {
        for (var i = 0; i < app.projects.numProjects; i++) {
          if (String(app.projects[i].path).indexOf(".kahamatic_staging_") !== -1) {
            stagingProj = app.projects[i];
            break;
          }
        }
      }
      if (!stagingProj) {
        return "ERROR: Opened staging project could not be located in app.projects.";
      }

      var newSeq = findSequenceById(stagingProj, seqId) || stagingProj.activeSequence || stagingProj.sequences[0];
      if (!newSeq) {
        stagingProj.closeDocument(0, 0);
        return "ERROR: Target sequence missing in staging project.";
      }

      stagingProj.activeSequence = newSeq;
      stagingProj.openSequence(newSeq.sequenceID);
      app.project = stagingProj;

      var newOffline = countOfflineClips(newSeq);
      if (newOffline > baselineOffline) {
        stagingProj.closeDocument(0, 0);
        if (oldProj) app.project = oldProj;
        return "ERROR: Staged XML produced newly offline clips (" + newOffline + " > " + baselineOffline + "). Aborted safely.";
      }

      if (oldProj && oldProj !== stagingProj) {
        oldProj.closeDocument(0, 0);
      }

      var savedAs = stagingProj.saveAs(String(origPath));
      if (savedAs === false && String(stagingProj.path) !== String(origPath)) {
        return "ERROR: saveAs failed onto " + origPath + " (staging file preserved)";
      }

      stagingProj.openSequence(newSeq.sequenceID);
      $.sleep(250);
      if (restorePlayheadTicks) {
        newSeq.setPlayerPosition(String(restorePlayheadTicks));
      }
      stagingProj.save();

      return kmJsonVal({
        ok: true,
        projectPath: String(stagingProj.path),
        sequenceId: String(newSeq.sequenceID),
        videoTrackCount: Number(newSeq.videoTracks.numTracks)
      });
    } catch (e) {
      return "ERROR: hotSwapEditedProject failed: " + e.toString();
    }
  };
})($._Kahamatic);
