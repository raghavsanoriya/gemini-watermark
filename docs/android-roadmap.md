# GemClean Android: roadmap to a dependable product

**The rule above everything else:** GemClean exists to remove the visible Gemini watermark. A build that doesn't remove it is useless, however good the rest is. Every phase ends with proof that the mark comes off.

## Where things stand (2026-12-11)

- **Removal works today.** The cleaning server (`gemini-watermark-gamma.vercel.app/api/clean/`) found and removed the mark in the demo image in about 18 s. The output matches the reference clean image (corner difference 0.66, against 8.46 for the marked original). The website does the same in the browser.
- **The app doesn't clean on the phone.** Every picture is uploaded to that server. With no network, or if the server is down or rate-limited, the app removes nothing.
- **Large pictures get degraded.** Uploads are capped at 4 MB and 24 MP. Bigger pictures are re-encoded as JPEG, and as a last resort scaled down, before cleaning. Large Gemini PNGs (2K and 4K) can come back smaller or lossy.
- **Not tested yet:** a new APK from the latest code (batch, ZIP, save to folder, green redesign). Only an earlier APK was ever tested on the emulator.

## Phase 1: Prove removal, and keep proving it

**Status (2026-12-12):** the check exists (`npm run test:removal`, see `src/removal-check/`). On the engine: **38 of 38 marked pictures cleaned and 20 of 20 unmarked pictures left alone** (first run, 2026-12-11: 29 of 38). `REMOVAL_CROPS=all` saves a before/after crop of every case to `reports/removal/crops/` for checking by eye.

What was fixed:

- **Wrong removal strength** (688×384 blotch, 2816×1536 dark ghost, and the light screenshot at 2048 left at 27%): the engine sometimes solved at 1.3× or 0.85× strength. Gemini stamps at full strength, so the result is now re-solved at 1.0 when that leaves no light or dark sparkle, or else at the strength that clears it (judged by the mark's edges, which the background's own brightness doesn't fool).
- **Faint marks over text not found** (light screenshots at 1024 and 2048): a white mark on near-white, crossed by text and ruled lines, now counts as found when it brightens every sparkle edge and a full-strength removal cancels them. Unmarked pictures never come close.
- **Wrong mark size** (bright photo at 1024): when the engine guesses a non-standard size (50 px) and the search finds a clearly better 48 px fit, the search wins.
- **Content-aware fill wrongly rejected** (dark screenshot at 2752, JPEG photo at 2048): the safety check treated a navy or orange background coming back as damage. It now compares against the band around the mark.

Known faint traces, within the limits but visible at 3× zoom: exact removal on a near-black corner magnifies 8-bit rounding into a slightly lighter square, and a photo shrunk to half size keeps a faint ring.

The test marks are stamped with the engine's own alpha maps. Real Gemini downloads at 688×384 and 2816×1536 should still confirm those sizes.

1. Build a test set of real Gemini outputs: every aspect ratio, 1K, 2K and 4K, the 48 px and 96 px marks, light, dark and busy corners, re-saved JPEGs, screenshots, collages with several marks, and images with no mark.
2. Add a removal check script: send each image through the API (and the website engine) and score the mark area against a known clean version. Clean images must come back unchanged.
3. Run it in CI, and before every APK or web release. **A release is blocked if any marked image keeps its mark.**

*Done when:* the test set passes at 100% on marked images, with zero changes to unmarked ones.

## Phase 2: Make the current app reliable end to end

1. Build the APK from `main` and install it on the emulator. Clean the Phase 1 images as single files, as a batch, and from a ZIP, and save to the gallery and to a folder. Check every output.
2. Remove the quality loss on large pictures. **Done:** a picture over 4 MB is sent as its bottom-right corner only (at least 768 px, `src/lib/upload-corner.ts`) with the full size and the corner's offset. The server cleans it in a full-size frame, so the mark is predicted at its real spot, and returns the corner; the app pastes it back with Skia. PNG and WebP are pasted into the file itself; JPEG and HEIC are first drawn upright into a lossless copy, so a camera rotation flag cannot misplace the corner. If the corner holds no mark, the whole picture is scanned as before (re-encoded or shrunk to fit), so a mark elsewhere is still found. Known limit: a large collage with a mark in the corner *and* elsewhere gets only the corner mark removed. Pictures over 24 MP are still shrunk.
3. Make every failure clear. **Done (already in the app):** offline, timeout, rate-limited (with a countdown), no mark found, and "likely mark left: removing it would damage the picture" each have their own message, on single pictures and batch rows.

Output format: results are always saved as lossless PNG at full size, also for JPEG input, so cleaning never adds compression loss. (The original wording asked for the original format; a re-encoded JPEG would lose quality.)

*Done when:* all Phase 1 images clean correctly through the installed APK, at their original size.

## Phase 3: Clean on the phone (no server needed)

**Measured, not built (2026-12-12).** The engine is plain JavaScript and would run in Hermes, but a phone runs JavaScript without a JIT. Timed on this PC with JIT turned off (`node --jitless`), cleaning a 2752×1536 picture took **195 s instead of 9 s**. Hermes is somewhat faster than that, and phones are several times slower than a PC, so on-device cleaning would take minutes per picture, before the MI-GAN fill. The server stays the cleaner.

What would make it possible: the engine's hot loops (alpha solve, template search, gradient scores) ported to native code (C++ or Rust through a native module), with ONNX Runtime for MI-GAN. That is its own project; the Phase 1 check would prove it.

## Phase 4: Speed and everyday polish

1. **Done:** faster cleaning. A clear 48 or 96 px mark where Gemini puts it is removed straight from the corner search, skipping the engine's catalog pass, which took 15 s on a textured 1K photo; the follow-up pass that looks for more marks (collages) skips the slow adaptive search. A 1024×1024 photo went from 19 s to 3.8 s, 2752×1536 from 8.9 s to about 5.6 s; the whole removal check from 493 s to 358 s, with the same 38/38 and 20/20 results.
2. Batch, ZIP and folder: progress, retry and cancel were already in place. **Done:** the screen now stays on while a picture or batch is cleaning (Android pauses an app whose screen sleeps). Cleaning with the screen off would need a foreground service, which a server round trip of seconds per picture does not justify.
3. Accessibility: every control already has its role, label, state and a focus ring. Small screens: the layout wraps (fixed for the batch bar earlier). **Not done:** a dark theme; the app is light-only by design for now.

## Phase 5: Release

1. **Done:** versioning and signing are handled by EAS (`production` profile: signed AAB, version code raised on every build). Crash reporting: none, by choice; see `docs/android-release.md`.
2. **Ready for the owner:** the store listing, data safety answers and content rating are written in `docs/android-release.md`; the privacy policy is live on the website at `/privacy/` and linked from the app. Creating the Play Console account, uploading the AAB and running the required closed test need the owner's account.
3. **Done:** `npm run release:check` runs lint, typecheck, unit tests and the removal check; the API run and device test are listed in the release guide.
