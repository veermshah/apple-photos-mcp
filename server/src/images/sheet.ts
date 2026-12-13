import { Resvg } from "@resvg/resvg-js";
import path from "node:path";
import sharp from "sharp";
import type { BlobStore } from "@/blob";

export type SheetItem = { previewKey: string | null; caption: string; image?: Buffer; placeholder?: string };

const TILE = 384;
const CAP = 48;
const PAD = 10;
const FONT = () => path.join(process.cwd(), "assets", "Inter_600SemiBold.ttf");

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function wrap(s: string, max = 44): string[] {
  const words = s.split(/\s+/);
  const lines: string[] = [""];
  for (const w of words) {
    const cur = lines[lines.length - 1]!;
    if ((cur + " " + w).trim().length > max && cur) {
      if (lines.length === 2) {
        lines[1] = (cur + "…").slice(0, max);
        break;
      }
      lines.push(w);
    } else lines[lines.length - 1] = (cur + " " + w).trim();
  }
  return lines;
}

/** The tile image, and whether it is a real preview (false → the caller draws placeholder text on it). */
async function tile(blob: BlobStore, item: SheetItem): Promise<{ buf: Buffer; ok: boolean }> {
  const src = item.image ?? (item.previewKey ? await blob.get(item.previewKey).catch(() => null) : null);
  if (src) {
    try {
      return { buf: await sharp(src).resize(TILE, TILE, { fit: "contain", background: "#111111" }).jpeg().toBuffer(), ok: true };
    } catch {
      /* fall through to placeholder */
    }
  }
  const buf = await sharp({ create: { width: TILE, height: TILE, channels: 3, background: "#3a3a3a" } }).jpeg().toBuffer();
  return { buf, ok: false };
}

/** Renders up to 12 previews as one captioned JPEG. Tile numbers (#1…) map to the order of `items`. */
export async function contactSheet(blob: BlobStore, items: SheetItem[]): Promise<Buffer> {
  const n = Math.min(items.length, 12);
  if (n === 0) throw new Error("no photos to show");
  const cols = n <= 4 ? n : n <= 9 ? 3 : 4;
  const rowsN = Math.ceil(n / cols);
  const W = cols * TILE + (cols + 1) * PAD;
  const H = rowsN * (TILE + CAP) + (rowsN + 1) * PAD;
  const tiles = await Promise.all(items.slice(0, n).map((it) => tile(blob, it)));
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">`;
  tiles.forEach((_, i) => {
    const x = PAD + (i % cols) * (TILE + PAD);
    const y = PAD + Math.floor(i / cols) * (TILE + CAP + PAD);
    const item = items[i]!;
    svg += `<rect x="${x + 6}" y="${y + 6}" width="44" height="28" rx="6" fill="#000" fill-opacity="0.7"/>`;
    svg += `<text x="${x + 28}" y="${y + 26}" font-family="Inter" font-size="17" fill="#fff" text-anchor="middle">#${i + 1}</text>`;
    if (!tiles[i]!.ok)
      svg += `<text x="${x + TILE / 2}" y="${y + TILE / 2}" font-family="Inter" font-size="18" fill="#ddd" text-anchor="middle">${esc(item.placeholder ?? "preview unavailable")}</text>`;
    wrap(item.caption).forEach((line, li) => {
      svg += `<text x="${x + 2}" y="${y + TILE + 19 + li * 20}" font-family="Inter" font-size="15" fill="#eee">${esc(line)}</text>`;
    });
  });
  svg += "</svg>";
  const overlay = new Resvg(svg, {
    font: { fontFiles: [FONT()], loadSystemFonts: false, defaultFontFamily: "Inter" },
  })
    .render()
    .asPng();
  return sharp({ create: { width: W, height: H, channels: 3, background: "#1b1b1b" } })
    .composite([
      ...tiles.map((t, i) => ({
        input: t.buf,
        left: PAD + (i % cols) * (TILE + PAD),
        top: PAD + Math.floor(i / cols) * (TILE + CAP + PAD),
      })),
      { input: overlay, left: 0, top: 0 },
    ])
    .jpeg({ quality: 80 })
    .toBuffer();
}

export type Crop = { x: number; y: number; w: number; h: number };
export const PLATFORM_ASPECTS: Record<string, number> = {
  linkedin_landscape: 1.91,
  linkedin_portrait: 4 / 5,
  square: 1,
  x_landscape: 16 / 9,
  story: 9 / 16,
};

/** Largest crop of the given aspect, centered on faces (or slightly above center when there are none). Normalized coords. */
export function computeCrop(faces: { cx: number; cy: number; s: number }[], width: number, height: number, aspect: number): Crop {
  const imgAspect = width / height;
  let w = 1;
  let h = 1;
  if (imgAspect > aspect) w = (aspect * height) / width;
  else h = width / aspect / height;
  let cx = 0.5;
  let cy = 0.45;
  const big = faces.filter((f) => f.s >= 0.03);
  if (big.length) {
    const weight = big.reduce((a, f) => a + f.s, 0);
    cx = big.reduce((a, f) => a + f.cx * f.s, 0) / weight;
    cy = big.reduce((a, f) => a + f.cy * f.s, 0) / weight;
  }
  const clamp = (v: number, size: number) => Math.min(Math.max(v - size / 2, 0), 1 - size);
  const r = (v: number) => Math.round(v * 1e4) / 1e4;
  return { x: r(clamp(cx, w)), y: r(clamp(cy, h)), w: r(w), h: r(h) };
}

export async function applyCrop(img: Buffer, crop: Crop): Promise<Buffer> {
  const meta = await sharp(img).rotate().toBuffer({ resolveWithObject: true });
  const W = meta.info.width;
  const H = meta.info.height;
  return sharp(meta.data)
    .extract({
      left: Math.round(crop.x * W),
      top: Math.round(crop.y * H),
      width: Math.max(1, Math.min(W - Math.round(crop.x * W), Math.round(crop.w * W))),
      height: Math.max(1, Math.min(H - Math.round(crop.y * H), Math.round(crop.h * H))),
    })
    .jpeg({ quality: 90 })
    .toBuffer();
}

export async function fitForClaude(img: Buffer, max = 1568): Promise<Buffer> {
  return sharp(img).rotate().resize(max, max, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
}
