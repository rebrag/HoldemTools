#!/usr/bin/env node
/**
 * Cuts a downloaded picture to one of the homepage's art slots and writes it
 * into public/home/ as WebP, at the size src/pages/home/media.ts declares.
 * ASSETS.md gives the same cuts as ffmpeg commands; this does the stills with
 * Playwright's Chromium instead, for a machine that has no ffmpeg.
 *
 *   node scripts/install-home-art.mjs <slot> <picture> [--focus x,y] [--quality q]
 *
 * <slot> is one of: hero-poster-desktop, hero-poster-mobile, bankroll,
 * hand-history, players, solver, equity, course, flop-deal-still-desktop,
 * flop-deal-still-mobile.
 * --focus is the point of the picture to keep in the middle of the cut, as
 * fractions of its width and height (default 0.5,0.5). The cut always fills
 * the slot, so the focus only matters along the side that is cropped.
 * --quality is WebP's, from 0 to 1 (default 0.78).
 *
 * Bump MEDIA_VERSION in media.ts afterwards.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { FLOP_DEAL, HERO_MEDIA, TOOL_ART } from "../src/pages/home/media.ts";

const SLOTS = {
  "hero-poster-desktop": HERO_MEDIA.poster.desktop,
  "hero-poster-mobile": HERO_MEDIA.poster.mobile,
  bankroll: TOOL_ART.bankroll,
  "hand-history": TOOL_ART.handHistory,
  players: TOOL_ART.players,
  solver: TOOL_ART.solver,
  equity: TOOL_ART.equity,
  course: TOOL_ART.course,
  "flop-deal-still-desktop": FLOP_DEAL.still.desktop,
  "flop-deal-still-mobile": FLOP_DEAL.still.mobile,
};

const [slotName, source, ...rest] = process.argv.slice(2);
const slot = SLOTS[slotName];
if (!slot || !source) {
  console.error(`usage: install-home-art.mjs <slot> <picture> [--focus x,y] [--quality q]\nslots: ${Object.keys(SLOTS).join(", ")}`);
  process.exit(2);
}
const option = (name, fallback) => {
  const at = rest.indexOf(`--${name}`);
  return at >= 0 ? rest[at + 1] : fallback;
};
const [focusX, focusY] = option("focus", "0.5,0.5").split(",").map(Number);
const quality = Number(option("quality", "0.78"));

const PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const mime = /\.jpe?g$/i.test(source) ? "image/jpeg" : /\.webp$/i.test(source) ? "image/webp" : "image/png";
const dataUrl = `data:${mime};base64,${readFileSync(source).toString("base64")}`;

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const base64 = await page.evaluate(
    async ([src, width, height, fx, fy, q]) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      // The largest box of the slot's shape that fits in the picture, placed
      // so the focus is as near its middle as the picture's edges allow.
      const scale = Math.max(width / image.naturalWidth, height / image.naturalHeight);
      const cutW = width / scale;
      const cutH = height / scale;
      const clamp = (v, max) => Math.min(Math.max(v, 0), max);
      const left = clamp(image.naturalWidth * fx - cutW / 2, image.naturalWidth - cutW);
      const top = clamp(image.naturalHeight * fy - cutH / 2, image.naturalHeight - cutH);
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(image, left, top, cutW, cutH, 0, 0, width, height);
      const blob = await new Promise((done) => canvas.toBlob(done, "image/webp", q));
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let s = "";
      for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return btoa(s);
    },
    [dataUrl, slot.width, slot.height, focusX, focusY, quality],
  );
  const file = path.join(PUBLIC, slot.src.split("?")[0]);
  const bytes = Buffer.from(base64, "base64");
  writeFileSync(file, bytes);
  console.log(`${slotName.padEnd(26)} ${slot.width}x${slot.height}  ${(bytes.length / 1024).toFixed(0)} KB`);
} finally {
  await browser.close();
}
