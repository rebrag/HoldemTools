#!/usr/bin/env node
/**
 * Cuts a downloaded clip into the homepage's moving art, with Playwright's
 * Chromium instead of the ffmpeg commands ASSETS.md gives, for a machine that
 * has no ffmpeg. Sizes and frame counts come from src/pages/home/media.ts.
 *
 *   node scripts/cut-home-clip.mjs frames <clip.mp4> [options]
 *     The scroll moment: flop-deal/desktop and flop-deal/mobile, one WebP a
 *     step, evenly spaced through the clip.
 *       --from s, --to s      the part of the clip to use (default: all of it)
 *       --start-still <png>   a sharp picture of the first frame, and
 *       --end-still <png>     of the last; each is cross-faded with the clip
 *                             over --blend frames (default 5), so the frames
 *                             the page rests on are as sharp as the stills
 *       --quality q           WebP quality of the desktop frames, 0 to 1
 *                             (default 0.7; the mobile frames use 0.05 less)
 *
 *   node scripts/cut-home-clip.mjs loop <clip.mp4> [options]
 *     The hero loop: hero-loop.mp4, H.264 with no audio.
 *       --from s, --to s      the part of the clip to use
 *       --pingpong            play it forward and then backward, for a clip
 *                             whose last frame is not its first
 *       --kbps n              bitrate (default 1400)
 *
 *   node scripts/cut-home-clip.mjs drift <picture> [options]
 *     The hero loop made from a still, for when no clip was generated: a slow
 *     push in and back, and haze drifting through the lamp's light. Every
 *     movement completes a whole number of cycles, so the loop has no seam.
 *     It also writes hero-poster-desktop.webp as the loop's first frame.
 *       --crop x0,y0,x1,y1    the part of the picture to show, as fractions of
 *                             it (default all of it); keep it 16:9
 *       --seconds n           length of the loop (default 8)
 *       --kbps n              bitrate (default 1300)
 *       --sheet <png>         write eight frames of it as one picture, and
 *                             nothing else, to look at before encoding
 *
 * Bump MEDIA_VERSION in media.ts afterwards.
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { FLOP_DEAL, HERO_MEDIA } from "../src/pages/home/media.ts";

const [command, source, ...rest] = process.argv.slice(2);
if (!["frames", "loop", "drift"].includes(command) || !source) {
  console.error("usage: cut-home-clip.mjs frames|loop <clip.mp4> | drift <picture> [options]  (see the file's header)");
  process.exit(2);
}
const option = (name, fallback) => {
  const at = rest.indexOf(`--${name}`);
  return at >= 0 ? rest[at + 1] : fallback;
};
const flag = (name) => rest.includes(`--${name}`);

const PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const publicFile = (src) => path.join(PUBLIC, src.split("?")[0]);
const dataUrl = (file) => {
  const mime = /\.mp4$/i.test(file) ? "video/mp4" : /\.jpe?g$/i.test(file) ? "image/jpeg" : /\.webp$/i.test(file) ? "image/webp" : "image/png";
  return `data:${mime};base64,${readFileSync(file).toString("base64")}`;
};

/** Runs in the page: the clip, and pictures cut to a box the way object-fit: cover does. */
function installCutter() {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  document.body.append(canvas);

  const cover = (source, sw, sh, w, h, alpha = 1) => {
    const scale = Math.max(w / sw, h / sh);
    const cw = w / scale;
    const ch = h / scale;
    ctx.globalAlpha = alpha;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, (sw - cw) / 2, (sh - ch) / 2, cw, ch, 0, 0, w, h);
    ctx.globalAlpha = 1;
  };
  const toBase64 = async (blob) => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let s = "";
    for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(s);
  };

  let video;
  const stills = {};
  const seek = (t) =>
    new Promise((done) => {
      if (Math.abs(video.currentTime - t) < 1e-4) return done();
      video.addEventListener("seeked", () => done(), { once: true });
      video.currentTime = t;
    });

  /** Records the canvas in real time while `paint(i)` draws frame i of `count`. */
  const record = async (count, fps, bitsPerSecond, paint) => {
    paint(0);
    const recorder = new MediaRecorder(canvas.captureStream(fps), {
      mimeType: "video/mp4;codecs=avc1.42E01F",
      videoBitsPerSecond: bitsPerSecond,
    });
    const parts = [];
    recorder.ondataavailable = (e) => parts.push(e.data);
    const stopped = new Promise((done) => (recorder.onstop = done));
    recorder.start();
    const start = performance.now();
    await new Promise((done) => {
      const tick = () => {
        const i = Math.floor(((performance.now() - start) / 1000) * fps);
        if (i >= count) return done();
        paint(i);
        requestAnimationFrame(tick);
      };
      tick();
    });
    recorder.stop();
    await stopped;
    return toBase64(new Blob(parts, { type: "video/mp4" }));
  };

  // The hero still's own geometry, as fractions of its width and height: the
  // lamp's mouth, and the haze that hangs in its beam and at the right edge.
  // Each puff swings about its place a whole number of times a loop.
  const TAU = Math.PI * 2;
  const PUSH = { x: 0.53, y: 0.5, by: 0.035 };
  const HAZE = [
    { x: 0.5, y: 0.3, r: 0.13, ax: 0.05, ay: 0.03, kx: 1, ky: 2, p: 0.1, rgb: "255,214,150", a: 0.1 },
    { x: 0.57, y: 0.4, r: 0.16, ax: 0.06, ay: 0.04, kx: 1, ky: 1, p: 0.45, rgb: "255,205,140", a: 0.08 },
    { x: 0.47, y: 0.5, r: 0.18, ax: 0.07, ay: 0.03, kx: 2, ky: 1, p: 0.7, rgb: "250,200,140", a: 0.07 },
    { x: 0.6, y: 0.24, r: 0.1, ax: 0.04, ay: 0.03, kx: 1, ky: 2, p: 0.85, rgb: "255,220,165", a: 0.09 },
    { x: 0.82, y: 0.3, r: 0.2, ax: 0.06, ay: 0.04, kx: 1, ky: 1, p: 0.3, rgb: "120,160,225", a: 0.07 },
    { x: 0.9, y: 0.48, r: 0.16, ax: 0.05, ay: 0.05, kx: 1, ky: 2, p: 0.6, rgb: "110,150,215", a: 0.06 },
  ];
  /** `crop` is the part of the picture the loop shows, as [x0, y0, x1, y1] fractions of it. */
  const drift = (image, w, h, t, crop) => {
    canvas.width = w;
    canvas.height = h;
    const [x0, y0, x1, y1] = crop;
    const fx = (x) => ((x - x0) / (x1 - x0)) * w;
    const fy = (y) => ((y - y0) / (y1 - y0)) * h;
    const scale = 1 + (PUSH.by * (1 - Math.cos(TAU * t))) / 2;
    ctx.save();
    ctx.translate(fx(PUSH.x), fy(PUSH.y));
    ctx.scale(scale, scale);
    ctx.translate(-fx(PUSH.x), -fy(PUSH.y));
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(image, x0 * image.naturalWidth, y0 * image.naturalHeight, (x1 - x0) * image.naturalWidth, (y1 - y0) * image.naturalHeight, 0, 0, w, h);
    ctx.globalCompositeOperation = "screen";
    for (const puff of HAZE) {
      const x = fx(puff.x + puff.ax * Math.sin(TAU * (puff.kx * t + puff.p)));
      const y = fy(puff.y + puff.ay * Math.cos(TAU * (puff.ky * t + puff.p)));
      const r = (puff.r * w) / (x1 - x0);
      const glow = ctx.createRadialGradient(x, y, 0, x, y, r);
      glow.addColorStop(0, `rgba(${puff.rgb},${puff.a})`);
      glow.addColorStop(1, `rgba(${puff.rgb},0)`);
      ctx.fillStyle = glow;
      ctx.fillRect(x - r, y - r, r * 2, r * 2);
    }
    ctx.restore();
    ctx.globalCompositeOperation = "source-over";
  };

  window.cutter = {
    async drift(src, w, h, seconds, fps, bitsPerSecond, sheet, crop) {
      const image = new Image();
      image.src = src;
      await image.decode();
      const webp = async () => toBase64(await new Promise((done) => canvas.toBlob(done, "image/webp", 0.8)));
      if (sheet) {
        const shots = [];
        for (let i = 0; i < 8; i++) {
          drift(image, w, h, i / 8, crop);
          shots.push(await webp());
        }
        return { shots };
      }
      drift(image, w, h, 0, crop);
      const poster = await webp();
      const count = Math.round(seconds * fps);
      const base64 = await record(count, fps, bitsPerSecond, (i) => drift(image, w, h, i / count, crop));
      return { poster, base64 };
    },
    async open(src) {
      video = document.createElement("video");
      video.muted = true;
      video.preload = "auto";
      video.src = src;
      await new Promise((done, fail) => {
        video.addEventListener("loadeddata", done, { once: true });
        video.addEventListener("error", () => fail(new Error("this browser cannot decode the clip")), { once: true });
      });
      return { duration: video.duration, width: video.videoWidth, height: video.videoHeight };
    },
    async still(name, src) {
      const image = new Image();
      image.src = src;
      await image.decode();
      stills[name] = image;
    },
    /** One frame of the clip at `t`, with `mix` of the named still laid over it. */
    async frame(t, w, h, quality, stillName, mix) {
      await seek(t);
      canvas.width = w;
      canvas.height = h;
      cover(video, video.videoWidth, video.videoHeight, w, h);
      const still = stills[stillName];
      if (still && mix > 0) cover(still, still.naturalWidth, still.naturalHeight, w, h, mix);
      return toBase64(await new Promise((done) => canvas.toBlob(done, "image/webp", quality)));
    },
    async loop(from, to, w, h, fps, pingpong, bitsPerSecond) {
      // Every frame is decoded first, so the recording below runs in real
      // time whatever a seek costs.
      const count = Math.round((to - from) * fps);
      const frames = [];
      canvas.width = w;
      canvas.height = h;
      for (let i = 0; i < count; i++) {
        await seek(from + (i + 0.5) / fps);
        cover(video, video.videoWidth, video.videoHeight, w, h);
        frames.push(await createImageBitmap(canvas));
      }
      const order = pingpong ? [...frames, ...frames.slice(1, -1).reverse()] : frames;
      const base64 = await record(order.length, fps, bitsPerSecond, (i) => ctx.drawImage(order[i], 0, 0));
      return { seconds: order.length / fps, base64 };
    },
  };
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.evaluate(installCutter);
  if (command === "drift") {
    const { video, poster } = HERO_MEDIA;
    const seconds = Number(option("seconds", "8"));
    const sheet = option("sheet");
    const result = await page.evaluate(
      ([src, w, h, secs, fps, bps, sh, crop]) => window.cutter.drift(src, w, h, secs, fps, bps, sh, crop),
      [dataUrl(source), video.width, video.height, seconds, 24, Number(option("kbps", "1300")) * 1000, Boolean(sheet), option("crop", "0,0,1,1").split(",").map(Number)],
    );
    if (sheet) {
      await page.setViewportSize({ width: 1920, height: 1080 });
      await page.setContent(
        `<body style="margin:0;background:#000"><div style="display:grid;grid-template-columns:repeat(4,1fr);gap:4px">${result.shots
          .map((shot) => `<img style="width:100%" src="data:image/webp;base64,${shot}">`)
          .join("")}</div></body>`,
      );
      writeFileSync(sheet, await page.locator("div").first().screenshot());
      console.log(`wrote ${sheet}`);
    } else {
      const bytes = Buffer.from(result.base64, "base64");
      writeFileSync(publicFile(video.src), bytes);
      writeFileSync(publicFile(poster.desktop.src), Buffer.from(result.poster, "base64"));
      console.log(`hero loop ${video.width}x${video.height}  ${seconds} s  ${(bytes.length / 1024).toFixed(0)} KB, and its first frame as the desktop poster`);
    }
  }
  const clip = command === "drift" ? null : await page.evaluate((src) => window.cutter.open(src), dataUrl(source));
  const from = Number(option("from", "0"));
  // A seek to the very end can land on nothing; stop a frame short of it.
  const to = clip ? Math.min(Number(option("to", String(clip.duration))), clip.duration - 1 / 30) : 0;
  if (clip) console.log(`clip ${clip.width}x${clip.height}, ${clip.duration.toFixed(2)} s; using ${from.toFixed(2)} to ${to.toFixed(2)} s`);

  if (command === "frames") {
    const blend = Number(option("blend", "5"));
    const quality = Number(option("quality", "0.7"));
    for (const name of ["start", "end"]) {
      const file = option(`${name}-still`);
      if (file) await page.evaluate(([n, src]) => window.cutter.still(n, src), [name, dataUrl(file)]);
    }
    for (const [label, sequence, q] of [
      ["desktop", FLOP_DEAL.desktop, quality],
      ["mobile", FLOP_DEAL.mobile, quality - 0.05],
    ]) {
      const dir = path.dirname(publicFile(sequence.frame(0)));
      mkdirSync(dir, { recursive: true });
      for (const old of readdirSync(dir)) if (/^frame-\d+\.webp$/.test(old)) rmSync(path.join(dir, old));
      const n = sequence.count;
      let total = 0;
      let largest = 0;
      for (let i = 0; i < n; i++) {
        // Full weight on the still at either end, none `blend` frames in.
        const fromStart = option("start-still") ? Math.max(0, 1 - i / blend) : 0;
        const fromEnd = option("end-still") ? Math.max(0, 1 - (n - 1 - i) / blend) : 0;
        const [stillName, mix] = fromStart > 0 ? ["start", fromStart] : ["end", fromEnd];
        const base64 = await page.evaluate(
          ([t, w, h, wq, s, m]) => window.cutter.frame(t, w, h, wq, s, m),
          [from + ((to - from) * i) / (n - 1), sequence.width, sequence.height, q, stillName, mix],
        );
        const bytes = Buffer.from(base64, "base64");
        writeFileSync(publicFile(sequence.frame(i)), bytes);
        total += bytes.length;
        largest = Math.max(largest, bytes.length);
      }
      console.log(`flop deal ${label.padEnd(8)} ${n} frames ${sequence.width}x${sequence.height}  ${(total / 1024).toFixed(0)} KB in all, largest ${(largest / 1024).toFixed(0)} KB`);
    }
  } else if (command === "loop") {
    const { video } = HERO_MEDIA;
    const result = await page.evaluate(
      ([f, t, w, h, fps, pp, bps]) => window.cutter.loop(f, t, w, h, fps, pp, bps),
      [from, to, video.width, video.height, 24, flag("pingpong"), Number(option("kbps", "1400")) * 1000],
    );
    const bytes = Buffer.from(result.base64, "base64");
    writeFileSync(publicFile(video.src), bytes);
    console.log(`hero loop ${video.width}x${video.height}  ${result.seconds.toFixed(1)} s  ${(bytes.length / 1024).toFixed(0)} KB`);
  }
} finally {
  await browser.close();
}
