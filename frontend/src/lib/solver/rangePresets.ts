// src/lib/solver/rangePresets.ts
//
// Preflop range presets: whole ranges out of a preflop solver, kept by the
// site so a postflop tree can start from one instead of from a typed
// approximation. This is the catalogue as the API lists it
// (GET /api/ranges/presets) and the one decision the frontend makes about it:
// which preset fits a seat.
//
// A preset's hands are never here. A Pot-Limit Omaha range is tens of
// thousands of weighted hands, about a megabyte written out; the catalogue
// carries a name, tags and a size, an upload names a preset by id, and the
// worker fetches the range itself (the monorepo CLAUDE.md, "Range presets").
//
// Pure and free of the API client, like the files beside it, so the specs
// load it alone. The requests are in rangePresetsApi.ts.
import type { PreflopRole } from "./defaultRanges";

export interface RangePreset {
  id: string;
  name: string;
  game: string;
  /** How a player holding this range entered the pot. */
  role: PreflopRole;
  /** The seat the range is for, in the solver's names; null: any seat. */
  position: string | null;
  /** The seat it is played against (a call or a 3-bet has one); null: any. */
  vsPosition: string | null;
  /** Players at the table it was solved for; null: any. */
  tableSize: number | null;
  /** Stack depth in big blinds it was solved at; null: any. */
  stackBb: number | null;
  /** Distinct hands with a weight above zero. */
  hands: number;
  /** The hands' weights added up. */
  combos: number;
  /** `combos` as a percent of every hand there is. */
  pctOfHands: number;
  /** Which of the text formats the paste was in. */
  format: string | null;
  updatedUtc: string | null;
}

export interface RangePresetCatalogue {
  game: string;
  /** Whether the caller may add, retag and delete presets (an admin). */
  canEdit: boolean;
  /** The roles and seats a tag may take, as the API validates them. */
  roles: PreflopRole[];
  positions: string[];
  presets: RangePreset[];
}

export const PRESET_ROLES: readonly PreflopRole[] = [
  "open",
  "flatCall",
  "threeBet",
  "threeBetCall",
  "bbDefend",
  "limp",
];

const ROLE_LABELS: Record<PreflopRole, string> = {
  open: "Raise first in",
  flatCall: "Call a raise",
  threeBet: "3-bet",
  threeBetCall: "Call a 3-bet",
  bbDefend: "Big blind defend",
  limp: "Limp",
};

export const presetRoleLabel = (role: string): string => ROLE_LABELS[role as PreflopRole] ?? role;

const asRole = (v: unknown): PreflopRole | null =>
  typeof v === "string" && (PRESET_ROLES as readonly string[]).includes(v) ? (v as PreflopRole) : null;
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** One catalogue entry, or null for something this build cannot use: no id,
 *  no name, or a role it has never heard of (which it could not pick for). */
