import type { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = {
  title: 'Privacy policy · GemClean',
  description: 'What the GemClean website and Android app do with your pictures: cleaned in memory, never stored.',
};

const UPDATED = '22 December 2026';

/**
 * The privacy policy for the website and the Android app, also the policy URL for the Play listing.
 * Keep it true to the code: src/server (cleaning, optional rate limit, logging) and mobile/App.tsx (uploads).
 */
export default function Privacy() {
  return (
    <main className="policy">
      <div className="container policy-body">
        <p><Link href="/">← GemClean</Link></p>
        <h1>Privacy policy</h1>
        <p className="policy-updated">Last updated {UPDATED}.</p>

        <p>GemClean removes the visible Gemini watermark from pictures. It has no accounts, no ads and no analytics. This page covers the website and the GemClean Android app.</p>

        <h2>Pictures</h2>
        <ul>
          <li><strong>On the website</strong>, pictures are cleaned in your browser by default and never leave your device. If you choose server processing, only that picture is uploaded.</li>
          <li><strong>In the Android app</strong>, each picture you choose is uploaded to the GemClean server to be cleaned. For a picture over 4 MB, usually only its bottom-right corner, where Gemini places its mark, is uploaded. If no mark is found there, or the corner is itself too large, the whole picture is uploaded, compressed or scaled down to fit.</li>
          <li>The server cleans the picture in memory and sends the result back in the same response. Pictures are never written to disk, stored, shared, or used to train anything.</li>
          <li>Cleaned pictures are saved only where you choose: your gallery, a folder you pick, or an app you share to.</li>
        </ul>

        <h2>Other data</h2>
        <ul>
          <li><strong>Your IP address</strong> is not stored or logged by GemClean. The hosting provider sees it, as described below.</li>
          <li><strong>Error reports</strong>: when the server hits an unexpected error it logs the error message, never the picture.</li>
          <li><strong>Hosting</strong>: the server runs on Vercel, which keeps standard request logs (such as time, address and response status) under <a href="https://vercel.com/legal/privacy-policy">its own privacy policy</a>.</li>
          <li><strong>Google Drive</strong> (website only, optional): if you open a file from Drive, Google&apos;s sign-in and picker handle that access, and the file is cleaned like any other.</li>
        </ul>

        <h2>Permissions in the Android app</h2>
        <ul>
          <li><strong>Photos</strong>: you choose pictures in Android&apos;s own photo picker, so the app sees only the ones you pick. On older Android versions it asks for storage access when you save to your gallery.</li>
          <li><strong>Files</strong>: only the ZIP files and folders you pick yourself.</li>
          <li><strong>Internet</strong>: to send pictures to the cleaning server.</li>
        </ul>

        <h2>Children</h2>
        <p>GemClean is not directed at children and collects no personal information beyond what is described here.</p>

        <h2>Changes and contact</h2>
        <p>Changes to this policy are posted on this page with a new date. Questions can be raised on the <a href="https://github.com/raghavsanoriya/gemini-watermark/issues">project&apos;s issue tracker</a>.</p>
      </div>
    </main>
  );
}
