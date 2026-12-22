# Homepage art

Everything here is a placeholder until the final files are made.
The files live in `public/home/`, and `src/pages/home/media.ts` is the only code that names them.

## Swapping a file in

1. Save the new file over the placeholder, with the same name and size.
2. Bump `MEDIA_VERSION` in `src/pages/home/media.ts`. Browsers keep these files for a day, and the version is part of every URL.
3. If a name, size or frame count changed, change its entry in the same file.
4. Run `npx playwright test e2e/home-page.spec.ts`. It fails if a file the config names is missing.

`node scripts/make-home-placeholders.mjs --force` draws the placeholders again and overwrites whatever is there.

## The files

| File (in `public/home/`) | Dimensions | Aspect | Format | Target size | Used for |
|---|---|---|---|---|---|
| `hero-loop.mp4` | 1280 x 720 | 16:9 | MP4, H.264, no audio, 24 fps, 6 to 10 s, seamless loop | 1.5 MB or less | Behind the hero, desktop only |
| `hero-poster-desktop.webp` | 1280 x 720 | 16:9 | WebP | 60 KB or less | First frame of the loop; shown until it plays, and under reduced motion |
| `hero-poster-mobile.webp` | 720 x 1080 | 2:3 | WebP | 45 KB or less | Hero background on phones |
| `equity.webp` | 1200 x 900 | 4:3 | WebP | 90 KB or less | Inside the Equity card |
| `bankroll.webp` | 1200 x 900 | 4:3 | WebP | 90 KB or less | Inside the Bankroll card |
| `course.webp` | 1200 x 900 | 4:3 | WebP | 90 KB or less | Inside the Course card |
| `card-turn/desktop/frame-001.webp` to `frame-060.webp` | 1280 x 720 | 16:9 | WebP | 25 KB each, 1.5 MB in all | Scroll moment, 768px and wider |
| `card-turn/mobile/frame-001.webp` to `frame-036.webp` | 720 x 900 | 4:5 | WebP | 14 KB each, 0.5 MB in all | Scroll moment on phones |
| `card-turn-still-desktop.webp` | 1280 x 720 | 16:9 | WebP | 60 KB or less | Replaces the scroll moment under reduced motion and Data Saver |
| `card-turn-still-mobile.webp` | 720 x 900 | 4:5 | WebP | 45 KB or less | The same, on phones |

So there are **five things to generate**: the hero loop, the card turn clip, and the three pictures.
The posters, frames and stills are cut from the two clips with the commands below.

## How each one is shown

- **Hero loop.** Darkened a lot, most on the left where the headline is. Keep the interest on the right and the movement slow. The solver grid sits over the right half, so nothing there should ask to be looked at.
- **Tool pictures.** Shown at 35% opacity in the card's background, fading out toward the lower left. Put the subject in the upper right.
- **Card turn.** The edges fade into the page. Keep the card centred, with room on every side, so the 4:5 phone crop holds it.

## Prompts

Every prompt ends with the same style paragraph, so the set looks like one shoot.
Each block is ready to paste as it is.

### Hero loop (video, 16:9, 1080p, 5 s or longer)

```text
Slow drifting macro shot across the edge of a dark poker table: soft out-of-focus emerald points of light float in the background, a few blurred poker chips rest at the far right, fine dust moves gently through the light. Very slow, continuous, even camera drift with no cuts. The left half of the frame stays almost empty and dark. The first and last frames match, for a seamless loop. Cinematic, near-black navy background (#020617), soft emerald rim light (#10b981), shallow depth of field, large areas of empty space for text. No people, no hands, no text, no logos, no readable card faces, no charts or grids.
```

### Card turn (video, 16:9, 1080p, 5 s)

```text
A single playing card floats upright in the exact centre of the frame and turns over once around its vertical axis, slowly and at an even speed, over five seconds. It starts with its back facing the camera, a plain dark back with a subtle geometric emerald pattern, passes edge-on at the halfway point, and ends with its other side facing the camera: completely blank, dark and satin smooth, with a faint emerald glow. Locked-off camera, no cuts, no zoom, the whole card in frame at all times with generous empty space around it. Cinematic, near-black navy background (#020617), soft emerald rim light (#10b981) along the card's edges, shallow depth of field, empty space for text. No people, no hands, no text, no logos, no numbers, no suits, no readable card faces, no charts or grids.
```

### Equity (image, 4:3)

```text
Two playing cards standing face to face at a slight angle, seen from behind so only their plain dark backs are visible, placed in the upper right of the frame, a thin line of emerald light in the gap between them. The left side and the bottom of the frame are empty and dark. Cinematic still, near-black navy background (#020617), soft emerald rim light (#10b981), shallow depth of field, large areas of empty space for text. No people, no hands, no text, no logos, no readable card faces, no charts or grids.
```

### Bankroll (image, 4:3)

```text
Three stacks of plain, unmarked dark poker chips rising in height from left to right, placed in the upper right of the frame, the tallest stack in sharp focus and the others falling softly out of focus. The left side and the bottom of the frame are empty and dark. Cinematic still, near-black navy background (#020617), soft emerald rim light (#10b981) on the chip edges, shallow depth of field, large areas of empty space for text. No people, no hands, no text, no numbers, no logos, no readable card faces, no charts or grids.
```

### Course (image, 4:3)

```text
A neat fan of five playing cards seen from behind, plain dark backs only, rising like steps toward the upper right of the frame, the nearest card in sharp focus. The left side and the bottom of the frame are empty and dark. Cinematic still, near-black navy background (#020617), soft emerald rim light (#10b981), shallow depth of field, large areas of empty space for text. No people, no hands, no text, no logos, no readable card faces, no charts or grids.
```

## ffmpeg

Run these from `frontend/`, with the downloads saved as `hero.mp4`, `turn.mp4`, `equity.png`, `bankroll.png` and `course.png` in that folder.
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

### Card turn frames

The rate is the number of frames divided by the clip's length: 60 frames from 5 s is `fps=60/5`.
Change the `5` if the clip is longer or shorter.
`-f image2` matters: without it ffmpeg writes one animated WebP.

```sh
ffmpeg -y -i turn.mp4 -an -vf "fps=60/5,scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720" -frames:v 60 -c:v libwebp -quality 70 -f image2 public/home/card-turn/desktop/frame-%03d.webp
```

```sh
ffmpeg -y -i turn.mp4 -an -vf "fps=36/5,scale=720:900:force_original_aspect_ratio=increase,crop=720:900" -frames:v 36 -c:v libwebp -quality 65 -f image2 public/home/card-turn/mobile/frame-%03d.webp
```

Check that both folders are full (60 and 36 files).
If the clip gave fewer, set `count` in `media.ts` to what is there and delete any placeholder frames left over.

The stills, taken a little before the card is edge-on (change `1.9` to the moment that looks best):

```sh
ffmpeg -y -ss 1.9 -i turn.mp4 -frames:v 1 -vf "scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720" -c:v libwebp -quality 78 public/home/card-turn-still-desktop.webp
```

```sh
ffmpeg -y -ss 1.9 -i turn.mp4 -frames:v 1 -vf "scale=720:900:force_original_aspect_ratio=increase,crop=720:900" -c:v libwebp -quality 78 public/home/card-turn-still-mobile.webp
```

### Tool pictures

The same command for each, changing the name:

```sh
ffmpeg -y -i equity.png -frames:v 1 -vf "scale=1200:900:force_original_aspect_ratio=increase,crop=1200:900" -c:v libwebp -quality 78 public/home/equity.webp
```
