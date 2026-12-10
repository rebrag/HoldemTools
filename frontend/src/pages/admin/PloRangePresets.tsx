// src/pages/admin/PloRangePresets.tsx
//
// /admin/plo-ranges: where a preflop solver's Pot-Limit Omaha ranges are
// pasted in and become presets a postflop tree can start from. URL-only (no
// navbar slot), and the API decides who may change anything: the list is
// readable by any signed-in account and says whether the caller can edit
// (`canEdit`), which is what every control here is drawn from.
//
// A range is tens of thousands of weighted hands, about a megabyte of text.
// The page never tries to understand it: the API reads the paste (two export
// formats and the stored form, backend/Services/RangeText.cs), says what it
// holds, and stores it; this page sends the text and shows the answer. A text
// that large is also never put into a textarea - a megabyte in an input is a
// frozen tab on a phone - so a file or a big paste is held in memory and shown
// as its first line and its size.
import React, { useCallback, useEffect, useRef, useState } from "react";
import type { User } from "firebase/auth";
import {
  nameFromFile,
  presetRoleLabel,
  presetTags,
  presetWidth,
  roleFromName,
  type RangePreset,
  type RangePresetCatalogue,
} from "@/lib/solver/rangePresets";
import {
  checkRangeText,
  deleteRangePreset,
  fetchRangePresets,
  saveRangePreset,
  updateRangePreset,
  type RangePresetInput,
  type RangePreview,
} from "@/lib/solver/rangePresetsApi";

const GAME = "plo";
/** Past this, a text is held in memory and not shown in the box. */
const SHOW_CHARS = 20_000;

const inputCls =
  "w-full rounded-md border border-slate-700 bg-slate-950/60 px-2 py-1.5 text-sm text-slate-100 " +
  "placeholder:text-slate-600 transition-colors hover:border-slate-600 " +
  "focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500/40";
const buttonCls =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 " +
  "px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:border-slate-500 " +
  "hover:bg-slate-700/70 disabled:cursor-not-allowed disabled:opacity-40";
const primaryCls =
  "inline-flex items-center justify-center rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold " +
  "text-white shadow transition-colors hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50";
const labelCls = "text-[10px] font-medium uppercase tracking-wide text-slate-500";
const cardCls = "rounded-xl border border-white/10 bg-slate-900/60 p-3 sm:p-4";

/** The tags as the form holds them: text, with "" for "any". */
interface TagDraft {
  name: string;
  role: string;
  position: string;
  vsPosition: string;
  tableSize: string;
  stackBb: string;
}

const emptyTags = (): TagDraft => ({
  name: "",
  role: "open",
  position: "",
  vsPosition: "",
  tableSize: "",
  stackBb: "",
});

const tagsOf = (p: RangePreset): TagDraft => ({
  name: p.name,
  role: p.role,
  position: p.position ?? "",
  vsPosition: p.vsPosition ?? "",
  tableSize: p.tableSize ? String(p.tableSize) : "",
  stackBb: p.stackBb ? String(p.stackBb) : "",
});

const toInput = (t: TagDraft): RangePresetInput => ({
  game: GAME,
  name: t.name.trim(),
  role: t.role,
  position: t.position || null,
  vsPosition: t.vsPosition || null,
  tableSize: t.tableSize ? Number(t.tableSize) : null,
  stackBb: t.stackBb.trim() ? Number(t.stackBb) : null,
});

