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

/** The share of the sidebar's height the felt may take before it yields to
 *  the seat table and the report under it, the panel padding it sits inside,
 *  and the widest it is ever drawn. */
const TABLE_SHARE_H = 0.36;
const TABLE_PANEL_PAD = 16;
const TABLE_MAX_W = 460;

export const tableWidthFor = (columnW: number, columnH: number): number =>
  Math.max(
    0,
    Math.min(columnW - TABLE_PANEL_PAD, TABLE_MAX_W, Math.round(columnH * TABLE_SHARE_H * TABLE_ASPECT))
  );
