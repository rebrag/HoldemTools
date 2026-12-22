#!/usr/bin/env node
/**
 * Draws the homepage's placeholder art into public/home/: simple shapes in the
 * site's colours, at the sizes src/pages/home/media.ts declares, so the page
 * works before the final art exists. It overwrites what is there, so do not run
 * it again once real files are in (it asks for --force when any exist).
 *
 *   node scripts/make-home-placeholders.mjs --force
 *
 * Needs Node 22.18+ (it imports the TypeScript config directly) and
 * Playwright's Chromium, which draws the pictures and encodes WebP and MP4. No
 * ffmpeg.
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { FLOP_DEAL, HERO_MEDIA, TOOL_ART } from "../src/pages/home/media.ts";

const PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const HOME = path.join(PUBLIC, "home");
if (existsSync(HOME) && readdirSync(HOME).length > 0 && !process.argv.includes("--force")) {
  console.error("public/home/ already has files. Pass --force to overwrite them with placeholders.");
  process.exit(1);
}

const LOOP_SECONDS = 8;
const FPS = 24;

function save(assetUrl, base64) {
  const file = path.join(PUBLIC, assetUrl.split("?")[0]);
  mkdirSync(path.dirname(file), { recursive: true });
  const bytes = Buffer.from(base64, "base64");
  writeFileSync(file, bytes);
  return bytes.length;
}

/* ---- Runs in the page: one canvas, the drawings, and the encoders. ------- */
function installPainter() {
  const canvas = document.createElement("canvas");
  document.body.append(canvas);
  const ctx = canvas.getContext("2d");
  const TAU = Math.PI * 2;

  const glow = (x, y, r, rgb, alpha) => {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, `rgba(${rgb},${alpha})`);
    g.addColorStop(0.5, `rgba(${rgb},${alpha * 0.35})`);
    g.addColorStop(1, `rgba(${rgb},0)`);
    ctx.fillStyle = g;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  };
  const background = (w, h) => {
    canvas.width = w;
    canvas.height = h;
    ctx.fillStyle = "#020617";
    ctx.fillRect(0, 0, w, h);
  };

  /** Out-of-focus lights drifting on closed orbits, so the loop has no seam. */
  const hero = (w, h, t) => {
    background(w, h);
    const s = Math.max(w, h);
    const a = t * TAU;
    glow(w * 0.78 + Math.cos(a) * s * 0.02, h * 0.3, s * 0.5, "16,185,129", 0.3);
    glow(w * 0.6, h * 0.95 + Math.sin(a) * s * 0.02, s * 0.4, "20,184,166", 0.18);
    for (let i = 0; i < 16; i++) {
      const u = ((i * 0.618) % 1) * 0.75 + 0.25;
      const v = (i * 0.381 + 0.1) % 1;
      const phase = i * 1.7;
      const x = w * u + Math.cos(a + phase) * s * 0.018;
      const y = h * v + Math.sin(a + phase) * s * 0.024;
      const r = s * (0.012 + ((i * 7) % 5) * 0.006);
      ctx.fillStyle = `rgba(110,231,183,${0.05 + 0.05 * (1 + Math.sin(a + phase)) * 0.5})`;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.fill();
    }
  };

  /** A card outline turned about its vertical axis, in simple perspective. */
  const turnedCard = (cx, cy, height, angle, tilt = 0, face = null) => {
    const H = height / 2;
    const W = H * 0.714;
    const camera = height * 2.6;
    const project = (x, y) => {
      const depth = camera / (camera + x * Math.sin(angle));
      return [x * Math.cos(angle) * depth, y * depth];
    };
    const R = W * 0.13;
    const outline = (inset) => {
      const w = W - inset;
      const hh = H - inset;
      const r = Math.max(R - inset * 0.6, 2);
      const points = [];
      for (const [sx, sy, from] of [[1, -1, -90], [1, 1, 0], [-1, 1, 90], [-1, -1, 180]]) {
        for (let d = 0; d <= 90; d += 9) {
          const q = ((from + d) * Math.PI) / 180;
          points.push(project(sx * (w - r) + Math.cos(q) * r, sy * (hh - r) + Math.sin(q) * r));
        }
      }
      ctx.beginPath();
      points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.closePath();
    };
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(tilt);
    const back = Math.cos(angle) >= 0;
    const body = ctx.createLinearGradient(-W, -H, W, H);
    body.addColorStop(0, back ? "#0b2a2b" : face ? "#e7e2d6" : "#0f3f38");
    body.addColorStop(1, back ? "#04101d" : face ? "#b9b2a1" : "#072029");
    outline(0);
    ctx.fillStyle = body;
    ctx.fill();
    ctx.shadowColor = "rgba(52,211,153,0.9)";
    ctx.shadowBlur = height * 0.06;
    ctx.strokeStyle = "rgba(110,231,183,0.85)";
    ctx.lineWidth = Math.max(1.5, height * 0.005);
    ctx.stroke();
    ctx.shadowBlur = 0;
    if (back) {
      // The back: a frame and a lattice.
      outline(W * 0.12);
      ctx.strokeStyle = "rgba(52,211,153,0.35)";
      ctx.stroke();
      ctx.clip();
      ctx.strokeStyle = "rgba(52,211,153,0.12)";
      for (let k = -14; k <= 14; k++) {
        for (const dir of [1, -1]) {
          ctx.beginPath();
          for (let y = -H; y <= H; y += H / 8) {
            const x = k * W * 0.2 + dir * y * 0.6;
            const [px, py] = project(Math.max(-W, Math.min(W, x)), y);
            if (y === -H) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
          ctx.stroke();
        }
      }
    } else if (face) {
      // The face: a rank and a suit, squeezed as the card comes round.
      ctx.scale(Math.max(Math.abs(Math.cos(angle)), 0.01), 1);
      ctx.fillStyle = face.red ? "#b4232f" : "#0b1220";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.font = `700 ${H * 0.62}px Georgia, serif`;
      ctx.fillText(face.rank, 0, -H * 0.3);
      ctx.font = `${H * 0.6}px Georgia, serif`;
      ctx.fillText(face.suit, 0, H * 0.34);
    }
    ctx.restore();
  };

  const FLOP = [
    { rank: "A", suit: "\u2660", red: false },
    { rank: "K", suit: "\u2665", red: true },
    { rank: "7", suit: "\u2666", red: true },
  ];
  const ease = (t) => t * t * (3 - 2 * t);

  /** Three cards slide onto the felt from the dealer's side and turn face up,
   *  one after another, under a warm lamp. */
  const flopDeal = (w, h, t) => {
    background(w, h);
    // The felt, and the lamp over it.
    const felt = ctx.createRadialGradient(w / 2, h * 0.62, 0, w / 2, h * 0.62, Math.max(w, h) * 0.6);
    felt.addColorStop(0, "#0b4a3a");
    felt.addColorStop(0.55, "#06261f");
    felt.addColorStop(1, "rgba(2,6,23,0)");
    ctx.fillStyle = felt;
    ctx.beginPath();
    ctx.ellipse(w / 2, h * 0.66, w * 0.62, h * 0.46, 0, 0, TAU);
    ctx.fill();
    glow(w / 2, h * 0.08, Math.max(w, h) * 0.5, "251,191,36", 0.12 + 0.1 * ease(t));

    const size = Math.min(h * 0.42, w * 0.3);
    const gap = size * 0.82;
    FLOP.forEach((face, i) => {
      // Each card has 45% of the scroll; they start 0.25 apart.
      const local = Math.min(Math.max((t - i * 0.25) / 0.45, 0), 1);
      if (local <= 0) return;
      const slide = ease(Math.min(local / 0.6, 1));
      const turn = ease(Math.min(Math.max((local - 0.45) / 0.55, 0), 1));
      const x = w / 2 + (i - 1) * gap * slide;
      const y = -size + (h * 0.56 + size) * slide;
      turnedCard(x, y, size, turn * Math.PI, (1 - slide) * (i - 1) * 0.5 + (i - 1) * 0.03, face);
    });
  };

  const chips = (x, base, n, r) => {
    for (let i = 0; i < n; i++) {
      const y = base - i * r * 0.27;
      ctx.beginPath();
      ctx.ellipse(x, y, r, r * 0.32, 0, 0, TAU);
      ctx.fillStyle = i === n - 1 ? "#0d3b36" : "#061a24";
      ctx.fill();
      ctx.strokeStyle = `rgba(110,231,183,${0.25 + (0.5 * i) / n})`;
      ctx.lineWidth = r * 0.025;
      ctx.stroke();
    }
  };

  const art = {
    equity(w, h) {
      background(w, h);
      glow(w * 0.66, h * 0.36, w * 0.5, "16,185,129", 0.28);
      turnedCard(w * 0.56, h * 0.42, h * 0.62, 0.35, -0.2);
      turnedCard(w * 0.8, h * 0.44, h * 0.62, -0.35, 0.16);
    },
    bankroll(w, h) {
      background(w, h);
      glow(w * 0.7, h * 0.4, w * 0.5, "16,185,129", 0.26);
      chips(w * 0.5, h * 0.68, 5, w * 0.095);
      chips(w * 0.68, h * 0.72, 9, w * 0.105);
      chips(w * 0.87, h * 0.67, 13, w * 0.1);
    },
    course(w, h) {
      background(w, h);
      glow(w * 0.68, h * 0.4, w * 0.5, "16,185,129", 0.26);
      for (let i = 4; i >= 0; i--) {
        turnedCard(w * (0.62 + i * 0.05), h * (0.46 - i * 0.03), h * 0.56, 0.5, -0.28 + i * 0.12);
      }
    },
    handHistory(w, h) {
      background(w, h);
      glow(w * 0.68, h * 0.38, w * 0.5, "16,185,129", 0.26);
      turnedCard(w * 0.6, h * 0.44, h * 0.5, 0.2, -0.12);
      turnedCard(w * 0.74, h * 0.44, h * 0.5, 0.2, 0.1);
      chips(w * 0.9, h * 0.66, 6, w * 0.08);
    },
    players(w, h) {
      background(w, h);
      glow(w * 0.7, h * 0.36, w * 0.5, "16,185,129", 0.26);
      chips(w * 0.52, h * 0.6, 7, w * 0.08);
      chips(w * 0.7, h * 0.56, 10, w * 0.08);
      chips(w * 0.88, h * 0.6, 8, w * 0.08);
    },
    solver(w, h) {
      background(w, h);
      glow(w * 0.7, h * 0.36, w * 0.55, "16,185,129", 0.34);
      turnedCard(w * 0.56, h * 0.46, h * 0.44, 0.3, -0.16);
      turnedCard(w * 0.7, h * 0.44, h * 0.44, 0, 0);
      turnedCard(w * 0.84, h * 0.46, h * 0.44, -0.3, 0.16);
    },
  };

  const toBase64 = async (blob) => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let s = "";
    for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(s);
  };
  const webp = async (quality = 0.82) =>
    toBase64(await new Promise((done) => canvas.toBlob(done, "image/webp", quality)));

  window.painter = {
    async still(kind, w, h, t = 0) {
      if (kind === "hero") hero(w, h, t);
      else if (kind === "flopDeal") flopDeal(w, h, t);
      else art[kind](w, h);
      return webp();
    },
    async heroLoop(w, h, seconds, fps) {
      hero(w, h, 0);
      const stream = canvas.captureStream(fps);
      const recorder = new MediaRecorder(stream, {
        mimeType: "video/mp4;codecs=avc1.42E01F",
        videoBitsPerSecond: 900_000,
      });
      const parts = [];
      recorder.ondataavailable = (e) => parts.push(e.data);
      const stopped = new Promise((done) => (recorder.onstop = done));
      recorder.start();
      const start = performance.now();
      await new Promise((done) => {
        const tick = () => {
          const t = (performance.now() - start) / 1000;
          if (t >= seconds) return done();
          hero(w, h, t / seconds);
          requestAnimationFrame(tick);
        };
        tick();
      });
      recorder.stop();
      await stopped;
      return toBase64(new Blob(parts, { type: "video/mp4" }));
    },
  };
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.evaluate(installPainter);
  const still = (kind, asset, t = 0) =>
    page.evaluate(([k, w, h, at]) => window.painter.still(k, w, h, at), [kind, asset.width, asset.height, t]);
  const report = (name, bytes) => console.log(`${name.padEnd(28)} ${(bytes / 1024).toFixed(0)} KB`);

  for (const size of ["desktop", "mobile"]) {
    const poster = HERO_MEDIA.poster[size];
    report(`hero poster, ${size}`, save(poster.src, await still("hero", poster)));
    const dealStill = FLOP_DEAL.still[size];
    report(`flop deal still, ${size}`, save(dealStill.src, await still("flopDeal", dealStill, 1)));
    const set = FLOP_DEAL[size];
    let total = 0;
    for (let i = 0; i < set.count; i++) {
      total += save(set.frame(i), await still("flopDeal", set, i / (set.count - 1)));
    }
    report(`flop deal x${set.count}, ${size}`, total);
  }
  for (const [id, asset] of Object.entries(TOOL_ART)) {
    report(id, save(asset.src, await still(id, asset)));
  }
  const { video } = HERO_MEDIA;
  const loop = await page.evaluate(
    ([w, h, s, f]) => window.painter.heroLoop(w, h, s, f),
    [video.width, video.height, LOOP_SECONDS, FPS],
  );
  report("hero loop", save(video.src, loop));
} finally {
  await browser.close();
}
