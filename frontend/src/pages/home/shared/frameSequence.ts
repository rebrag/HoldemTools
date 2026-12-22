import type { FrameSet } from "../media";

/** Every Nth frame is fetched first and stays decoded, so a fast scroll always
 *  has something close to draw. */
const KEY_EVERY = 8;
/** Frames kept decoded on each side of the current one. A decoded 1280x720
 *  frame is 3.7 MB, so the whole sequence at once would be over 200 MB. */
const DECODE_RADIUS = 6;
const PARALLEL_FETCHES = 6;

/** Coarse to fine: every 8th frame, then every 4th, 2nd, and the rest. */
export function loadOrder(count: number): number[] {
  const order: number[] = [];
  const seen = new Set<number>();
  const add = (i: number) => {
    if (seen.has(i)) return;
    seen.add(i);
    order.push(i);
  };
  add(0);
  add(count - 1);
  for (let step = KEY_EVERY; step >= 1; step /= 2) {
    for (let i = 0; i < count; i += step) add(i);
  }
  return order;
}

/**
 * Plays a numbered image sequence into a canvas at whatever position it is
 * told. The files are held compressed; only the frames around the current one
 * are decoded. Nothing runs between calls to `show`, so a still page is idle.
 */
export class FrameSequence {
  private readonly blobs = new Map<number, Blob>();
  private readonly bitmaps = new Map<number, ImageBitmap>();
  private readonly decoding = new Set<number>();
  private readonly abort = new AbortController();
  private readonly context: CanvasRenderingContext2D | null;
  private current = 0;
  private drawn = -1;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly frames: FrameSet,
    private readonly onFirstDraw: () => void,
  ) {
    canvas.width = frames.width;
    canvas.height = frames.height;
    this.context = canvas.getContext("2d");
  }

  load(): void {
    const queue = loadOrder(this.frames.count);
    const worker = async () => {
      for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
        if (this.abort.signal.aborted) return;
        try {
          const res = await fetch(this.frames.frame(i), { signal: this.abort.signal });
          if (!res.ok) continue;
          this.blobs.set(i, await res.blob());
          if (this.wanted(i)) void this.decode(i);
        } catch {
          // A missing frame is skipped; its neighbours are drawn instead.
        }
      }
    };
    for (let n = 0; n < PARALLEL_FETCHES; n++) void worker();
  }

  /** Show the frame at `progress`, 0 to 1. */
  show(progress: number): void {
    const last = this.frames.count - 1;
    this.current = Math.round(Math.min(1, Math.max(0, progress)) * last);
    for (const [i, bitmap] of this.bitmaps) {
      if (this.wanted(i)) continue;
      bitmap.close();
      this.bitmaps.delete(i);
    }
    // Nearest first, so the exact frame is decoded before its neighbours.
    for (let d = 0; d <= DECODE_RADIUS; d++) {
      void this.decode(this.current - d);
      void this.decode(this.current + d);
    }
    this.draw();
  }

  dispose(): void {
    this.abort.abort();
    for (const bitmap of this.bitmaps.values()) bitmap.close();
    this.bitmaps.clear();
    this.blobs.clear();
  }

  private isKey(i: number): boolean {
    return i % KEY_EVERY === 0 || i === this.frames.count - 1;
  }

  private wanted(i: number): boolean {
    return this.isKey(i) || Math.abs(i - this.current) <= DECODE_RADIUS;
  }

  private async decode(i: number): Promise<void> {
    const blob = this.blobs.get(i);
    if (!blob || this.bitmaps.has(i) || this.decoding.has(i)) return;
    this.decoding.add(i);
    try {
      const bitmap = await createImageBitmap(blob);
      if (this.abort.signal.aborted || !this.wanted(i)) {
        bitmap.close();
        return;
      }
      this.bitmaps.set(i, bitmap);
      this.draw();
    } catch {
      // Not an image after all: never ask for it again.
      this.blobs.delete(i);
    } finally {
      this.decoding.delete(i);
    }
  }

  /** Draw the decoded frame nearest the current one, if it is not already up. */
  private draw(): void {
    let best = -1;
    for (const i of this.bitmaps.keys()) {
      if (best < 0 || Math.abs(i - this.current) < Math.abs(best - this.current)) best = i;
    }
    const bitmap = this.bitmaps.get(best);
    if (!bitmap || !this.context || best === this.drawn) return;
    this.context.drawImage(bitmap, 0, 0, this.canvas.width, this.canvas.height);
    if (this.drawn < 0) this.onFirstDraw();
    this.drawn = best;
    this.canvas.dataset.frame = String(best);
  }
}
