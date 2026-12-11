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
2. Remove the quality loss on large pictures: send big PNGs at full size (raise the server limit, or split the picture so only the mark area is sent and the rest is kept on the phone) instead of re-encoding or shrinking the whole picture.
   **Done in code (2026-12-12), not yet in a release build:** a PNG or WebP over 4 MB is sent as its bottom-right corner only (at least 768 px, `src/lib/upload-corner.ts`), with the full size and the corner's offset. The server cleans it in a full-size frame, so the mark is predicted at its real spot, and returns the corner; the app pastes it back with Skia. Checked in Expo Go against a local server: a 4.2 MB 2752×1536 PNG came back at full size with the mark gone and every pixel outside it unchanged. Large JPEGs still use the old path (re-encode, then shrink). The app needs a new APK (Skia is native) after the server change is deployed.
3. Make every failure clear (offline, timeout, rate-limited, no mark found, unsafe to repair), so the person always knows whether their picture was cleaned.

*Done when:* all Phase 1 images clean correctly through the installed APK, at their original size and format.

## Phase 3: Clean on the phone (no server needed)

1. Run the same engine on the phone: mark detection plus MI-GAN fill, using ONNX Runtime for React Native. This needs a development build, not Expo Go.
2. Keep the server as a fallback for phones that are too slow or low on memory.
3. Benchmark speed and memory on a low-end Android phone.

*Done when:* the Phase 1 set passes offline on the phone, and pictures never leave the device.

## Phase 4: Speed and everyday polish

1. Speed up the full-image search (about 20 to 30 s today when the corner search misses), for example by checking the usual corners at all scales first.
2. Polish batch, ZIP and save to folder: progress, retry and cancel, and running in the background with the screen off.
3. Accessibility, dark mode, and small screens.

## Phase 5: Release

1. Version numbers, signed release builds, and crash and error reporting without uploading any images.
2. Google Play internal testing, then a production listing with an honest description of what the app does.
3. Rerun the Phase 1 check on every release candidate.
