# Rig Desk

A tablet workbench with two modes, chosen on the home screen:

- **Preview & edit VTuber model** — open a Live2D model ZIP, check it, make quick revisions, track your face (camera or iFacialMocap), record clips.
- **Animate your illustration** — import a layered PSD from Clip Studio, let a template animate it by layer names (hair bend, blink, breathing, look-around, bounce…), fine-tune per layer, export emote packs (GIF 112/56/28) or looping GIF / WebP / MP4.

## What it does

- **Open** a model as a ZIP, loose files, or a folder. Recent models are kept on the device and reopen offline.
- **Params**: every parameter as a slider, grouped and named from `.cdi3.json`. Drag to pin a value, tap Pin to release.
- **Parts**: hide or fade any part to see what is underneath.
- **Motion**: play motions (with loop), switch expressions, toggle idle, blink, breath, physics and pointer follow.
- **Expressions**: edit values, blend mode and fade times, or create a new one from pinned sliders.
- **Physics**: edit forces, normalization, input/output weights and pendulum points (mobility, delay, acceleration, radius) with a live shake test. Reset to the original at any time.
- **Export**: a revised ZIP (changed `physics3.json`, expressions, updated `model3.json`; every other file is copied as it was).
- **Record**: frame-perfect clips to GIF, animated WebP (both with transparency) and MP4, plus real-time recording. Pick aspect ratio, size, fps, background, and which motion to record.
- **Track**: face tracking from the front camera (MediaPipe, on-device) mapped to the standard Live2D parameters.

## Put it online (GitHub Pages)

1. Create a repository, for example `rig-desk`, and upload everything in this folder.
2. Settings → Pages → Source: *Deploy from a branch*, branch `main`, folder `/ (root)`.
3. Open `https://<your-name>.github.io/rig-desk/` on the tablet, then *Add to Home screen* / *Install app*.

Open it once while online: the app saves the Live2D Cubism Core and the face-tracking files for offline use. Face tracking needs to be started once online too.

## Change the app

Source is in `source/` (TypeScript; `src/animate/` is the Animate mode). Edit, then run `source/build.sh` (needs [bun](https://bun.sh)). After uploading a new `app.js`, change `VERSION` in `sw.js` so installed copies update.

## Licences

- Live2D Cubism Core is loaded from Live2D's own server and is © Live2D Inc. under the Live2D Proprietary Software License.
- `source/framework/` is the Live2D Cubism Web Framework, © Live2D Inc., under the Live2D Open Software License (see `LIVE2D-LICENSE.md`).
- Businesses with annual revenue of 10,000,000 JPY or more need a Cubism SDK Release License to publish content made with the SDK. Check Live2D's current terms before offering this app to others.
- Everything else in this repository was written for this project.