const TagFields: React.FC<{
  value: TagDraft;
  onChange: (next: TagDraft) => void;
  catalogue: RangePresetCatalogue;
  disabled?: boolean;
  idPrefix: string;
}> = ({ value, onChange, catalogue, disabled, idPrefix }) => {
  const set = (key: keyof TagDraft, v: string) => onChange({ ...value, [key]: v });
  const select = (key: keyof TagDraft, label: string, options: [string, string][]) => (
    <label className="flex min-w-0 flex-col gap-1">
      <span className={labelCls}>{label}</span>
      <select
        value={value[key]}
        disabled={disabled}
        onChange={(e) => set(key, e.target.value)}
        data-testid={`${idPrefix}-${key}`}
        className={inputCls}
      >
        {options.map(([id, text]) => (
          <option key={id} value={id}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );
  const seats: [string, string][] = [["", "Any"], ...catalogue.positions.map((p): [string, string] => [p, p])];
  return (
    <div className="grid gap-2 sm:grid-cols-6">
      <label className="flex min-w-0 flex-col gap-1 sm:col-span-3">
        <span className={labelCls}>Name</span>
        <input
          type="text"
          value={value.name}
          maxLength={60}
          disabled={disabled}
          placeholder="e.g. BTN raise 23%"
          onChange={(e) => set("name", e.target.value)}
          data-testid={`${idPrefix}-name`}
          className={inputCls}
        />
      </label>
      <div className="sm:col-span-3">
        {select(
          "role",
          "How the player entered the pot",
          catalogue.roles.map((r): [string, string] => [r, presetRoleLabel(r)])
        )}
      </div>
      <div className="sm:col-span-2">{select("position", "Seat", seats)}</div>
      <div className="sm:col-span-2">{select("vsPosition", "Against", seats)}</div>
      <div>
        {select("tableSize", "Table", [
          ["", "Any"],
          ...[2, 3, 4, 5, 6, 7, 8, 9].map((n): [string, string] => [String(n), `${n}-handed`]),
        ])}
      </div>
      <label className="flex min-w-0 flex-col gap-1">
        <span className={labelCls}>Depth (bb)</span>
        <input
          type="text"
          inputMode="decimal"
          value={value.stackBb}
          disabled={disabled}
          placeholder="Any"
          onChange={(e) => set("stackBb", e.target.value)}
          data-testid={`${idPrefix}-stackBb`}
          className={`${inputCls} tabular-nums`}
        />
      </label>
    </div>
  );
};

const previewText = (p: RangePreview): string =>
  `${p.formatLabel}: ${p.hands.toLocaleString("en-US")} hands, ` +
  `${p.combos.toLocaleString("en-US", { maximumFractionDigits: 1 })} combos, ` +
  `${p.pctOfHands.toFixed(2)}% of all hands` +
  (p.zeroWeight > 0 ? ` (${p.zeroWeight.toLocaleString("en-US")} listed at zero and left out)` : "");

const PloRangePresets: React.FC<{ user: User | null }> = ({ user }) => {
  const signedIn = !!user;
  const [catalogue, setCatalogue] = useState<RangePresetCatalogue | null>(null);
  const [loaded, setLoaded] = useState(false);

  const [text, setText] = useState("");
  const [source, setSource] = useState<string | null>(null);
  const [tags, setTags] = useState<TagDraft>(emptyTags);
  const [preview, setPreview] = useState<RangePreview | null>(null);
  const [busy, setBusy] = useState<"check" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [editing, setEditing] = useState<{ id: string; tags: TagDraft } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [rowBusy, setRowBusy] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    const c = await fetchRangePresets(GAME);
    setCatalogue(c);
    setLoaded(true);
  }, []);
  useEffect(() => {
    if (signedIn) void refresh();
  }, [signedIn, refresh]);

  /** Take a text in, from a file or a paste, and ask the API what it is. */
  const take = async (next: string, from: string | null) => {
    setText(next);
    setSource(from);
    setPreview(null);
    setError(null);
    setNotice(null);
    if (from) {
      const name = nameFromFile(from);
      setTags((t) => ({ ...t, name: t.name.trim() ? t.name : name, role: roleFromName(from) ?? t.role }));
    }
    if (next.trim()) await check(next);
  };

  const check = async (value: string) => {
    setBusy("check");
    setError(null);
    try {
      setPreview(await checkRangeText(GAME, value));
    } catch (e) {
      setPreview(null);
      setError(e instanceof Error ? e.message : "The range could not be read.");
    } finally {
      setBusy(null);
    }
  };

  const clear = () => {
    setText("");
    setSource(null);
    setPreview(null);
    setError(null);
    if (fileRef.current) fileRef.current.value = "";
  };

  const save = async () => {
    setBusy("save");
    setError(null);
    setNotice(null);
    try {
      const saved = await saveRangePreset(toInput(tags), text);
      setNotice(`Saved ${saved?.name ?? tags.name.trim()}${saved ? `: ${presetWidth(saved)}` : ""}.`);
      clear();
      setTags(emptyTags());
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "The preset could not be saved.");
    } finally {
      setBusy(null);
    }
  };

  const rowAction = async (run: () => Promise<void>) => {
    setRowBusy(true);
    setRowError(null);
    try {
      await run();
      setEditing(null);
      setDeleting(null);
      await refresh();
    } catch (e) {
      setRowError(e instanceof Error ? e.message : "That did not go through.");
    } finally {
      setRowBusy(false);
    }
  };

  if (!signedIn) {
    return (
      <div className="mx-auto max-w-3xl px-3 py-6 text-sm text-slate-300" data-testid="presets-signed-out">
        Sign in to see the Pot-Limit Omaha range presets.
      </div>
    );
  }

  const canEdit = catalogue?.canEdit === true;
  const large = text.length > SHOW_CHARS;
  const canSave = canEdit && !busy && text.trim().length > 0 && tags.name.trim().length > 0;

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4 px-3 py-4 text-slate-100" data-testid="presets-page">
      <header>
        <h1 className="text-lg font-semibold">Pot-Limit Omaha range presets</h1>
        <p className="mt-1 text-xs leading-snug text-slate-400">
          Whole preflop ranges out of a preflop solver. A preset can be picked for a seat on{" "}
          <a href="/solver" className="text-emerald-300 underline-offset-2 hover:underline">
            the solver
          </a>{" "}
          in place of a typed range, and a recorded hand&apos;s solve starts from the one that fits
          how each player entered the pot.
        </p>
      </header>

      {loaded && !catalogue && (
        <p className={`${cardCls} text-sm text-slate-300`} data-testid="presets-unavailable">
          Range presets could not be loaded. They may not be switched on for this site yet.
        </p>
      )}

      {catalogue && canEdit && (
        <section className={cardCls} data-testid="presets-add">
          <h2 className="text-sm font-semibold">Add a range</h2>
          <p className="mt-1 text-[11px] leading-snug text-slate-400">
            Choose the file MonkerSolver exported, or paste its text. Two layouts are read: one hand
            a line as <code className="text-emerald-200">AhKh3s2s,0.02,-232</code> (hand, weight,
            EV), and one line of <code className="text-emerald-200">AhKh3s2s@2</code> (hand, percent)
            separated by commas. Every hand is written out; a hand that is left out is not in the
            range.
          </p>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input
              ref={fileRef}
              type="file"
              accept=".txt,.csv,text/plain"
              className="hidden"
              data-testid="presets-file"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void file.text().then((t) => take(t, file.name));
              }}
            />
            <button type="button" className={buttonCls} disabled={!!busy} onClick={() => fileRef.current?.click()}>
              Choose a file
            </button>
            {text && (
              <button type="button" className={buttonCls} disabled={!!busy} onClick={clear}>
                Clear
              </button>
            )}
            <span className="text-[11px] text-slate-500">or paste below</span>
          </div>

          {large ? (
            <div
              className="mt-2 rounded-md border border-slate-700 bg-slate-950/60 p-2 text-xs text-slate-300"
              data-testid="presets-held"
            >
              <p>
                {source ?? "Pasted text"}: {text.length.toLocaleString("en-US")} characters.
              </p>
              <p className="mt-1 truncate font-mono text-[11px] text-slate-500">{text.slice(0, 160)}</p>
            </div>
          ) : (
            <textarea
              value={text}
              rows={4}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              disabled={!!busy}
              placeholder="AhAs3s2s,1,8023&#10;AhKh3s2s,0.02,-232"
              onChange={(e) => {
                setText(e.target.value);
                setSource(null);
                setPreview(null);
              }}
              onPaste={(e) => {
                // A whole range never goes into the box: it is held and checked.
                const pasted = e.clipboardData.getData("text");
                if (pasted.length > SHOW_CHARS) {
                  e.preventDefault();
                  void take(pasted, null);
                }
              }}
              aria-label="Range text"
              data-testid="presets-text"
              className={`${inputCls} mt-2 min-h-[5.5rem] resize-y font-mono text-xs leading-snug`}
            />
          )}

          {preview && (
            <p
              className="mt-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-xs text-emerald-100"
              data-testid="presets-preview"
            >
              {previewText(preview)}
            </p>
          )}
          {error && (
            <p
              className="mt-2 rounded-md border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-xs text-red-200"
              data-testid="presets-error"
            >
              {error}
            </p>
          )}
          {notice && (
            <p
              className="mt-2 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5 text-xs text-emerald-200"
              data-testid="presets-notice"
            >
              {notice}
            </p>
          )}

          <div className="mt-3">
            <TagFields value={tags} onChange={setTags} catalogue={catalogue} disabled={!!busy} idPrefix="presets-new" />
          </div>
          <p className="mt-2 text-[11px] leading-snug text-slate-500">
            Only the name and how the player entered the pot are needed. Leave the rest on Any and a
            hand picks between ranges by their width: the widest raise for a late seat, the widest
            call for the big blind, the tightest otherwise. Tag a seat, an opponent, a table or a
            depth to make a range that seat&apos;s own.
          </p>

          <div className="mt-3 flex items-center justify-end gap-2">
            <button
              type="button"
              className={buttonCls}
              disabled={!!busy || !text.trim()}
              onClick={() => void check(text)}
              data-testid="presets-check"
            >
              {busy === "check" ? "Reading…" : "Check"}
            </button>
            <button
              type="button"
              className={primaryCls}
              disabled={!canSave}
              onClick={() => void save()}
              data-testid="presets-save"
            >
              {busy === "save" ? "Saving…" : "Save preset"}
            </button>
          </div>
        </section>
      )}

      {catalogue && (
        <section className={cardCls} data-testid="presets-list">
          <h2 className="text-sm font-semibold">
            {catalogue.presets.length === 0
              ? "No presets yet"
              : `${catalogue.presets.length} preset${catalogue.presets.length === 1 ? "" : "s"}`}
          </h2>
          {!canEdit && (
            <p className="mt-1 text-[11px] text-slate-500" data-testid="presets-read-only">
              Only an admin can add or change presets.
            </p>
          )}
          {rowError && (
            <p className="mt-2 text-xs text-red-300" data-testid="presets-row-error">
              {rowError}
            </p>
          )}
          <ul className="mt-2 divide-y divide-white/10">
            {catalogue.presets.map((p) => (
              <li key={p.id} className="py-2.5" data-testid="preset-row" data-preset={p.id}>
                {editing?.id === p.id ? (
                  <div className="flex flex-col gap-2">
                    <TagFields
                      value={editing.tags}
                      onChange={(next) => setEditing({ id: p.id, tags: next })}
                      catalogue={catalogue}
                      disabled={rowBusy}
                      idPrefix="presets-edit"
                    />
                    <div className="flex justify-end gap-2">
                      <button type="button" className={buttonCls} disabled={rowBusy} onClick={() => setEditing(null)}>
                        Cancel
                      </button>
                      <button
                        type="button"
                        className={primaryCls}
                        disabled={rowBusy || !editing.tags.name.trim()}
                        onClick={() => void rowAction(() => updateRangePreset(p.id, toInput(editing.tags)))}
                        data-testid="presets-edit-save"
                      >
                        Save
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-slate-100">{p.name}</p>
                      <p className="text-[11px] text-slate-400">
                        {presetTags(p)} · {presetWidth(p)} · {p.hands.toLocaleString("en-US")} hands
                      </p>
                    </div>
                    {canEdit &&
                      (deleting === p.id ? (
                        <div className="flex items-center gap-2 text-[11px] text-slate-300">
                          <span>Delete it? Solves already queued keep their range.</span>
                          <button
                            type="button"
                            className={buttonCls}
                            disabled={rowBusy}
                            onClick={() => void rowAction(() => deleteRangePreset(GAME, p.id))}
                            data-testid="presets-delete-confirm"
                          >
                            Delete
                          </button>
                          <button type="button" className={buttonCls} disabled={rowBusy} onClick={() => setDeleting(null)}>
                            Keep
                          </button>
                        </div>
                      ) : (
                        <div className="flex shrink-0 gap-2">
                          <button
                            type="button"
                            className={buttonCls}
                            onClick={() => {
                              setDeleting(null);
                              setEditing({ id: p.id, tags: tagsOf(p) });
                            }}
                            data-testid="presets-edit"
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            className={buttonCls}
                            onClick={() => {
                              setEditing(null);
                              setDeleting(p.id);
                            }}
                            data-testid="presets-delete"
                          >
                            Delete
                          </button>
                        </div>
                      ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
};

export default PloRangePresets;
