import type { EaseDirection, FlowCurveSpec } from "./types";

export interface FlowPresetDef {
  id: string;
  name: string;
  category: "basic" | "smooth" | "dynamic" | "special";
  kind: "linear" | "bezier" | "hold" | "bounce" | "elastic";
  /** Supports In / Out / In-Out direction switching */
  directional: boolean;
  /** Cubic-bezier control points [x1, y1, x2, y2] per direction (for kind === "bezier") */
  curves?: Record<EaseDirection, [number, number, number, number]>;
}

export const FLOW_PRESETS: FlowPresetDef[] = [
  {
    id: "easy-ease",
    name: "Easy Ease",
    category: "basic",
    kind: "bezier",
    directional: true,
    curves: {
      inout: [0.33, 0.0, 0.67, 1.0],
      in: [0.33, 0.0, 1.0, 1.0],
      out: [0.0, 0.0, 0.67, 1.0],
    },
  },
  {
    id: "smooth",
    name: "Smooth",
    category: "basic",
    kind: "bezier",
    directional: true,
    curves: {
      inout: [0.42, 0.0, 0.58, 1.0],
      in: [0.42, 0.0, 1.0, 1.0],
      out: [0.0, 0.0, 0.58, 1.0],
    },
  },
  {
    id: "linear",
    name: "Linear",
    category: "basic",
    kind: "linear",
    directional: false,
    curves: {
      inout: [0.25, 0.25, 0.75, 0.75],
      in: [0.25, 0.25, 0.75, 0.75],
      out: [0.25, 0.25, 0.75, 0.75],
    },
  },
  {
    id: "hold",
    name: "Hold",
    category: "basic",
    kind: "hold",
    directional: false,
  },
  {
    id: "sine",
    name: "Sine",
    category: "smooth",
    kind: "bezier",
    directional: true,
    curves: {
      inout: [0.37, 0.0, 0.63, 1.0],
      in: [0.12, 0.0, 0.39, 0.0],
      out: [0.61, 1.0, 0.88, 1.0],
    },
  },
  {
    id: "quad",
    name: "Quad",
    category: "smooth",
    kind: "bezier",
    directional: true,
    curves: {
      inout: [0.45, 0.0, 0.55, 1.0],
      in: [0.11, 0.0, 0.5, 0.0],
      out: [0.5, 1.0, 0.89, 1.0],
    },
  },
  {
    id: "cubic",
    name: "Cubic",
    category: "smooth",
    kind: "bezier",
    directional: true,
    curves: {
      inout: [0.65, 0.0, 0.35, 1.0],
      in: [0.32, 0.0, 0.67, 0.0],
      out: [0.33, 1.0, 0.68, 1.0],
    },
  },
  {
    id: "quart",
    name: "Quart",
    category: "smooth",
    kind: "bezier",
    directional: true,
    curves: {
      inout: [0.76, 0.0, 0.24, 1.0],
      in: [0.5, 0.0, 0.75, 0.0],
      out: [0.25, 1.0, 0.5, 1.0],
    },
  },
  {
    id: "quint",
    name: "Quint",
    category: "dynamic",
    kind: "bezier",
    directional: true,
    curves: {
      inout: [0.83, 0.0, 0.17, 1.0],
      in: [0.64, 0.0, 0.78, 0.0],
      out: [0.22, 1.0, 0.36, 1.0],
    },
  },
  {
    id: "expo",
    name: "Expo",
    category: "dynamic",
    kind: "bezier",
    directional: true,
    curves: {
      inout: [0.87, 0.0, 0.13, 1.0],
      in: [0.7, 0.0, 0.84, 0.0],
      out: [0.16, 1.0, 0.3, 1.0],
    },
  },
  {
    id: "circ",
    name: "Circ",
    category: "dynamic",
    kind: "bezier",
    directional: true,
    curves: {
      inout: [0.85, 0.0, 0.15, 1.0],
      in: [0.55, 0.0, 1.0, 0.45],
      out: [0.0, 0.55, 0.45, 1.0],
    },
  },
  {
    id: "snappy-whip",
    name: "Whip Snap",
    category: "dynamic",
    kind: "bezier",
    directional: true,
    curves: {
      inout: [0.78, 0.0, 0.18, 1.0],
      in: [0.72, 0.0, 0.92, 0.15],
      out: [0.12, 0.9, 0.22, 1.0],
    },
  },
  {
    id: "back",
    name: "Overshoot",
    category: "special",
    kind: "bezier",
    directional: true,
    curves: {
      inout: [0.68, -0.45, 0.32, 1.45],
      in: [0.36, 0.0, 0.66, -0.45],
      out: [0.34, 1.45, 0.64, 1.0],
    },
  },
  {
    id: "bounce",
    name: "Bounce",
    category: "special",
    kind: "bounce",
    directional: true,
  },
  {
    id: "elastic",
    name: "Elastic",
    category: "special",
    kind: "elastic",
    directional: true,
  },
];

