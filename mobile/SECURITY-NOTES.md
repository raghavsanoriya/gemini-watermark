# Mobile security notes

Review date: 2026-12-10

- The app uploads only a user-selected image to the fixed HTTPS GemClean API origin. It does not accept user-controlled URLs.
- Client-side upload size is capped at 4 MB and the server independently validates size, declared type, magic bytes, and decoded pixel count.
- Cleaned responses are capped at 48 MB before being written to the app cache.
- No account, token, analytics SDK, or persistent personal-data store is present.
- Android permissions are limited to selecting and saving photos; microphone access is explicitly disabled.
- `npm audit --omit=dev` reports one moderate `minimatch` denial-of-service advisory through Expo's build-time `@expo/fingerprint` tooling. The suggested remediation is an incompatible downgrade to Expo 52, so it is deferred pending an Expo SDK 58-compatible patched dependency. There are no high or critical findings.
- Registry verification passed for all 457 installed packages; 181 packages also supplied attestations.
- ZIP imports are untrusted input. The picked archive (at most 200 MB) is read from the app cache in 1 MB pieces and never held in memory whole. Only PNG, JPG, WebP and HEIC entries are inflated, at most 50 per archive, 40 MB each and 300 MB in total, counted on the bytes actually inflated rather than the sizes the archive declares. Entry paths are shown as names only and never used as file paths: each picture is written under an app-chosen name in its own cache folder, which is deleted with the batch. The picker's cache copy of the archive is deleted after reading. `lib/zipImages.ts` holds these checks.
- Batches clean one picture at a time and honour the server's 429 `Retry-After`, so a batch cannot be used to exceed the server's rate limit.
- "Save to folder" writes only to a folder the person picks in the system folder picker.
