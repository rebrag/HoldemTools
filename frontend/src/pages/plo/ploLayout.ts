// src/pages/plo/ploLayout.ts
//
// What /solutions/plo's panels share that is not a component: an action's
// colour and the table's size. Kept out of the component files so those stay
// fast-refreshable.
import { TABLE_ASPECT } from "@/components/PokerTable";
import { getColorForAction } from "@/lib/solver/utils";
import { paletteLabel, type SpotAction } from "@/lib/plo/spot";

/** The site's action palette, so a PLO bet is the colour the same-sized
 *  hold'em bet is on /solutions. */
export const colorOf = (action: SpotAction): string => getColorForAction(paletteLabel(action));

/** The share of a column's height the table may take before it yields to the
 *  report under it, and the widest it is ever drawn. */
const TABLE_SHARE_H = 0.42;
const TABLE_MAX_W = 520;

export const tableWidthFor = (columnW: number, columnH: number): number =>
  Math.max(0, Math.min(columnW, TABLE_MAX_W, Math.round(columnH * TABLE_SHARE_H * TABLE_ASPECT)));
