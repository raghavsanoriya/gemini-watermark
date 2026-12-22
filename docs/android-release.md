# GemClean Android: release guide

Everything needed to ship a Play Store release. Steps marked **(you)** need the owner's own accounts.

## Before every release

1. `npm run release:check`: lint, typecheck, unit tests, and the Gemini mark removal check (the release gate; about 8 minutes).
2. With the release candidate's server deployed, run the removal check against it:
   `REMOVAL_API_URL=https://gemini-watermark-gamma.vercel.app/api/clean/ npm run test:removal`
   (pictures over 4 MB go through the corner upload).
3. Build and install the APK on the emulator, then clean a picture under 4 MB, one over 4 MB, a batch and a ZIP, and save to the gallery and to a folder.
   Press Back on each screen: it should stop a scan, ask before an unsaved result is lost, and leave the app only from the start screen.

## Builds

- Test APK: `cd mobile && npx eas-cli build -p android --profile preview`
- Store bundle (AAB): `cd mobile && npx eas-cli build -p android --profile production`
  - EAS signs it with the project's remote upload key and raises the version code on each build (`autoIncrement`, `appVersionSource: remote`).
  - Raise `expo.version` in `mobile/app.json` (shown to users) for each public release.
- Upload the AAB in Play Console, or `npx eas-cli submit -p android` once a Play service-account key is set up **(you)**.

## Play Console (you)

1. Create a developer account (one-time fee) and accept the agreements.
2. Create the app: name **GemClean**, free, app, package `com.raghavsanoriya.gemclean`.
3. Start with **Internal testing**, then Closed testing; new personal accounts must run a closed test with testers for a period before Production.
4. Fill in the listing, data safety and content rating below.

## Store listing

- **App name:** GemClean: Gemini watermark remover
- **Short description (80):** Remove the visible Gemini sparkle mark from your own AI pictures.
- **Full description:**

  GemClean removes the visible Gemini watermark (the sparkle in the corner) from pictures you made with Google Gemini.

  - Exact removal: GemClean knows the shape and strength of Gemini's mark and reverses it, so the picture underneath comes back instead of a blurred patch. Where the exact result would leave a trace, a content-aware fill repairs just the mark area.
  - Full size: Gemini pictures keep their size. For large pictures, usually only the marked corner is sent. If no mark is found there, the whole picture is sent, compressed or scaled down to fit.
  - One or many: clean one picture, many at once from your gallery, or a whole ZIP of pictures. Save to your gallery or a folder, share, or download more than 5 pictures as one ZIP.
  - Private: pictures are cleaned in memory on the GemClean server and never stored. No account, no ads, no analytics.

  Needs an internet connection. Only edit pictures you own or have the right to edit. GemClean removes the visible mark only; it does not remove Google's invisible SynthID watermark.

- **Category:** Photography
- **Privacy policy URL:** https://raghavsanoriya.github.io/gemini-watermark/privacy/
- **Graphics:** 512×512 icon (`mobile/assets/icon.png`), a 1024×500 feature graphic, and at least 2 phone screenshots (home, a before/after result).

## Data safety answers

- **Data collected:** Photos (App activity: none).
  - Photos: **collected** (uploaded to the server), **not shared**, **processed ephemerally** (not stored), **required** (the app cannot clean without it), purpose: **App functionality**.
- **Encrypted in transit:** Yes (HTTPS).
- **Users can request deletion:** not applicable; nothing is stored.
- **No** location, contacts, identifiers, analytics, crash data or ads data are collected by the app.
- The server does not keep client IP addresses (unless `GEMCLEAN_RATE_LIMIT` is set); the host (Vercel) keeps standard request logs, covered by the privacy policy.

## Content rating

Questionnaire: utility/photo editing app, no user-generated content shared with others, no violence, no gambling → expected rating **Everyone**.

## Crash and error reporting

None in the app, by choice: adding a crash service needs an account and its own privacy disclosure. Server errors are logged by the server without images. Revisit if crash rates on real devices need watching.
