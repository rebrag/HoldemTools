// Renders the link-preview PNGs (api/_lib/ogImage.ts) for the fixture hands
// and the generic fallback, and checks each is a 1200x630 PNG. No browser:
// @vercel/og renders in Node, exactly as the function does.
//
// The PNGs are attached to the test report, so a layout change can be looked
// at without deploying; set OG_PREVIEW_DIR=<dir> to also write them there.
//
// The site-wide card public/og-default.png comes from the same renderer.
// After changing it, regenerate with
//   WRITE_OG_DEFAULT=1 npx playwright test e2e/share-preview-image.spec.ts --project=desktop
import { test, expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { previewFromRawText } from "../src/lib/handSharePreview";
import { renderDefaultImage, renderFallbackImage, renderHandImage } from "../api/_lib/ogImage";
import { nlhToRiver, noHero, plo, preflopAllIn, sixCard } from "./shareHands";

// Rendering is project-independent; once is enough.
test.beforeEach(({}, info) => {
  test.skip(info.project.name !== "desktop", "renders once, in the desktop project");
});

/** Width and height from a PNG's IHDR chunk. */
function pngSize(buf: Buffer): { width: number; height: number } {
  expect(buf.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

async function keep(info: { attach: (n: string, o: { body: Buffer; contentType: string }) => Promise<void> }, name: string, png: Buffer) {
  await info.attach(name, { body: png, contentType: "image/png" });
  const dir = process.env.OG_PREVIEW_DIR;
  if (dir) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, name), png);
  }
}

const CACHE = "public, s-maxage=600, stale-while-revalidate=86400";

const hands = { nlhToRiver, plo, sixCard, preflopAllIn, noHero };

for (const [name, raw] of Object.entries(hands)) {
  test(`hand image: ${name}`, async ({}, info) => {
    const preview = previewFromRawText(raw);
    expect(preview).not.toBeNull();
    const res = await renderHandImage(preview!, CACHE);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe(CACHE);
    const png = Buffer.from(await res.arrayBuffer());
    expect(pngSize(png)).toEqual({ width: 1200, height: 630 });
    await keep(info, `${name}.png`, png);
  });
}

test("fallback image", async ({}, info) => {
  const res = await renderFallbackImage(CACHE);
  expect(res.status).toBe(200);
  const png = Buffer.from(await res.arrayBuffer());
  expect(pngSize(png)).toEqual({ width: 1200, height: 630 });
  await keep(info, "fallback.png", png);
});

test("site-wide default image", async ({}, info) => {
  const png = Buffer.from(await (await renderDefaultImage()).arrayBuffer());
  expect(pngSize(png)).toEqual({ width: 1200, height: 630 });
  await keep(info, "og-default.png", png);
  if (process.env.WRITE_OG_DEFAULT === "1") {
    const out = resolve(dirname(fileURLToPath(import.meta.url)), "../public/og-default.png");
    writeFileSync(out, png);
  }
});

test("api/og-hand answers an image for an unknown token without calling out", async () => {
  // A malformed token is rejected before any fetch, so this needs no stub.
  const { default: fn } = await import("../api/og-hand");
  const res = await fn.fetch(new Request("https://preview.example.test/api/og-hand?token=nope"));
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/png");
  expect(pngSize(Buffer.from(await res.arrayBuffer()))).toEqual({ width: 1200, height: 630 });
});
