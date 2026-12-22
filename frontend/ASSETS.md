# Homepage art

The files live in `public/home/`, and `src/pages/home/media.ts` is the only code that names them.
They are the noir set made with Higgsfield on 2026-12-22 ("What was made" below); before that they were drawn placeholders.

## Swapping a file in

1. Save the new file over the placeholder, with the same name and size.
2. Bump `MEDIA_VERSION` in `src/pages/home/media.ts`. Browsers keep these files for a day, and the version is part of every URL.
3. If a name, size or frame count changed, change its entry in the same file.
4. Run `npx playwright test e2e/home-page.spec.ts`. It fails if a file the config names is missing.

`node scripts/make-home-placeholders.mjs --force` draws the placeholders again and **overwrites the real art**; it is there for a slot that has no picture yet.

Two scripts cut a download to its slot with Playwright's Chromium, for a machine with no ffmpeg ("Without ffmpeg" below); the ffmpeg commands at the end do the same and encode better.

## The files

| File (in `public/home/`) | Dimensions | Aspect | Format | Target size | Used for |
|---|---|---|---|---|---|
| `hero-loop.mp4` | 1280 x 720 | 16:9 | MP4, H.264, no audio, 24 fps, 6 to 10 s, seamless loop | 1.5 MB or less | Behind the hero, desktop only |
| `hero-poster-desktop.webp` | 1280 x 720 | 16:9 | WebP | 60 KB or less | First frame of the loop; shown until it plays, and under reduced motion |
| `hero-poster-mobile.webp` | 720 x 1080 | 2:3 | WebP | 45 KB or less | Hero background on phones |
| `equity.webp` | 1200 x 900 | 4:3 | WebP | 90 KB or less | Inside the Equity card |
| `bankroll.webp` | 1200 x 900 | 4:3 | WebP | 90 KB or less | Inside the Bankroll card |
| `course.webp` | 1200 x 900 | 4:3 | WebP | 90 KB or less | Inside the Course card |
| `flop-deal/desktop/frame-001.webp` to `frame-060.webp` | 1280 x 720 | 16:9 | WebP | 25 KB each, 1.5 MB in all | Scroll moment, 768px and wider |
| `flop-deal/mobile/frame-001.webp` to `frame-036.webp` | 720 x 900 | 4:5 | WebP | 14 KB each, 0.5 MB in all | Scroll moment on phones |
| `flop-deal-still-desktop.webp` | 1280 x 720 | 16:9 | WebP | 60 KB or less | Replaces the scroll moment under reduced motion and Data Saver |
| `flop-deal-still-mobile.webp` | 720 x 900 | 4:5 | WebP | 45 KB or less | The same, on phones |

