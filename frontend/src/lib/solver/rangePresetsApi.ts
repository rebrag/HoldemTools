// src/lib/solver/rangePresetsApi.ts
// The requests behind range presets (api/ranges/presets). Kept apart from
// rangePresets.ts, which is pure, so that loads in the pure-logic specs
// without the API client (and Firebase) behind this file.
import { authedFetch } from "@/lib/api";
import { readPresetCatalogue, type RangePreset, type RangePresetCatalogue } from "./rangePresets";

const BASE = "/api/ranges/presets";

/**
 * GET api/ranges/presets?game=. Resolves - never rejects - with the catalogue,
 * or null when there is none to show: an API from before presets (a 404), a
 * failed request, or a body that is not one. The forms read null as "ranges
 * are typed", which is always true.
 */
export async function fetchRangePresets(game = "plo"): Promise<RangePresetCatalogue | null> {
  try {
    const res = await authedFetch(`${BASE}?game=${encodeURIComponent(game)}`);
    if (!res.ok) return null;
    return readPresetCatalogue(await res.json());
  } catch {
    return null;
  }
}

/** What the API read a paste as. */
export interface RangePreview {
  format: string;
  formatLabel: string;
  hands: number;
  combos: number;
  pctOfHands: number;
  /** Hands the paste listed at a weight of zero, which are left out. */
  zeroWeight: number;
  sha256: string;
}

export interface RangePresetInput {
  game: string;
  name: string;
  role: string;
  position: string | null;
  vsPosition: string | null;
  tableSize: number | null;
  stackBb: number | null;
}

/** The API's own sentence for a refusal, or one made from the status. */
async function refusal(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === "string" && body.error) return body.error;
  } catch {
    /* not JSON */
  }
  if (res.status === 413) return "The pasted text is too large to be a range.";
  return `The request failed (${res.status}).`;
}

async function send(path: string, method: string, body?: unknown): Promise<Record<string, unknown>> {
  const res = await authedFetch(path, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(await refusal(res));
  return (await res.json()) as Record<string, unknown>;
}

/** Have the API read a paste and say what it holds. Stores nothing. */
export async function checkRangeText(game: string, text: string): Promise<RangePreview> {
  const body = await send(`${BASE}?dryRun=true`, "POST", { game, text });
  return body.preview as RangePreview;
}

/** Store a paste as a preset. */
export async function saveRangePreset(input: RangePresetInput, text: string): Promise<RangePreset | null> {
  const body = await send(BASE, "POST", { ...input, text });
  return readPresetCatalogue({ presets: [body.preset] })?.presets[0] ?? null;
}

/** Change a preset's name and tags. Its hands never change: a new range is a new preset. */
export async function updateRangePreset(id: string, input: RangePresetInput): Promise<void> {
  await send(`${BASE}/${encodeURIComponent(id)}?game=${encodeURIComponent(input.game)}`, "PUT", input);
}

/** Take a preset out of the catalogue. Solves already queued with it keep their range. */
export async function deleteRangePreset(game: string, id: string): Promise<void> {
  await send(`${BASE}/${encodeURIComponent(id)}?game=${encodeURIComponent(game)}`, "DELETE");
}