export function resolveFlowPresetCurve(presetId: string, direction: EaseDirection): FlowCurveSpec {
  const def = FLOW_PRESETS.find((p) => p.id === presetId) ?? FLOW_PRESETS[0];
  const dirLabel = direction === "in" ? "In" : direction === "out" ? "Out" : "In & Out";
  const label = def.directional ? `${def.name} (${dirLabel})` : def.name;
  if (def.kind === "linear") {
    return { kind: "linear", x1: 0, y1: 0, x2: 1, y2: 1, direction, label };
  }
  if (def.kind === "hold") {
    return { kind: "hold", x1: 0, y1: 0, x2: 1, y2: 1, direction, label };
  }
  if (def.kind === "bounce" || def.kind === "elastic") {
    return { kind: def.kind, x1: 0.33, y1: 0, x2: 0.67, y2: 1, direction, label };
  }
  const [x1, y1, x2, y2] = def.curves?.[direction] ?? [0.33, 0, 0.67, 1];
  return { kind: "bezier", x1, y1, x2, y2, direction, label };
}

/**
 * Evaluates normalized cubic-bezier(x1, y1, x2, y2) at time u in [0, 1]
 * using Newton-Raphson with bisection fallback (identical to CSS/AE timing curves).
 */
export function evaluateCubicBezier(u: number, x1: number, y1: number, x2: number, y2: number): number {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  const cx1 = Math.max(0, Math.min(1, x1));
  const cx2 = Math.max(0, Math.min(1, x2));

  const sampleX = (t: number) => ((1 - 3 * cx2 + 3 * cx1) * t + (3 * cx2 - 6 * cx1)) * t * t + 3 * cx1 * t;
  const sampleDX = (t: number) => (3 * (1 - 3 * cx2 + 3 * cx1) * t + 2 * (3 * cx2 - 6 * cx1)) * t + 3 * cx1;
  const sampleY = (t: number) => ((1 - 3 * y2 + 3 * y1) * t + (3 * y2 - 6 * y1)) * t * t + 3 * y1 * t;

  let t = u;
  for (let i = 0; i < 6; i++) {
    const err = sampleX(t) - u;
    if (Math.abs(err) < 1e-6) break;
    const d = sampleDX(t);
    if (Math.abs(d) < 1e-6) break;
    t = Math.max(0, Math.min(1, t - err / d));
  }
  if (Math.abs(sampleX(t) - u) > 1e-5) {
    let lo = 0;
    let hi = 1;
    t = u;
    for (let i = 0; i < 16; i++) {
      const xm = sampleX(t);
      if (Math.abs(xm - u) < 1e-6) break;
      if (xm < u) lo = t;
      else hi = t;
      t = (lo + hi) * 0.5;
    }
  }
  return sampleY(t);
}

function easeOutBounce(x: number): number {
  const n1 = 7.5625;
  const d1 = 2.75;
  if (x < 1 / d1) {
    return n1 * x * x;
  } else if (x < 2 / d1) {
    const t = x - 1.5 / d1;
    return n1 * t * t + 0.75;
  } else if (x < 2.5 / d1) {
    const t = x - 2.25 / d1;
    return n1 * t * t + 0.9375;
  } else {
    const t = x - 2.625 / d1;
    return n1 * t * t + 0.984375;
  }
}

function easeOutElastic(x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const c4 = (2 * Math.PI) / 3;
  return Math.pow(2, -10 * x) * Math.sin((x * 10 - 0.75) * c4) + 1;
}