So there are **eight things to generate**: six stills (the hero keyframe, the hero for phones, the flop deal's first and last frames, and the three tool pictures) and up to two clips (the flop deal, and the hero loop if it is not made from its still).
The frames are cut from the flop deal clip; the stills of the flop deal are its last frame, generated sharp.

## The look

One shoot, decided 2026-12-22: **cinematic noir**. A private high-stakes game in a dark room, photoreal, shot like a film still.

- **Light.** One low lamp over the table, haze in its beam, deep shadows everywhere else.
- **Colour.** Emerald felt and emerald rim light (the brand's `#10b981`), against warm amber from the lamp and from brass and gold on the chips. The shadows fall off to the page's near-black navy (`#020617`), so a picture's edges disappear into the page.
- **People.** Hands and silhouettes only: a dealer's hands, players as backlit shapes, faces out of frame or out of focus. Never a readable face.
- **Cards.** Real faces are welcome now (the earlier set forbade them). No text, no logos, no brand names on chips or cards.

## How each one is shown

The art is meant to be seen: it is no longer under a scrim.

- **Hero loop.** Fills a desktop's first screen. Darkened only on the left half, where the headline is; the solver grid card covers the middle of the right half. So the lamp belongs about 43% of the way across, where it shows between the headline and the card at every width, and a silhouette at the far right edge, where it shows past the card. The loop in place is cut from the keyframe with `--crop 0.2,0,0.97,0.77`, which puts them there. Slow movement only. Nothing else moves over it: the streaks that used to cross the hero came off, since they read as an effect laid on a photograph.
- **Hero on phones.** Its own 2:3 still, not a crop: the lamp at the very top, the table in the lower half. A phone's hero runs well past its first screen, so the picture covers the first screen only (`HeroBackdrop`), under a 60% scrim with the copy over it; the table then sits behind the buttons and the figures.
- **Tool pictures.** Shown at 70% in the card's background, clear in the upper right and gone by the lower left. Put the subject in the upper right; leave the lower left dark.
- **Flop deal.** Runs up to 80rem wide (nearly the window's width on a laptop) with every edge faded into the page, one frame per step of scroll. Phones get a 4:5 crop from the middle of the frame, so the three cards must land inside the middle 45% of the width. Locked-off camera: any camera move reads as jitter when it is scrubbed back and forth.

## Generating with Higgsfield

Order matters, because stills are cheap and clips are not.

1. **The hero keyframe first, as a still** (16:9). Everything else takes its light and palette from it, so settle it before anything moves.
2. **Every other still**, each with the approved keyframe as a reference (`medias: [{role: "image", value: <its job id>}]`): the three tool pictures, the hero for phones, and the flop deal's first frame.
3. **The flop deal's last frame as a still too**, with the first frame as its reference and "the exact same shot a few seconds later" in the prompt. A still gets three named cards right; a clip asked to turn them over on its own often does not.
4. **The flop deal clip last**, from the first frame (`start_image`) to the last (`end_image`), with no audio (`generate_audio: false`): the page plays none.

Read the model's price before each call (`estimate_image_cost`, `estimate_video_cost`) and stop at the cap agreed for the job (60 credits on 2026-12-22).

What the prices were that day, on an Ultra plan in its trial:

| What | Model | Credits |
|---|---|---|
| A still, any aspect | Seedream 5.5 (`auto`) | 1.5 |
| A 5 s clip at 480p, which is a draft | Seedance 2.5 (`auto`) | 15 |
| A 4 s clip at 720p | Seedance 2.5 | 28 |
| An 8 s clip at 720p | Seedance 2.5 | 56 |
| The 1080p render of a 5 s draft | Seedance 2.5 | 80 |

The cheaper clip models that take a first and a last frame (Seedance 2.0 Mini and Cinema Studio Video, 5 credits for 5 s) were refused: the trial does not cover them. Nothing is charged for a refusal.

## What was made

28.5 credits in all on 2026-12-22. The originals are not in the repository (4 MB each); they stay in the Higgsfield account under these job ids.

| Slot | What it is | Job id |
|---|---|---|
| Hero loop and desktop poster | The keyframe still, 2720 x 1536 | `a3ad7a4d-d13c-493b-9ced-0662996b57ca` |
| Hero on phones | A portrait still, 1664 x 2496 | `e7cac255-b851-4730-a07d-32fdf846d5d7` |
| Equity | A player peeking at two face-down cards | `e0eca855-e4fa-4027-83af-2ea7e13369ea` |
| Bankroll | Three chip stacks, a silhouette behind | `f3dea9af-3362-4254-b4bb-00c9c9242279` |
| Course | A dealer's hand spreading a deck | `6e9d119f-15b1-46a1-a4ef-9f949392c5a3` |
| Flop deal, first frame | The empty felt | `28205760-955b-49a7-80a1-31a648eb7d79` |
| Flop deal, last frame, and both stills | A, K, 7 face up | `0ced814b-c3e6-42b5-9c3d-25cd2e35719e` |
| Flop deal frames | A 5 s clip, 854 x 480 | `ecdf542d-875c-4ce9-8d2f-4327f2cffaf7` |

Two things about that set are compromises, and both are a matter of credits:

- **The flop deal clip is a 480p draft**, so its frames are enlarged one and a half times to their 1280 x 720 slot and are soft. Its 1080p render was quoted at 80 credits. The clip's last frames do not land exactly on the sharp last-frame still (the cards sit about 20px off), so the still is not blended into the sequence: `cut-home-clip.mjs frames` was run with neither `--start-still` nor `--end-still`.
- **The hero loop is not a generated clip.** It is the keyframe with a slow push in and back and haze drifting through the lamp's light, made by `cut-home-clip.mjs drift`, so it is as sharp as the still and has no seam, but the dealer's hands do not move. A generated 4 s loop at 720p is 28 credits: give the keyframe as both `start_image` and `end_image` and it closes on its own first frame.

An equity picture of ace-king against queens was made first (`ff55efdd-eb34-4aa9-8166-3f7662e7ec31`) and set aside: real cards behind the card's own drawn cards read as clutter.

## Prompts

Every prompt ends with the same style paragraph, so the set looks like one shoot.
Each block is ready to paste as it is.

### Hero keyframe and loop (still 16:9, then video 16:9, 6 to 10 s)

Still:

```text
Wide cinematic still of a private high-stakes poker game in a dark room, seen from a low angle just above the rail of an oval table. Deep emerald felt fills the lower frame. One low brass lamp hangs over the centre of the table, its warm amber beam cutting through thin haze. In the centre and to the right, tall stacks of poker chips with gold and emerald edges catch the light, and a dealer's hands rest on the felt beside a deck, the dealer's body lost in shadow above the wrists. At the far right edge, the backlit silhouette of one seated player, shoulders and the outline of a head only, no visible face. The left third of the frame is almost empty: dark felt falling off into black. Photoreal, shot on a 50mm anamorphic lens, shallow depth of field, film grain, emerald and warm amber against near-black navy shadows (#020617), edges of the frame falling to black. No readable faces, no text, no logos, no brand names, no watermarks.
```

Loop, with the still as its first frame:

```text
The scene holds almost still. Haze drifts slowly through the lamp's beam, the light on the chips shimmers faintly, the dealer's fingers shift slightly on the felt, the silhouetted player breathes. Very slow, even push-in of the camera, a few centimetres over the whole shot, no cuts, no new objects entering. The left third of the frame stays dark and empty. Photoreal, 50mm anamorphic, shallow depth of field, film grain, emerald and warm amber against near-black navy shadows. No readable faces, no text, no logos.
```

Still for phones (2:3), with the keyframe as a reference:

```text
The same scene as the reference image, reframed as a tall portrait shot: match its table, emerald felt, brass pendant lamp, warm amber light, haze, colour palette and film look exactly. The brass lamp is small and hangs at the very top edge of the frame, centred. Below it a tall, soft cone of hazy amber light falls through a dark, quiet, almost empty upper half of the frame. The oval poker table sits in the lower half: emerald felt, the dealer's two hands resting beside a deck of cards just below the middle of the frame, the dealer's body dissolved into shadow, tall stacks of gold-and-emerald poker chips to the right of the hands, and the padded rail curving across the bottom. A faint backlit silhouette of one seated player at the right edge, no visible face. Low contrast and near-black navy in the upper half, the edges of the frame falling to black. Photoreal, 50mm anamorphic lens, shallow depth of field, subtle film grain. No readable faces, no text, no logos, no watermarks.
```

### Flop deal (two stills 16:9, then video 16:9, 5 s)

First frame:

```text
Top-down three-quarter view of the centre of a poker table: deep emerald felt lit by one warm amber lamp from above, haze in the light. At the top edge of the frame a dealer's hands hold a deck of cards just above the felt, the wrists in dark sleeves, nothing of the dealer above them. The centre of the felt is empty. Low stacks of gold-and-emerald chips sit out of focus in the bottom corners. Photoreal, 50mm lens, shallow depth of field, film grain, emerald and warm amber against near-black navy shadows (#020617), edges of the frame falling to black. No faces, no text, no logos, no watermarks.
```

Last frame, with the first frame as a reference:

```text
The exact same shot as the reference image a few seconds later: identical camera, table, emerald felt, lighting, chips in the two bottom corners and dealer's hands at the top edge holding the deck. The only change: the flop has been dealt. Three playing cards now lie face up in a neat horizontal row in the exact centre of the felt, close together with small even gaps, all three inside the middle third of the frame's width, upright and facing the camera: on the left the ace of spades, in the middle the king of hearts, on the right the seven of diamonds. Standard white poker cards, correctly drawn, crisp indices, sharp focus, each casting a soft shadow on the felt, lit by the warm amber lamp. Everything else unchanged. Photoreal, 50mm lens, subtle film grain. No faces, no other cards on the felt, no text other than the card indices, no logos, no watermarks.
```

Clip, from the first frame to the last:

```text
The dealer's hands deal the flop: three cards slide one at a time from the deck onto the centre of the felt, face down, side by side with small even gaps, all three inside the middle of the frame. Then one hand turns the three cards face up in a single smooth spread, left to right: ace of spades, king of hearts, seven of diamonds, crisp and correctly drawn. The hands withdraw to the top edge and the cards rest. Even pace across five seconds. Locked-off camera: no pan, no zoom, no cuts. Photoreal, shallow depth of field, film grain, emerald and warm amber against near-black navy shadows. No faces, no text other than the card indices, no logos.
```

### Equity (image, 4:3)

```text
Close, low cinematic still across the emerald felt of a player checking their hole cards. On the right side of the frame, vertically centred, two playing cards lie face down on the felt, their backs a dark emerald pattern with a thin gold border; a player's thumb bends up just the near corner of the two cards to peek, the other fingers shielding them, the rest of the player lost in shadow. Behind the hand, out of focus, two short stacks of gold-and-emerald poker chips catch warm amber rim light. No card faces are readable: the card on the page draws its own cards over this picture, and real ones behind them read as clutter. The whole left half and the bottom of the frame are dark empty felt falling off to near-black. Photoreal, macro lens, very shallow depth of field, subtle film grain. No faces, no text, no logos, no watermarks.
```

### Bankroll (image, 4:3)

```text
Close cinematic still of poker chips on emerald felt: three stacks rising in height from left to right in the upper right of the frame, gold and emerald edges, the tallest in sharp focus with warm amber lamp light along its rim, a few loose chips spilled at its base, the backlit silhouette of a seated player far behind, completely out of focus. The left side and the bottom of the frame are dark empty felt. Photoreal, macro lens, shallow depth of field, film grain, emerald and warm amber against near-black navy shadows (#020617). No faces, no text, no numbers on the chips, no logos, no watermarks.
```

### Course (image, 4:3)

```text
Close cinematic still of a dealer's hand spreading a deck of cards in a long even ribbon across emerald felt, the ribbon running toward the upper right of the frame, card backs in a dark emerald pattern with a thin gold border, the last few cards turned face up. Warm amber lamp light from above, haze. The dealer is only a hand and a dark sleeve. The left side and the bottom of the frame are dark empty felt. Photoreal, macro lens, shallow depth of field, film grain, emerald and warm amber against near-black navy shadows (#020617). No faces, no text other than the card indices, no logos, no watermarks.
```

## Without ffmpeg

Both scripts run from `frontend/` and write straight into `public/home/` at the sizes `media.ts` declares.

```sh
node scripts/install-home-art.mjs equity equity.png
node scripts/install-home-art.mjs hero-poster-mobile hero-mobile.png
node scripts/install-home-art.mjs flop-deal-still-desktop deal-end.png
node scripts/install-home-art.mjs flop-deal-still-mobile deal-end.png
```

A still to its slot, cut the way `object-fit: cover` would; `--focus x,y` moves the cut along the side that is cropped.

```sh
node scripts/cut-home-clip.mjs frames deal.mp4
```

The flop deal clip to its 60 desktop and 36 phone frames. `--start-still` and `--end-still` cross-fade a sharp picture in at either end, which only helps when the clip really starts and ends on it.

```sh
node scripts/cut-home-clip.mjs drift hero.png --crop 0.2,0,0.97,0.77 --seconds 10 --kbps 1150
```

The hero loop from its still, and the desktop poster as the loop's first frame. `--sheet out.png` writes eight frames of it to look at instead. The haze's places are written for the keyframe above (`HAZE` in the script); another picture needs them moved.

```sh
node scripts/cut-home-clip.mjs loop hero.mp4 --pingpong
```

The hero loop from a generated clip. Chromium's recorder writes Baseline H.264 at a bitrate it only aims for; with ffmpeg at hand, the commands below make a better file.

## ffmpeg

Run these from `frontend/`, with the downloads saved as `hero.mp4`, `deal.mp4`, `equity.png`, `bankroll.png` and `course.png` in that folder.
Each command is one line, so it works in PowerShell and in a Unix shell.
A higher `-crf` or a lower `-quality` makes a smaller file.

### Hero loop and its posters

If the clip already loops cleanly:

```sh
ffmpeg -y -i hero.mp4 -an -vf "fps=24,scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720" -c:v libx264 -profile:v high -pix_fmt yuv420p -crf 28 -preset slow -movflags +faststart public/home/hero-loop.mp4
```

If it does not, play it forward and then backward, which always joins up:

```sh
ffmpeg -y -i hero.mp4 -an -filter_complex "[0:v]fps=24,scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,split[a][b];[b]reverse[r];[a][r]concat=n=2:v=1[v]" -map "[v]" -c:v libx264 -profile:v high -pix_fmt yuv420p -crf 28 -preset slow -movflags +faststart public/home/hero-loop.mp4
```

The desktop poster has to be the loop's first frame, or the start of the video shows as a jump:

```sh
ffmpeg -y -i public/home/hero-loop.mp4 -frames:v 1 -c:v libwebp -quality 75 public/home/hero-poster-desktop.webp
```

```sh
ffmpeg -y -i hero.mp4 -frames:v 1 -vf "scale=720:1080:force_original_aspect_ratio=increase,crop=720:1080" -c:v libwebp -quality 75 public/home/hero-poster-mobile.webp
```

### Flop deal frames

The rate is the number of frames divided by the clip's length: 60 frames from 5 s is `fps=60/5`.
Change the `5` if the clip is longer or shorter.
`-f image2` matters: without it ffmpeg writes one animated WebP.

```sh
ffmpeg -y -i deal.mp4 -an -vf "fps=60/5,scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720" -frames:v 60 -c:v libwebp -quality 70 -f image2 public/home/flop-deal/desktop/frame-%03d.webp
```

```sh
ffmpeg -y -i deal.mp4 -an -vf "fps=36/5,scale=720:900:force_original_aspect_ratio=increase,crop=720:900" -frames:v 36 -c:v libwebp -quality 65 -f image2 public/home/flop-deal/mobile/frame-%03d.webp
```

Check that both folders are full (60 and 36 files).
If the clip gave fewer, set `count` in `media.ts` to what is there and delete any placeholder frames left over.

The stills are the end of the deal, with all three cards face up (change `4.8` to the moment that looks best):

```sh
ffmpeg -y -ss 4.8 -i deal.mp4 -frames:v 1 -vf "scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720" -c:v libwebp -quality 78 public/home/flop-deal-still-desktop.webp
```

```sh
ffmpeg -y -ss 4.8 -i deal.mp4 -frames:v 1 -vf "scale=720:900:force_original_aspect_ratio=increase,crop=720:900" -c:v libwebp -quality 78 public/home/flop-deal-still-mobile.webp
```

### Tool pictures

The same command for each, changing the name:

```sh
ffmpeg -y -i equity.png -frames:v 1 -vf "scale=1200:900:force_original_aspect_ratio=increase,crop=1200:900" -c:v libwebp -quality 78 public/home/equity.webp
```
