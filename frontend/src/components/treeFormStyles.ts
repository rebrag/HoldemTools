// src/components/treeFormStyles.ts
//
// Style tokens of the tree forms: the hold'em panel (TreeBuilding), the
// Pot-Limit Omaha form, the board they share (BoardField) and the pages that
// host them, so a fieldset sitting beside one matches without re-deriving
// anything. A module of its own because the board is imported BY the panel:
// tokens exported from the panel would make that a circle.

export const inputCls =
  "w-full rounded-md border border-slate-700 bg-slate-950/60 px-1.5 py-1 text-xs text-slate-100 " +
  "placeholder:text-slate-600 transition-colors " +
  "hover:border-slate-600 focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500/40";

export const buttonCls =
  "inline-flex items-center justify-center gap-1.5 rounded-md border border-slate-700 " +
  "bg-slate-800/70 px-2 py-1 text-[11px] font-medium text-slate-200 transition-colors " +
  "hover:border-slate-500 hover:bg-slate-700/70 active:bg-slate-700 " +
  "disabled:cursor-not-allowed disabled:opacity-40";

/** A field's small uppercase heading. */
export const fieldLabelCls = "text-[10px] font-medium uppercase tracking-wide text-slate-500";
