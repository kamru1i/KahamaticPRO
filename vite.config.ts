import { defineConfig, type Plugin } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { transform as lightningTransform } from "lightningcss";

const CHROME_99_TARGET = { chrome: 99 << 16 };

function parseHexToRgb(hex: string): [number, number, number] | null {
  const h = hex.replace(/^#/, "");
  if (h.length === 3) {
    return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)];
  }
  if (h.length === 6 || h.length === 8) {
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  return null;
}

function parseColorToken(
  token: string,
  varMap: Map<string, [number, number, number]>
): [number, number, number] | null {
  const t = token.trim().toLowerCase();
  if (t === "white") return [255, 255, 255];
  if (t === "black") return [0, 0, 0];
  if (t.startsWith("#")) return parseHexToRgb(t);
  const vm = t.match(/^var\((--[a-z0-9-]+)\)$/);
  if (vm) return varMap.get(vm[1]) ?? null;
  const rm = t.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/);
  if (rm) return [Math.round(Number(rm[1])), Math.round(Number(rm[2])), Math.round(Number(rm[3]))];
  return null;
}

function findMatchingDelim(str: string, openIdx: number, openCh: string, closeCh: string): number {
  let depth = 0;
  for (let i = openIdx; i < str.length; i++) {
    if (str[i] === openCh) depth += 1;
    else if (str[i] === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelCommas(argsStr: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < argsStr.length; i++) {
    const ch = argsStr[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      out.push(argsStr.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(argsStr.slice(start).trim());
  return out;
}

function unwrapSupportsColorMix(css: string): string {
  let out = css;
  const marker = /@supports\s*\(\s*color\s*:\s*color-mix\(/gi;
  while (true) {
    marker.lastIndex = 0;
    const m = marker.exec(out);
    if (!m) break;
    const startIdx = m.index;
    const openBraceIdx = out.indexOf("{", startIdx);
    if (openBraceIdx === -1) break;
    const closeBraceIdx = findMatchingDelim(out, openBraceIdx, "{", "}");
    if (closeBraceIdx === -1) break;
    const inner = out.slice(openBraceIdx + 1, closeBraceIdx);
    const keepInner = /\bcurrentcolor\b/i.test(inner) ? "" : inner;
    out = out.slice(0, startIdx) + keepInner + out.slice(closeBraceIdx + 1);
  }
  return out;
}

function replaceAllColorMix(css: string, varMap: Map<string, [number, number, number]>): string {
  let out = "";
  let pos = 0;
  const needle = /color-mix\s*\(/gi;
  while (pos < css.length) {
    needle.lastIndex = pos;
    const m = needle.exec(css);
    if (!m) {
      out += css.slice(pos);
      break;
    }
    const callStart = m.index;
    const openParen = css.indexOf("(", callStart);
    const closeParen = findMatchingDelim(css, openParen, "(", ")");
    if (closeParen === -1) {
      out += css.slice(pos);
      break;
    }
    out += css.slice(pos, callStart);

    const inner = css.slice(openParen + 1, closeParen);
    const parts = splitTopLevelCommas(inner);
    let replaced: string | null = null;

    if (parts.length === 3) {
      const a1 = parts[1];
      const a2 = parts[2];
      const parseWeighted = (s: string) => {
        const wm = s.trim().match(/^(.+?)(?:\s+([\d.]+)%)?$/);
        const col = wm ? wm[1].trim() : s.trim();
        const pct = wm && wm[2] !== undefined ? Number(wm[2]) : undefined;
        return { col, pct, rgb: parseColorToken(col, varMap) };
      };
      const c1 = parseWeighted(a1);
      const c2 = parseWeighted(a2);

      if (c2.col.toLowerCase() === "transparent") {
        const pct = Math.max(0, Math.min(100, c1.pct ?? 50));
        if (c1.rgb) {
          replaced = `rgba(${c1.rgb[0]},${c1.rgb[1]},${c1.rgb[2]},${Number((pct / 100).toFixed(4))})`;
        } else if (/currentcolor/i.test(c1.col)) {
          replaced = `rgba(244,244,245,${Number((pct / 100).toFixed(4))})`;
        }
      } else if (c1.col.toLowerCase() === "transparent") {
        const pct = Math.max(0, Math.min(100, c2.pct ?? 50));
        if (c2.rgb) {
          replaced = `rgba(${c2.rgb[0]},${c2.rgb[1]},${c2.rgb[2]},${Number((pct / 100).toFixed(4))})`;
        }
      } else if (c1.rgb && c2.rgb) {
        const w1 = c1.pct !== undefined ? c1.pct / 100 : c2.pct !== undefined ? 1 - c2.pct / 100 : 0.5;
        const w2 = 1 - w1;
        replaced = `rgb(${Math.round(c1.rgb[0] * w1 + c2.rgb[0] * w2)},${Math.round(
          c1.rgb[1] * w1 + c2.rgb[1] * w2
        )},${Math.round(c1.rgb[2] * w1 + c2.rgb[2] * w2)})`;
      }
    }

    out += replaced ?? css.slice(callStart, closeParen + 1);
    pos = closeParen + 1;
  }
  return out;
}

function foldColorMixForChrome99(css: string): string {
  // Pass 1: Convert oklch()/oklab() into sRGB hex/rgb via lightningcss targeting Chrome 99
  const pass1 = Buffer.from(
    lightningTransform({
      filename: "style.css",
      code: Buffer.from(css, "utf8"),
      minify: false,
      targets: CHROME_99_TARGET,
    }).code
  ).toString("utf8");

  // Collect resolved CSS custom property RGB colors
  const varMap = new Map<string, [number, number, number]>();
  const varRe = /(--[a-zA-Z0-9-]+)\s*:\s*(#[0-9a-fA-F]{3,8}|rgba?\([^;{}]+\))/g;
  let vm: RegExpExecArray | null;
  while ((vm = varRe.exec(pass1)) !== null) {
    const rgb = parseColorToken(vm[2], varMap);
    if (rgb) varMap.set(vm[1].toLowerCase(), rgb);
  }

  // Pass 2: Unwrap @supports (color: color-mix(...)) { ... } and fold every color-mix(...)
  let transformed = unwrapSupportsColorMix(pass1);
  transformed = replaceAllColorMix(transformed, varMap);

  // Pass 3: Final minify + Chrome 99 validation
  return Buffer.from(
    lightningTransform({
      filename: "style.css",
      code: Buffer.from(transformed, "utf8"),
      minify: true,
      targets: CHROME_99_TARGET,
    }).code
  ).toString("utf8");
}

function cepIifeHtmlPlugin(): Plugin {
  return {
    name: "kahamatic-cep-iife-html",
    enforce: "post",
    transformIndexHtml(html) {
      return html
        .replace(/<script\s+type="module"\s+crossorigin\s+src="([^"]+)"\s*><\/script>/g, '<script defer src="$1"></script>')
        .replace(/<script\s+type="module"\s+src="([^"]+)"\s*><\/script>/g, '<script defer src="$1"></script>')
        .replace(/\s+crossorigin\b/g, "");
    },
  };
}

function cepChrome99CssPlugin(): Plugin {
  return {
    name: "kahamatic-cep-chrome99-css",
    enforce: "post",
    generateBundle(_options, bundle) {
      for (const item of Object.values(bundle)) {
        if (item.type === "asset" && item.fileName.endsWith(".css")) {
          const rawCss = typeof item.source === "string" ? item.source : Buffer.from(item.source).toString("utf8");
          item.source = foldColorMixForChrome99(rawCss);
        }
      }
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [tailwindcss(), svelte(), cepIifeHtmlPlugin(), cepChrome99CssPlugin()],
  build: {
    target: "chrome99",
    cssTarget: "chrome99",
    outDir: "dist",
    emptyOutDir: true,
    cssCodeSplit: false,
    minify: "esbuild",
    rollupOptions: {
      output: {
        format: "iife",
        inlineDynamicImports: true,
        entryFileNames: "assets/app.js",
        chunkFileNames: "assets/[name].js",
        assetFileNames: (assetInfo) => {
          if (assetInfo.name && assetInfo.name.endsWith(".css")) {
            return "assets/style.css";
          }
          return "assets/[name][extname]";
        },
      },
    },
  },
});