function readPreset(raw: unknown): RangePreset | null {
  if (raw === null || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = str(o.id);
  const name = str(o.name);
  const role = asRole(o.role);
  if (!id || !name || !role) return null;
  return {
    id,
    name,
    game: str(o.game) ?? "plo",
    role,
    position: str(o.position),
    vsPosition: str(o.vsPosition),
    tableSize: num(o.tableSize),
    stackBb: num(o.stackBb),
    hands: num(o.hands) ?? 0,
    combos: num(o.combos) ?? 0,
    pctOfHands: num(o.pctOfHands) ?? 0,
    format: str(o.format),
    updatedUtc: str(o.updatedUtc),
  };
}

/** Read a catalogue response. Never throws; null for a shape that is not one. */
export function readPresetCatalogue(raw: unknown): RangePresetCatalogue | null {
  if (raw === null || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (!Array.isArray(o.presets)) return null;
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  const roles = strings(o.roles)
    .map(asRole)
    .filter((r): r is PreflopRole => r !== null);
  return {
    game: str(o.game) ?? "plo",
    canEdit: o.canEdit === true,
    roles: roles.length > 0 ? roles : [...PRESET_ROLES],
    positions: strings(o.positions),
    presets: o.presets.map(readPreset).filter((p): p is RangePreset => p !== null),
  };
}

/** "22.8% of hands": how wide a preset is, the one number a range is known by. */
export const presetWidth = (p: Pick<RangePreset, "pctOfHands">): string => `${p.pctOfHands.toFixed(1)}% of hands`;

/** The tags a preset carries, as one line: "Raise first in · BTN vs BB · 6-max · 100bb". */
export function presetTags(p: RangePreset): string {
  const seat = p.position
    ? p.vsPosition
      ? `${p.position} vs ${p.vsPosition}`
      : p.position
    : p.vsPosition
      ? `vs ${p.vsPosition}`
      : null;
  return [
    presetRoleLabel(p.role),
    seat,
    p.tableSize ? `${p.tableSize}-handed` : null,
    p.stackBb ? `${p.stackBb}bb` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** A preset as one option of a list: its name and how wide it is. */
export const presetOptionLabel = (p: RangePreset): string => `${p.name} (${presetWidth(p)})`;

/**
 * A name for a preset from the file it came in: "Raise23percent.txt" is
 * "Raise 23%", "LooseCallRFI.txt" is "Loose Call RFI". Only a starting point
 * for the name box, which is the admin's to edit.
 */
export function nameFromFile(file: string): string {
  return file
    .replace(/^.*[\\/]/, "")
    .replace(/\.[A-Za-z0-9]{1,5}$/, "")
    .replace(/[_-]+/g, " ")
    .replace(/(\d)\s*(?:percent|pct)\b/gi, "$1%")
    .replace(/(\d)\s*(?:percent|pct)(?=[A-Z])/g, "$1% ")
    .replace(/([a-z])([A-Z0-9])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

/**
 * How a player holding the range entered the pot, guessed from a file's
 * name, or null when the name does not say. Also only a starting point.
 */
export function roleFromName(file: string): PreflopRole | null {
  const name = file.toLowerCase();
  const threeBet = /3\s*-?\s*bet|three\s*-?\s*bet|reraise|re-raise/.test(name);
  const call = /call|flat|defen[dc]/.test(name);
  if (threeBet) return call ? "threeBetCall" : "threeBet";
  if (/limp/.test(name)) return "limp";
  if (call) return /\bbb\b|big\s*blind|defen[dc]/.test(name) ? "bbDefend" : "flatCall";
  if (/raise|open|rfi/.test(name)) return "open";
  return null;
}

// --------------------------------------------------------------- the picker

/** What a seat of a recorded hand needs a range for. */
export interface PresetWant {
  /** How the player entered the pot. */
  role: PreflopRole;
  /** Their seat, and the other player's, in the solver's names. */
  position: string;
  vsPosition?: string | null;
  /** Players dealt in, and the effective stack in big blinds. */
  tableSize?: number | null;
  stackBb?: number | null;
}

/**
 * The roles whose presets may stand in for a role, best first. A player who
 * 3-bet holds a tighter range than an opener, so with no 3-bet preset the
 * tightest open is the nearest thing; one who called a 3-bet opened first, so
 * their open is; the two kinds of call stand in for each other. A limp has no
 * stand-in: nothing here is a limping range.
 */
const STAND_INS: Record<PreflopRole, PreflopRole[]> = {
  open: ["open"],
  threeBet: ["threeBet", "open"],
  threeBetCall: ["threeBetCall", "open"],
  flatCall: ["flatCall", "bbDefend"],
  bbDefend: ["bbDefend", "flatCall"],
  limp: ["limp"],
};

/** The seats that open wide: the last to act before the blinds, and the small
 *  blind, who opens into one player. */
const LATE = new Set(["CO", "BTN", "SB"]);

/** A depth "fits" within a quarter of the wanted one: 100bb fits 80 to 125. */
const depthFits = (tagged: number, wanted: number): boolean => Math.abs(tagged - wanted) <= wanted * 0.25;

/**
 * How well a preset's tags fit a seat. A tag that matches counts for it, a
 * tag left out counts for nothing (the preset is for any seat, table or
 * depth), and a tag that says something else counts against it: a range
 * tagged "BTN" is a statement that it is not UTG's. The weights only order
 * the four tags - the seat matters most, then who it is against, then the
 * table, then the depth - which is the order they are given up in.
 */
function fit(p: RangePreset, want: PresetWant): number {
  const tag = (tagged: unknown, wanted: unknown, weight: number, same?: boolean): number => {
    if (tagged === null || wanted === null || wanted === undefined) return 0;
    return (same ?? tagged === wanted) ? weight : -weight;
  };
  return (
    tag(p.position, want.position, 8) +
    tag(p.vsPosition, want.vsPosition, 4) +
    tag(p.tableSize, want.tableSize, 2) +
    tag(
      p.stackBb,
      want.stackBb,
      1,
      p.stackBb !== null && want.stackBb != null ? depthFits(p.stackBb, want.stackBb) : undefined,
    )
  );
}

/**
 * The preset for a seat, or null when the catalogue has nothing for how the
 * player entered the pot (the caller then falls back to a typed range).
 *
 * Presets of the player's own role are tried first, then its stand-ins. Among
 * those the tags decide (fit, above). When the tags do not separate two - a
 * catalogue of ranges named only by their width, which is how one starts -
 * the seat does: an opener in a late seat, and a big blind calling, play the
 * widest; everyone else the tightest. A stand-in for a 3-bet is always the
 * tightest.
 */
export function pickPreset(presets: readonly RangePreset[], want: PresetWant): RangePreset | null {
  for (const role of STAND_INS[want.role] ?? [want.role]) {
    const candidates = presets.filter((p) => p.role === role);
    if (candidates.length === 0) continue;
    const standIn = role !== want.role;
    const widest =
      want.role === "threeBet" && standIn ? false : role === "open" ? LATE.has(want.position) : want.position === "BB";
    const best = Math.max(...candidates.map((p) => fit(p, want)));
    const tied = candidates
      .filter((p) => fit(p, want) === best)
      // By width, then by name so that the answer never depends on list order.
      .sort((a, b) => a.combos - b.combos || a.name.localeCompare(b.name));
    return widest ? tied[tied.length - 1] : tied[0];
  }
  return null;
}
