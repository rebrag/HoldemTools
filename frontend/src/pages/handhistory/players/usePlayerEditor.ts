// src/pages/handhistory/players/usePlayerEditor.ts
// The player form's state and its writes, in one place: name, notes, photo
// upload (downscaled client-side before the authenticated multipart PUT),
// photo removal, save and delete. Two surfaces render it - the drawer
// (PlayerEditorDrawer: create, and edit from a hand's player chip) and the
// Players page's in-place detail view (PlayerDetail) - through the shared
// PlayerFormFields, so neither owns a second copy of the API calls, the busy
// states or the error copy.
//
// A write that fails is a toast (`lib/toast.ts`), raised here so both surfaces
// say it the same way: it is drawn above every drawer, and nothing in the form
// moves to make room for it. So is "Player deleted", since a delete takes the
// form away on both surfaces. A save says so where the form is: the detail
// view's button reads "Saved", and the drawer closes.
import { useEffect, useRef, useState } from "react";
import { mutatePlayers } from "@/hooks/usePlayers";
import { toast } from "@/lib/toast";
import { failureReason } from "@/lib/failureReason";
import {
  createPlayer,
  deletePlayer,
  deletePlayerPhoto,
  updatePlayer,
  uploadPlayerPhoto,
  type Player,
} from "@/lib/playersApi";

// Downscale to a small JPEG before upload: phones shoot 10MB+ photos, and the
// server (which stores bytes verbatim in v1) caps uploads at 5MB. 1024px keeps
// the enlarged view crisp on a 3x phone screen (a 512px photo scaled up to a
// 390px-wide viewport reads soft) at roughly 150-300KB. `from-image` applies
// EXIF rotation so portrait phone shots don't upload sideways. Falls back to
// the original file when decoding fails (e.g. an already-small image in an
// odd container).
async function downscalePhoto(file: File, maxDim = 1024): Promise<Blob> {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error("encode failed"))),
        "image/jpeg",
        0.85
      )
    );
  } catch {
    return file;
  }
}

export type PlayerEditorBusy = null | "save" | "photo" | "removePhoto" | "delete";

export interface PlayerEditorOptions {
  /** Existing player to edit, or null to create a new one. */
  player: Player | null;
  /** The form re-seeds from `player` each time this turns true, and never
   *  while it stays true (re-syncing mid-edit would fight the user's typing).
   *  The drawer passes its `open`. A host that is simply mounted per player
   *  (the detail view, keyed by player id) leaves it at the default. */
  active?: boolean;
  /** Hands the player appears in, for the delete confirmation's wording. */
  handCount?: number;
  /** After a successful save (create or update). */
  onSaved?: (saved: Player) => void;
  /** After a confirmed, successful delete. */
  onDeleted?: (id: string) => void;
}

export interface PlayerEditor {
  /** The saved row being edited: `player`, a row created mid-visit (so a photo
   *  can be attached to a brand-new player), or null before the first save. */
  current: Player | null;
  name: string;
  setName: (next: string) => void;
  notes: string;
  setNotes: (next: string) => void;
  busy: PlayerEditorBusy;
  /** Something the form itself is missing: today only the name a new player
   *  needs before a photo can be attached. A request that failed is a toast,
   *  never this. */
  error: string | null;
  /** A name is typed and nothing is in flight. */
  canSave: boolean;
  /** The typed name or notes differ from the saved row. */
  dirty: boolean;
  hasPhoto: boolean;
  /** The full-size photo lightbox. Hosts built on ResponsiveDrawer read this to
   *  stand their own Escape handling down while it is up. */
  photoOpen: boolean;
  setPhotoOpen: (open: boolean) => void;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  pickPhoto: () => void;
  handlePhotoPicked: (file: File | undefined) => Promise<void>;
  removePhoto: () => Promise<void>;
  save: () => Promise<void>;
  /** Confirms, then deletes. */
  remove: () => Promise<void>;
}