export function evaluateFlowCurve(curve: FlowCurveSpec, u: number): number {
  const t = Math.max(0, Math.min(1, u));
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  if (curve.kind === "linear") return t;
  if (curve.kind === "hold") return 0;
  if (curve.kind === "bezier") {
    return evaluateCubicBezier(t, curve.x1, curve.y1, curve.x2, curve.y2);
  }
  const dir = curve.direction ?? "out";
  if (curve.kind === "bounce") {
    if (dir === "in") return 1 - easeOutBounce(1 - t);
    if (dir === "inout") {
      return t < 0.5 ? (1 - easeOutBounce(1 - 2 * t)) / 2 : (1 + easeOutBounce(2 * t - 1)) / 2;
    }
    return easeOutBounce(t);
  }
  // Elastic
  if (dir === "in") return 1 - easeOutElastic(1 - t);
  if (dir === "inout") {
    return t < 0.5 ? (1 - easeOutElastic(1 - 2 * t)) / 2 : (1 + easeOutElastic(2 * t - 1)) / 2;
  }
  return easeOutElastic(t);
}

/**
 * Converts normalized cubic-bezier(x1, y1, x2, y2) into exact Adobe Premiere Pro
 * Bezier keyframe handles (outSlope, outInfluence on K0; inSlope, inInfluence on K1).
 */
export function bezierToPremiereHandles(params: {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  dtSec: number;
  dv: number;
}): {
  outSlope: number;
  outInfluence: number;
  inSlope: number;
  inInfluence: number;
} {
  const { dtSec, dv } = params;
  if (!Number.isFinite(dtSec) || dtSec <= 1e-9 || !Number.isFinite(dv) || Math.abs(dv) <= 1e-9) {
    return {
      outSlope: 0,
      outInfluence: 1 / 6,
      inSlope: 0,
      inInfluence: 1 / 6,
    };
  }
  const outInfluence = Math.max(0.01, Math.min(0.99, params.x1));
  const inInfluence = Math.max(0.01, Math.min(0.99, 1 - params.x2));
  const outSlope = (params.y1 * dv) / (outInfluence * dtSec);
  const inSlope = ((1 - params.y2) * dv) / (inInfluence * dtSec);
  return {
    outSlope: Number.isFinite(outSlope) ? outSlope : 0,
    outInfluence,
    inSlope: Number.isFinite(inSlope) ? inSlope : 0,
    inInfluence,
  };
}

/** Generates an SVG polyline/path string for previewing any FlowCurveSpec inside [padX..w-padX, padY..h-padY]. */
export function buildFlowCurveSvgPath(
  curve: FlowCurveSpec,
  width: number,
  height: number,
  padX = 12,
  padY = 22,
  steps = 40
): string {
  const innerW = Math.max(10, width - padX * 2);
  const innerH = Math.max(10, height - padY * 2);
  const mapX = (x: number) => padX + x * innerW;
  const mapY = (y: number) => padY + (1 - y) * innerH;

  if (curve.kind === "hold") {
    return `M ${mapX(0).toFixed(1)} ${mapY(0).toFixed(1)} L ${mapX(1).toFixed(1)} ${mapY(0).toFixed(1)} L ${mapX(1).toFixed(1)} ${mapY(1).toFixed(1)}`;
  }
  if (curve.kind === "bezier") {
    return (
      `M ${mapX(0).toFixed(1)} ${mapY(0).toFixed(1)} ` +
      `C ${mapX(curve.x1).toFixed(1)} ${mapY(curve.y1).toFixed(1)}, ` +
      `${mapX(curve.x2).toFixed(1)} ${mapY(curve.y2).toFixed(1)}, ` +
      `${mapX(1).toFixed(1)} ${mapY(1).toFixed(1)}`
    );
  }
  const pts: string[] = [];
  for (let i = 0; i <= steps; i++) {
    const u = i / steps;
    const y = evaluateFlowCurve(curve, u);
    pts.push(`${i === 0 ? "M" : "L"} ${mapX(u).toFixed(1)} ${mapY(y).toFixed(1)}`);
  }
  return pts.join(" ");
}
