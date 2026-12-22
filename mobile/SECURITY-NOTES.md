# Mobile security notes

Review date: 2026-12-22

- The app uploads only a user-selected image to the fixed HTTPS GemClean API origin. It does not accept user-controlled URLs.
- Client-side upload size is capped at 4 MB and the server independently validates size, declared type, magic bytes, and decoded pixel count.
- Cleaned responses are capped at 128 MB before being written to the app cache.
- No account, token, analytics SDK, or persistent personal-data store is present.
- Pictures are chosen in the system photo picker and saved through MediaStore, neither of which needs photo-library access. Camera, microphone, photo-library read and draw-over-other-apps permissions are blocked in `app.json`; storage access is declared only up to Android 12L.
- `npm audit` reports 15 advisories (13 high, 2 moderate), all in build-time Expo tooling: `plist` through `@expo/config-plugins`, and `minimatch` through `@expo/fingerprint`. Neither is part of the app bundle, and the offered fix is a breaking downgrade of Expo, so they wait for an Expo SDK 58 update.
- ZIP imports are untrusted input. The picked archive is read from the app cache in 1 MB pieces and never held in memory whole. Only PNG, JPG, WebP and HEIC entries are inflated. The number of pictures and their total size are not capped, so a very large archive can fill the phone's storage; one picture may be at most 128 MB, counted on the bytes actually inflated rather than the sizes the archive declares. Entry paths are shown as names only and never used as file paths: each picture is written under an app-chosen name in its own cache folder, which is deleted with the batch. The picker's cache copy of the archive is deleted after reading. `lib/zipImages.ts` holds these checks.
- Batches clean one picture at a time with no pause and no limit on their number. The server has no rate limit unless `GEMCLEAN_RATE_LIMIT` is set; if it answers 429, that picture is marked failed and can be retried. Each server instance cleans one picture at a time and answers 503 when its line is full; the app asks again by itself for about 30 seconds.
- "Save to folder" and "Download as ZIP" write only to a folder the person picks in the system folder picker.
