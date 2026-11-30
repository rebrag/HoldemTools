// src/pages/handhistory/players/PlayerFormFields.tsx
// The player form itself - photo row, name, notes, the error line and the
// full-size photo lightbox - driven by usePlayerEditor. Shared by the drawer
// (dark glass) and the Players page's detail view (light card), so the two
// are one form in two palettes rather than two forms. The host owns what
// differs: its own frame, and where Save / Delete sit.
import React from "react";
import { ZoomIn } from "lucide-react";
import PlayerAvatar from "@/components/PlayerAvatar";
import PlayerPhotoLightbox from "./PlayerPhotoLightbox";
import type { PlayerEditor } from "./usePlayerEditor";

type Tone = "dark" | "light";

const TONES: Record<
  Tone,
  {
    field: string;
    label: string;
    hint: string;
    help: string;
    link: string;
    danger: string;
    error: string;
    avatarRing: string;
    focusRing: string;
  }
> = {
  dark: {
    field:
      "w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white placeholder:text-slate-500 transition-colors focus:outline-none focus:border-accent/50 focus:ring-2 focus:ring-accent/40",
    label: "text-slate-300",
    hint: "text-slate-500",
    help: "text-slate-400",
    link: "text-accent hover:brightness-110",
    danger: "text-rose-300 hover:text-rose-200",
    error: "border-rose-400/20 bg-rose-400/10 text-rose-300",
    avatarRing: "ring-white/20",
    focusRing: "focus-visible:ring-accent/60",
  },
  light: {
    field:
      "w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 transition-colors focus:outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-200",
    label: "text-gray-700",
    hint: "text-gray-400",
    help: "text-gray-500",
    link: "text-emerald-700 hover:text-emerald-600",
    danger: "text-rose-600 hover:text-rose-500",
    error: "border-rose-200 bg-rose-50 text-rose-700",
    avatarRing: "ring-emerald-200",
    focusRing: "focus-visible:ring-emerald-400",
  },
};

interface Props {
  editor: PlayerEditor;
  /** "dark" for ResponsiveDrawer's glass panel (default), "light" for a white
   *  card on the page. */
  tone?: Tone;
}

const PlayerFormFields: React.FC<Props> = ({ editor, tone = "dark" }) => {
  const t = TONES[tone];
  const {
    current,
    name,
    setName,
    notes,
    setNotes,
    busy,
    error,
    hasPhoto,
    photoOpen,
    setPhotoOpen,
    fileInputRef,
    pickPhoto,
    handlePhotoPicked,
    removePhoto,
  } = editor;

  return (
    <>
      {/* ── Photo ─────────────────────────────────────────────────── */}
      <div className="flex items-center gap-4">
        {/* With a photo the avatar opens it full size - that is what a
            photo is for. Without one it opens the picker. Changing an
            existing photo moved to the text link beside "Remove photo". */}
        <button
          type="button"
          onClick={hasPhoto ? () => setPhotoOpen(true) : pickPhoto}
          disabled={busy === "photo"}
          aria-label={hasPhoto ? "View photo" : "Add photo"}
          className={`group relative shrink-0 rounded-full focus:outline-none focus-visible:ring-2 ${t.focusRing}`}
        >
          <PlayerAvatar player={current} name={name} size="lg" className={t.avatarRing} />
          {/* Hover/press overlay makes the avatar's tap affordance
              explicit. Always faintly visible when no photo. */}
          <span
            className={`absolute inset-0 flex items-center justify-center rounded-full bg-black/45 text-[10px] font-semibold text-white transition-opacity ${
              busy === "photo"
                ? "opacity-100"
                : hasPhoto
                  ? "opacity-0 group-hover:opacity-100"
                  : "opacity-80"
            }`}
          >
            {busy === "photo" ? (
              "Uploading…"
            ) : hasPhoto ? (
              <ZoomIn className="h-5 w-5" aria-hidden="true" />
            ) : (
              "📷 Add"
            )}
          </span>
        </button>
        <div className={`min-w-0 text-xs ${t.help}`}>
          <p>
            {hasPhoto
              ? "Tap the photo to see it full size."
              : "A face photo makes the same player easy to spot next session."}
          </p>
          {hasPhoto && (
            <div className="mt-1 flex gap-3">
              <button
                type="button"
                onClick={pickPhoto}
                disabled={busy != null}
                className={`underline underline-offset-2 transition-colors disabled:opacity-40 ${t.link}`}
              >
                {busy === "photo" ? "Uploading…" : "Change photo"}
              </button>
              <button
                type="button"
                onClick={() => void removePhoto()}
                disabled={busy != null}
                className={`underline underline-offset-2 transition-colors disabled:opacity-40 ${t.danger}`}
              >
                {busy === "removePhoto" ? "Removing…" : "Remove photo"}
              </button>
            </div>
          )}
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => void handlePhotoPicked(e.target.files?.[0])}
        />
      </div>

      {/* ── Name / notes ──────────────────────────────────────────── */}
      <label className="mt-4 flex flex-col gap-1">
        <span className={`text-xs font-medium ${t.label}`}>Name</span>
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Jonathan"
          maxLength={100}
          className={t.field}
        />
      </label>
      <label className="mt-3 flex flex-col gap-1">
        <span className={`text-xs font-medium ${t.label}`}>
          Notes <span className={t.hint}>(only you see these)</span>
        </span>
        <textarea
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder="Sunglasses, limps everything, overfolds rivers…"
          rows={3}
          maxLength={4000}
          className={`${t.field} resize-none`}
        />
      </label>

      {error && (
        <p role="alert" className={`mt-3 rounded-lg border px-3 py-2 text-xs ${t.error}`}>
          {error}
        </p>
      )}

      <PlayerPhotoLightbox
        open={photoOpen}
        player={current}
        onClose={() => setPhotoOpen(false)}
      />
    </>
  );
};

export default PlayerFormFields;
