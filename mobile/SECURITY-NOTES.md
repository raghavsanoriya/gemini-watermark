# Mobile security notes

Review date: 2026-12-29

- The app uploads only a user-selected image to the fixed HTTPS GemClean API origin. It does not accept user-controlled URLs.
- Client-side upload size is capped at 4 MB and the server independently validates size, declared type, magic bytes, and decoded pixel count.
- Cleaned responses are capped at 48 MB before being written to the app cache.
- No account, token, analytics SDK, or persistent personal-data store is present.
- Android permissions are limited to selecting and saving photos; microphone access is explicitly disabled.
- `npm audit --omit=dev` reports one moderate `minimatch` denial-of-service advisory through Expo's build-time `@expo/fingerprint` tooling. The suggested remediation is an incompatible downgrade to Expo 52, so it is deferred pending an Expo SDK 58-compatible patched dependency. There are no high or critical findings.
- Registry verification passed for all 457 installed packages; 181 packages also supplied attestations.