export function usePlayerEditor({
  player,
  active = true,
  handCount,
  onSaved,
  onDeleted,
}: PlayerEditorOptions): PlayerEditor {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(player?.name ?? "");
  const [notes, setNotes] = useState(player?.notes ?? "");
  const [busy, setBusy] = useState<PlayerEditorBusy>(null);
  const [error, setError] = useState<string | null>(null);
  const [current, setCurrent] = useState<Player | null>(player);
  const [photoOpen, setPhotoOpen] = useState(false);

  useEffect(() => {
    if (!active) return;
    setCurrent(player);
    setName(player?.name ?? "");
    setNotes(player?.notes ?? "");
    setBusy(null);
    setError(null);
    setPhotoOpen(false);
    // Re-seed only when (re)activated; re-syncing while active would fight edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const canSave = name.trim().length > 0 && busy == null;
  const dirty =
    name.trim() !== (current?.name ?? "") ||
    (notes.trim() || null) !== (current?.notes || null);

  const save = async () => {
    if (!canSave) return;
    setBusy("save");
    setError(null);
    try {
      const saved = current
        ? await updatePlayer(current.id, { name: name.trim(), notes: notes.trim() || null })
        : await createPlayer(name.trim(), notes.trim() || undefined);
      mutatePlayers([saved]);
      // An update settles the form on what the server stored, which is what
      // lets a host that stays open (the detail view) read `dirty` as false
      // again. A create is left alone: its host closes on onSaved, and
      // flipping `current` here would redraw it as an edit form on the way out.
      if (current) {
        setCurrent(saved);
        setName(saved.name);
        setNotes(saved.notes ?? "");
      }
      onSaved?.(saved);
    } catch (e) {
      toast.error("Could not save the player", { description: failureReason(e) });
    } finally {
      setBusy(null);
    }
  };

  // Photo actions need a saved row; for a brand-new player we create it from
  // the typed name first, then attach the photo, so "add player with photo"
  // is one visit instead of two.
  const ensureSaved = async (): Promise<Player | null> => {
    if (current) return current;
    if (!name.trim()) {
      setError("Give the player a name first.");
      return null;
    }
    const created = await createPlayer(name.trim(), notes.trim() || undefined);
    mutatePlayers([created]);
    setCurrent(created);
    return created;
  };

  const handlePhotoPicked = async (file: File | undefined) => {
    if (!file || busy) return;
    setBusy("photo");
    setError(null);
    try {
      const target = await ensureSaved();
      if (!target) return;
      const blob = await downscalePhoto(file);
      const saved = await uploadPlayerPhoto(target.id, blob);
      mutatePlayers([saved]);
      setCurrent(saved);
    } catch (e) {
      toast.error("Could not upload the photo", { description: failureReason(e) });
    } finally {
      setBusy(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const removePhoto = async () => {
    if (!current?.hasPhoto || busy) return;
    setBusy("removePhoto");
    setError(null);
    try {
      await deletePlayerPhoto(current.id);
      const next: Player = { ...current, hasPhoto: false, photoUpdatedAt: null };
      mutatePlayers([next]);
      setCurrent(next);
    } catch (e) {
      toast.error("Could not remove the photo", { description: failureReason(e) });
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!current || busy) return;
    const kept =
      handCount != null && handCount > 0
        ? ` Hands they appear in are kept (the name stays on them).`
        : "";
    if (!window.confirm(`Delete ${current.name}? This can't be undone.${kept}`)) return;
    setBusy("delete");
    setError(null);
    try {
      await deletePlayer(current.id);
      mutatePlayers([], [current.id]);
      toast.success("Player deleted");
      onDeleted?.(current.id);
    } catch (e) {
      toast.error("Could not delete the player", { description: failureReason(e) });
    } finally {
      setBusy(null);
    }
  };

  return {
    current,
    name,
    setName,
    notes,
    setNotes,
    busy,
    error,
    canSave,
    dirty,
    hasPhoto: !!current?.hasPhoto,
    photoOpen,
    setPhotoOpen,
    fileInputRef,
    pickPhoto: () => fileInputRef.current?.click(),
    handlePhotoPicked,
    removePhoto,
    save,
    remove,
  };
}
