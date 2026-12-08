import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ActivityIndicator, Alert, Image, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import { fetch } from 'expo/fetch';
import { File, Paths } from 'expo-file-system';
import { useFonts } from 'expo-font';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
type ImageRef = Awaited<ReturnType<ReturnType<typeof ImageManipulator.manipulate>['renderAsync']>>;
import * as ImagePicker from 'expo-image-picker';
import * as MediaLibrary from 'expo-media-library';
import * as Sharing from 'expo-sharing';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import appIcon from './assets/icon.png';
import cabinetGroteskBold from './assets/fonts/CabinetGrotesk-Bold.ttf';
import ranadeMedium from './assets/fonts/Ranade-Medium.ttf';
import ranadeRegular from './assets/fonts/Ranade-Regular.ttf';

const CLEAN_API = 'https://gemini-watermark-gamma.vercel.app/api/clean/';
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 48 * 1024 * 1024;
/** The server decodes at most 24 MP; Gemini's largest outputs are about 17 MP. */
const MAX_UPLOAD_PIXELS = 24_000_000;
/** Measured on 2K and 4K Gemini sizes: q95 to q82 JPEG keeps the exact removal working at full size. */
const FULL_SIZE_JPEG_QUALITIES = [0.97, 0.94, 0.9, 0.85, 0.8];
const FALLBACK_WIDTHS = [3072, 2400];
/** Covers the upload, the server's work and the download of the cleaned image. */
const CLEAN_TIMEOUT_MS = 65_000;

void SplashScreen.preventAutoHideAsync();

/* Hallmark · shape: app screen · genre: atmospheric (inferred) · theme: brand (the rust accent of the icon and the web app, Cabinet Grotesk and Ranade from src/app/fonts) · redesign: full · scope: app
 * signature: the picture itself, sized to its own proportions, with before and after under it · v2.0.0
 * Hallmark · reworded "GEMINI WATERMARK CLEANER" to "Gemini watermark cleaner" · 54 names tracked capitals
 * Hallmark · dropped the status dot · 10 names decorative dots · dropped the ✦ and ＋ glyphs · 11 names text glyphs as icons */
const tokens = {
  color: {
    ground: '#101116',
    well: '#0b0c10',
    raised: '#1b1d24',
    text: '#fcf8f2',
    muted: '#aaa7a1',
    rule: '#31333a',
    ruleStrong: '#4a4d56',
    accent: '#b8472b',
    accentPressed: '#9e3b23',
    accentText: '#e3916f',
    onAccent: '#fcf8f2',
    error: '#f18b7a',
    scrim: '#101116e6',
    none: 'transparent',
  },
  font: {
    display: 'CabinetGrotesk-Bold',
    body: 'Ranade-Regular',
    bodyMedium: 'Ranade-Medium',
  },
  size: { label: 15, body: 16, lead: 17, title: 20, display: 34 },
  lineHeight: { display: 37, lead: 25, body: 22, small: 20 },
  tracking: { title: -0.3, display: -0.7 },
  space: { hair: 2, segment: 3, xs: 4, sm: 8, stack: 10, md: 12, lg: 16, gutter: 20, xl: 24, xxl: 32 },
  radius: { frame: 18, control: 12, pill: 999 },
  border: { dashed: 1.5, focus: 2 },
  opacity: { pressed: 0.8, pressedOther: 0.72, disabled: 0.55 },
  control: { primary: 54, min: 44, tab: 44, tabWidth: 84, status: 24, empty: 340 },
  /** The picture frame: height clamp (min, max, share of the window), fallback height and aspect range. */
  frame: { min: 280, max: 520, fallback: 380, ratio: 0.5, aspectMin: 0.62, aspectMax: 1.6 },
  icon: { bar: 30, barRadius: 8, plus: 60, plusBar: 22, plusStroke: 2.5 },
  measure: { lead: 340 },
} as const;

const FONTS = {
  [tokens.font.display]: cabinetGroteskBold,
  [tokens.font.body]: ranadeRegular,
  [tokens.font.bodyMedium]: ranadeMedium,
};

type LocalImage = {
  uri: string;
  name: string;
  mimeType: string;
  size: number;
  width?: number;
  height?: number;
};

/** `nothing`: a first scan that went through and found no mark it could remove. */
type Stage = 'empty' | 'ready' | 'cleaning' | 'complete' | 'nothing' | 'error';

type Tone = 'info' | 'error';

type Variant = 'primary' | 'secondary' | 'quiet';

/** A Pressable with every state drawn: rest, pressed, focused (hardware keyboard, D-pad), disabled. */
function Control({
  onPress, onPressIn, onPressOut, disabled = false, busy, style, pressedStyle, accessibilityLabel,
  accessibilityRole = 'button', selected, accessible = true, children,
}: {
  onPress: () => void;
  /** Press-and-hold controls (hold to compare) use these; ordinary buttons only need onPress. */
  onPressIn?: () => void;
  onPressOut?: () => void;
  disabled?: boolean;
  busy?: boolean;
  style: StyleProp<ViewStyle>;
  pressedStyle?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
  accessibilityRole?: 'button' | 'tab';
  selected?: boolean;
  /** False keeps a gesture-only surface out of the accessibility tree and focus order; its children stay readable. */
  accessible?: boolean;
  children: ReactNode;
}) {
  const [focused, setFocused] = useState(false);
  return (
    <Pressable
      accessible={accessible}
      focusable={accessible}
      accessibilityRole={accessible ? accessibilityRole : undefined}
      accessibilityLabel={accessibilityLabel}
      accessibilityState={accessible ? { disabled, selected, busy } : undefined}
      disabled={disabled}
      onPress={onPress}
      onPressIn={onPressIn}
      onPressOut={onPressOut}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={({ pressed }) => [
        style,
        pressed && !disabled && (pressedStyle ?? styles.pressed),
        focused && styles.focused,
        // A busy control is the progress indicator, so it keeps full contrast while it cannot be pressed.
        disabled && !busy && styles.disabled,
      ]}
    >
      {children}
    </Pressable>
  );
}

function ActionButton({ label, onPress, variant = 'primary', disabled = false, busy = false, accessibilityLabel }: {
  label: string;
  onPress: () => void;
  variant?: Variant;
  disabled?: boolean;
  busy?: boolean;
  accessibilityLabel?: string;
}) {
  return (
    <Control
      onPress={onPress}
      disabled={disabled}
      busy={busy}
      accessibilityLabel={accessibilityLabel}
      style={[
        styles.button,
        variant === 'secondary' && styles.buttonSecondary,
        variant === 'quiet' && styles.buttonQuiet,
        busy && styles.buttonBusy,
      ]}
      pressedStyle={variant === 'primary' ? styles.buttonPrimaryPressed : styles.buttonOtherPressed}
    >
      <View style={styles.buttonInner}>
        {busy && <ActivityIndicator color={tokens.color.onAccent} size="small" />}
        <Text style={[styles.buttonText, variant !== 'primary' && styles.buttonTextOther, variant === 'quiet' && styles.buttonTextQuiet]}>{label}</Text>
      </View>
    </Control>
  );
}

/** The empty frame's mark: a plus drawn from two bars, not a text glyph. */
function PlusMark() {
  return (
    <View style={styles.plusRing}>
      <View style={styles.plusBarH} />
      <View style={styles.plusBarV} />
    </View>
  );
}

/**
 * A failure whose message is already written for people; anything else gets a generic sentence.
 * `retry` is false when repeating the same upload cannot help, so the screen offers another image instead.
 */
class PlainError extends Error {
  readonly retry: boolean;

  constructor(message: string, retry = true) {
    super(message);
    this.retry = retry;
  }
}

/** Thrown by preparation when its run was cancelled; the run ends silently. */
class Cancelled extends Error {}

/** Removes a file this app wrote; one that is already gone is fine. */
function deleteQuietly(uri: string) {
  try {
    new File(uri).delete();
  } catch {
    // Already removed, or never written.
  }
}

/** Frees a native image or manipulation context; one that is already released is fine. */
function releaseQuietly(object: { release(): void } | null | undefined) {
  try {
    object?.release();
  } catch {
    // Already released.
  }
}

const MIME_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  gif: 'image/gif',
};

/** The picker sometimes leaves mimeType empty; the file name (or the URI) still says what the file is. */
function inferMimeType(fileName: string | null | undefined, uri: string): { mimeType: string; extension: string } | null {
  for (const candidate of [fileName, uri.split(/[?#]/)[0]]) {
    const extension = candidate?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
    if (extension && MIME_BY_EXTENSION[extension]) return { mimeType: MIME_BY_EXTENSION[extension], extension };
  }
  return null;
}

/** Some pickers report `image/JPEG`, `image/jpg` or `image/pjpeg`; the upload check only knows `image/jpeg`. */
function normaliseMimeType(mimeType: string): string {
  const lower = mimeType.trim().toLowerCase();
  return lower === 'image/jpg' || lower === 'image/pjpeg' ? 'image/jpeg' : lower;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/**
 * Turns a refused upload into a sentence the app writes itself, chosen by status. The server's own
 * text is written for the web app, so it is never shown here.
 */
function refusalMessage(response: {
  status: number;
  headers: { get(name: string): string | null };
}): { text: string; retry: boolean } {
  const { status } = response;
  if (status === 429) {
    const seconds = Number(response.headers.get('retry-after'));
    if (Number.isFinite(seconds) && seconds > 0) {
      return { text: `Too many cleans in a short time. Try again in ${plural(Math.max(1, Math.ceil(seconds / 60)), 'minute')}.`, retry: true };
    }
    return { text: 'Too many cleans in a short time. Try again in a few minutes.', retry: true };
  }
  if (status === 400) return { text: 'The image did not arrive in a form the cleaner could read. Choose another image.', retry: false };
  if (status === 413) return { text: 'This image is too large for the cleaner. It accepts up to 4 MB and 24 megapixels. Choose a smaller copy.', retry: false };
  if (status === 415) return { text: 'This file type is not supported. Choose a PNG, JPG or WebP image.', retry: false };
  if (status === 422) return { text: 'The cleaner could not read this image. Choose another copy.', retry: false };
  if (status >= 500) return { text: 'The cleaning service had a problem. Try again in a moment.', retry: true };
  return { text: 'The image could not be cleaned. Try again in a moment.', retry: true };
}

type Run = { controller: AbortController; reason: 'user' | 'timeout' | null };

function AppContent() {
  const [source, setSource] = useState<LocalImage | null>(null);
  const [result, setResult] = useState<LocalImage | null>(null);
  const [stage, setStage] = useState<Stage>('empty');
  const [message, setMessage] = useState('Choose a Gemini image to begin.');
  /** The status line's colour follows what it says, never the stage. */
  const [messageTone, setMessageTone] = useState<Tone>('info');
  /** Whether repeating the failed upload could help; false offers another image as the only way on. */
  const [canRetry, setCanRetry] = useState(true);
  const [showing, setShowing] = useState<'before' | 'after'>('after');
  /** Marks removed from this picture so far, from the server's X-GemClean-Mark-Count; null when it did not say. */
  const [markCount, setMarkCount] = useState<number | null>(0);
  const [holding, setHolding] = useState(false);
  const [savedUri, setSavedUri] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [sharing, setSharing] = useState(false);
  const runRef = useRef<Run | null>(null);
  // Set before the first await, so a second tap in the same frame is ignored; the state above only draws.
  const savingRef = useRef(false);
  const sharingRef = useRef(false);
  const pickingRef = useRef(false);
  const { height: windowHeight } = useWindowDimensions();

  // Leaving the screen ends any upload still in flight.
  useEffect(() => () => runRef.current?.controller.abort(), []);

  const showOriginal = holding && stage === 'complete';
  const preview = useMemo(
    () => (!showOriginal && showing === 'after' && result ? result : source),
    [result, showOriginal, showing, source],
  );
  const saved = result !== null && savedUri === result.uri;

  const say = (text: string, tone: Tone = 'info') => {
    setMessage(text);
    setMessageTone(tone);
  };

  const pickImage = async () => {
    if (pickingRef.current) return;
    pickingRef.current = true;
    try {
      const picked = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: false,
        quality: 1,
      });
      if (picked.canceled) return;
      const asset = picked.assets[0];
      const inferred = asset.mimeType ? null : inferMimeType(asset.fileName, asset.uri);
      // An unknown type is marked as such so prepareUpload re-encodes it instead of sending it blind.
      const mimeType = normaliseMimeType(asset.mimeType || inferred?.mimeType || 'application/octet-stream');
      let size = asset.fileSize ?? 0;
      if (!size) {
        try {
          size = new File(asset.uri).size ?? 0;
        } catch {
          // Unknown size: prepareUpload treats 0 as "re-encode to be safe".
          size = 0;
        }
      }
      setSource({
        uri: asset.uri,
        name: asset.fileName ?? `gemini-${Date.now()}.${inferred?.extension ?? 'jpg'}`,
        mimeType,
        size,
        width: asset.width,
        height: asset.height,
      });
      setResult(null);
      setMarkCount(0);
      setSavedUri(null);
      setHolding(false);
      setShowing('before');
      setStage('ready');
      setCanRetry(true);
      say('Ready to scan the full picture.');
    } catch {
      Alert.alert('Could not open your gallery', 'Try again.');
    } finally {
      pickingRef.current = false;
    }
  };

  /**
   * Fits the picture under the server's upload limit while keeping it as close to the original as
   * possible. The exact removal works best on untouched pixels at the original size: a lossless copy
   * is tried first, then JPEG from near-lossless quality downwards, and only then a smaller copy,
   * since resizing moves the mark off the sizes Gemini uses.
   *
   * Every native image and context is released before this returns, and a cancelled run stops after
   * the step it is on, removing anything it wrote.
   */
  const prepareUpload = async (image: LocalImage, isCancelled: () => boolean): Promise<LocalImage> => {
    const supported = ['image/jpeg', 'image/png', 'image/webp'].includes(image.mimeType);
    const pixels = (image.width ?? 0) * (image.height ?? 0);
    if (supported && image.size > 0 && image.size <= MAX_UPLOAD_BYTES && pixels <= MAX_UPLOAD_PIXELS) return image;

    say('Preparing the image for secure upload…');
    const baseName = image.name.replace(/\.[^.]+$/, '');
    /** Stops a cancelled run here, deleting the copy it has just written, if any. */
    const stopIfCancelled = (written?: LocalImage | null) => {
      if (!isCancelled()) return;
      if (written) deleteQuietly(written.uri);
      throw new Cancelled();
    };
    const tryEncode = async (ref: ImageRef, format: SaveFormat, compress: number): Promise<LocalImage | null> => {
      const saved = await ref.saveAsync({ format, compress });
      const file = new File(saved.uri);
      let size = 0;
      try {
        size = file.size ?? 0;
      } catch {
        size = 0;
      }
      if (size > 0 && size <= MAX_UPLOAD_BYTES) {
        const png = format === SaveFormat.PNG;
        return {
          uri: saved.uri,
          name: `${baseName}.${png ? 'png' : 'jpg'}`,
          mimeType: png ? 'image/png' : 'image/jpeg',
          size,
          width: saved.width,
          height: saved.height,
        };
      }
      deleteQuietly(saved.uri);
      return null;
    };

    // Full size first. Only pictures over the server's pixel cap (never a Gemini original) are scaled here.
    const fullContext = ImageManipulator.manipulate(image.uri);
    let full: ImageRef | null = null;
    let fullWidth = 0;
    try {
      if (pixels > MAX_UPLOAD_PIXELS && image.width) {
        fullContext.resize({ width: Math.floor(image.width * Math.sqrt(MAX_UPLOAD_PIXELS / pixels)) });
      }
      full = await fullContext.renderAsync();
      fullWidth = full.width;
      stopIfCancelled();
      // A lossless copy only helps when the source is in a format the server refuses (HEIC, GIF) or was
      // just scaled; re-encoding an oversized PNG as PNG rarely brings it under the limit.
      const resized = pixels > MAX_UPLOAD_PIXELS;
      if (resized || !supported) {
        const lossless = await tryEncode(full, SaveFormat.PNG, 1);
        stopIfCancelled(lossless);
        if (lossless) return lossless;
      }
      for (const quality of FULL_SIZE_JPEG_QUALITIES) {
        const encoded = await tryEncode(full, SaveFormat.JPEG, quality);
        stopIfCancelled(encoded);
        if (encoded) return encoded;
      }
    } finally {
      releaseQuietly(full);
      releaseQuietly(fullContext);
    }

    // Last resort: a smaller copy. The server's template search still finds a resized mark.
    for (const width of FALLBACK_WIDTHS) {
      if (!fullWidth || fullWidth <= width) continue;
      stopIfCancelled();
      const context = ImageManipulator.manipulate(image.uri);
      let smaller: ImageRef | null = null;
      try {
        context.resize({ width });
        smaller = await context.renderAsync();
        stopIfCancelled();
        const encoded = await tryEncode(smaller, SaveFormat.JPEG, 0.9);
        stopIfCancelled(encoded);
        if (encoded) return encoded;
      } finally {
        releaseQuietly(smaller);
        releaseQuietly(context);
      }
    }
    throw new PlainError('This image is still over 4 MB after preparation. Choose a smaller copy.', false);
  };

  const clean = async (again = false) => {
    const input = again ? result : source;
    if (!input || runRef.current) return;
    const run: Run = { controller: new AbortController(), reason: null };
    runRef.current = run;
    const current = () => runRef.current === run;
    let upload: LocalImage | null = null;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    setHolding(false);
    setStage('cleaning');
    setCanRetry(true);
    say(again ? 'Scanning the cleaned result again…' : 'Scanning the full picture for Gemini marks…');

    try {
      try {
        upload = await prepareUpload(input, () => !current());
      } catch (error) {
        if (error instanceof Cancelled || error instanceof PlainError) throw error;
        throw new PlainError('This image could not be prepared for upload. Choose another image.', false);
      }
      // A cancel that landed after the last preparation step is honoured here, before anything is sent.
      if (!current()) return;

      const form = new FormData();
      form.append('file', new File(upload.uri), upload.name);
      // The limit covers the request and the download of the body; it is cleared in the finally below.
      timeout = setTimeout(() => {
        run.reason = 'timeout';
        run.controller.abort();
      }, CLEAN_TIMEOUT_MS);
      let response: Awaited<ReturnType<typeof fetch>>;
      try {
        response = await fetch(CLEAN_API, { method: 'POST', body: form, signal: run.controller.signal });
      } catch {
        // Our own aborts are told apart by the reason we recorded; anything else is the network.
        if (run.reason) throw new Error('aborted');
        throw new PlainError('Could not reach the cleaning service. Check your connection and try again.');
      }
      if (!current()) return;
      const contentType = response.headers.get('content-type') ?? '';

      if (!response.ok) {
        const refusal = refusalMessage(response);
        throw new PlainError(refusal.text, refusal.retry);
      }
      if (contentType.includes('application/json')) {
        // An OK JSON answer means the server kept the picture as it was. `unchanged-unsafe` says it found a
        // likely mark but removing it would damage the area; anything else means no mark was found.
        const body = await response.json().catch(() => null) as { applied?: unknown; repairMode?: unknown } | null;
        if (!current()) return;
        if (body?.applied !== false) throw new PlainError('The image could not be cleaned. Try again in a moment.');
        const unsafe = body.repairMode === 'unchanged-unsafe';
        if (again && result) {
          setStage('complete');
          say(unsafe
            ? 'Scan complete. A likely mark was left in place, because removing it would damage this area. The cleaned picture is unchanged.'
            : 'Scan complete. No additional Gemini marks were found.');
        } else {
          setStage('nothing');
          say(unsafe
            ? 'A likely Gemini mark was found but left in place, because removing it would damage this area. The picture is unchanged.'
            : 'No Gemini mark was found. The picture is unchanged.');
        }
        return;
      }

      // The API answers a clean with image/png; anything else (an HTML error page, an empty body) is not a result.
      if (!contentType.toLowerCase().startsWith('image/')) throw new PlainError('The image could not be cleaned. Try again in a moment.');
      const tooLarge = 'The cleaned image is too large to save safely on this device.';
      const declaredSize = Number(response.headers.get('content-length') ?? 0);
      if (declaredSize > MAX_OUTPUT_BYTES) throw new PlainError(tooLarge, false);
      let bytes: Uint8Array;
      try {
        bytes = await response.bytes();
      } catch {
        if (run.reason) throw new Error('aborted');
        throw new PlainError('The connection dropped while the cleaned image was downloading. Try again.');
      }
      clearTimeout(timeout);
      if (!current()) return;
      if (bytes.byteLength === 0) throw new PlainError('The image could not be cleaned. Try again in a moment.');
      if (bytes.byteLength > MAX_OUTPUT_BYTES) throw new PlainError(tooLarge, false);
      const output = new File(Paths.cache, `gemclean-${Date.now()}.png`);
      output.create({ overwrite: true, intermediates: true });
      await output.write(bytes);
      if (!current()) return;
      // Only the server's own count is shown; a missing or unreadable header leaves the number out.
      const header = Number(response.headers.get('x-gemclean-mark-count'));
      const cleanedCount = Number.isInteger(header) && header > 0 ? header : null;
      const previous = again ? markCount : 0;
      const nextCount = cleanedCount !== null && previous !== null ? previous + cleanedCount : null;
      setResult({
        uri: output.uri,
        name: output.name,
        mimeType: 'image/png',
        size: output.size ?? bytes.byteLength,
        width: upload.width,
        height: upload.height,
      });
      setMarkCount(nextCount);
      setShowing('after');
      setStage('complete');
      // The running total sits on the quiet line under this one; the status says what this scan did.
      say(!again
        ? 'Clean complete.'
        : cleanedCount === null
          ? 'Scan complete. More marks were found and removed.'
          : `Scan complete. ${plural(cleanedCount, 'more mark')} found and removed.`);
    } catch (error) {
      if (error instanceof Cancelled || !current()) return;
      setStage(result ? 'complete' : 'error');
      if (run.reason === 'timeout') {
        setCanRetry(true);
        say(result
          ? 'The scan took too long and was stopped. The cleaned picture is unchanged.'
          : 'Cleaning took too long and was stopped. Try again, or choose a smaller copy.', 'error');
      } else {
        setCanRetry(!(error instanceof PlainError) || error.retry);
        // A failed rescan never asks for another picture: the cleaned one is still fine to save.
        say(result && error instanceof PlainError && !error.retry
          ? 'This picture could not be scanned again. The cleaned picture is unchanged and can still be saved.'
          : error instanceof PlainError ? error.message : 'The image could not be cleaned. Try again in a moment.', 'error');
      }
    } finally {
      clearTimeout(timeout);
      // The prepared copy is only needed for the upload; the picked picture itself is never touched.
      if (upload && upload.uri !== input.uri) deleteQuietly(upload.uri);
      if (current()) runRef.current = null;
    }
  };

  /** Stops the scan in progress. The screen moves on at once; the run's late results are ignored. */
  const cancel = () => {
    const run = runRef.current;
    if (!run) return;
    run.reason = 'user';
    run.controller.abort();
    runRef.current = null;
    setStage(result ? 'complete' : 'ready');
    say(result ? 'Scan cancelled. The cleaned picture is unchanged.' : 'Cleaning cancelled. The picture is unchanged.');
  };

  const save = async () => {
    if (!result || savingRef.current || savedUri === result.uri) return;
    savingRef.current = true;
    const target = result.uri;
    setSaving(true);
    try {
      const permission = await MediaLibrary.requestPermissionsAsync(true, ['photo']);
      if (!permission.granted) {
        Alert.alert('Permission needed', 'Allow photo access to save the cleaned image to your gallery.');
        return;
      }
      await MediaLibrary.saveToLibraryAsync(target);
      setSavedUri(target);
      Alert.alert('Saved', 'The cleaned image is now in your gallery.');
    } catch {
      Alert.alert('Could not save', 'The cleaned image could not be saved to your gallery. Try again.');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const share = async () => {
    if (!result || sharingRef.current) return;
    sharingRef.current = true;
    setSharing(true);
    try {
      if (!(await Sharing.isAvailableAsync())) {
        Alert.alert('Sharing unavailable', 'This device cannot open the share sheet.');
        return;
      }
      await Sharing.shareAsync(result.uri, { dialogTitle: 'Share cleaned image', mimeType: 'image/png', UTI: 'public.png' });
    } catch {
      Alert.alert('Could not share', 'The share sheet could not open the cleaned image. Try again.');
    } finally {
      sharingRef.current = false;
      setSharing(false);
    }
  };

  // The frame takes the picture's own proportions, within a range that keeps the actions in reach:
  // never taller than about half the screen, so a portrait picture leaves the buttons close below it.
  const frameRatio = preview?.width && preview?.height
    ? Math.min(frame.aspectMax, Math.max(frame.aspectMin, preview.width / preview.height))
    : undefined;
  const frameMaxHeight = Math.max(frame.min, Math.min(frame.max, Math.round(windowHeight * frame.ratio)));
  const markLine = markCount === null
    ? 'Visible Gemini marks removed from this picture.'
    : `${plural(markCount, 'visible Gemini mark')} removed from this picture.`;
  const rescanning = stage === 'cleaning' && result !== null;
  const chooseAnother = <ActionButton label="Choose another image" onPress={() => void pickImage()} />;
  const chooseAnotherQuiet = <ActionButton label="Choose another image" onPress={() => void pickImage()} variant="quiet" />;

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
      <StatusBar style="light" />
      <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
        <View style={styles.bar}>
          <Image source={appIcon} alt="" style={styles.barIcon} accessibilityIgnoresInvertColors accessible={false} />
          <Text style={styles.wordmark} accessibilityRole="header">GemClean</Text>
          <Text style={styles.barNote} numberOfLines={1}>Watermark cleaner</Text>
        </View>

        {!source && (
          <View style={styles.intro}>
            <Text style={styles.title}>Remove every mark.{`\n`}Keep the picture.</Text>
            <Text style={styles.lead}>Scans the full image for one or multiple visible Gemini marks.</Text>
          </View>
        )}

        <View style={styles.stage}>
          {preview && result && stage === 'complete' ? (
            // Hold to compare: pressing shows the original, releasing the cleaned one. The tabs below stay
            // the accessible way to switch, so this surface is gesture-only and out of the accessibility tree.
            <Control
              accessible={false}
              onPress={() => {}}
              onPressIn={() => setHolding(true)}
              onPressOut={() => setHolding(false)}
              style={styles.pictureHold}
              pressedStyle={styles.pictureHoldPressed}
            >
              <Image
                source={{ uri: preview.uri }}
                style={[styles.picture, { maxHeight: frameMaxHeight }, frameRatio ? { aspectRatio: frameRatio } : styles.pictureFallback]}
                resizeMode="contain"
                alt={preview === result ? 'The cleaned picture' : 'The original picture'}
              />
            </Control>
          ) : preview ? (
            <Image
              source={{ uri: preview.uri }}
              style={[styles.picture, { maxHeight: frameMaxHeight }, frameRatio ? { aspectRatio: frameRatio } : styles.pictureFallback]}
              resizeMode="contain"
              alt={preview === result ? 'The cleaned picture' : 'The original picture'}
            />
          ) : (
            <Control onPress={() => void pickImage()} style={styles.empty} accessibilityLabel="Choose a picture from your gallery">
              <PlusMark />
              <Text style={styles.emptyTitle}>Choose a picture</Text>
              <Text style={styles.emptyText}>PNG, JPG, WebP or HEIC</Text>
            </Control>
          )}

          <View style={styles.stageFoot}>
            {result && (
              <View style={styles.segment} accessibilityRole="tablist">
                {(['before', 'after'] as const).map((side) => (
                  <Control
                    key={side}
                    accessibilityRole="tab"
                    selected={showing === side}
                    onPress={() => setShowing(side)}
                    style={[styles.segmentItem, showing === side && styles.segmentItemActive]}
                    pressedStyle={styles.segmentPressed}
                  >
                    <Text style={[styles.segmentText, showing === side && styles.segmentTextActive]}>
                      {side === 'before' ? 'Before' : 'After'}
                    </Text>
                  </Control>
                ))}
              </View>
            )}
            <View style={styles.statusBlock}>
              <View style={styles.status} accessibilityLiveRegion="polite">
                <Text style={[styles.statusText, messageTone === 'error' && styles.statusError]}>{message}</Text>
                {result && stage === 'complete' && <Text style={styles.statusNote}>{markLine}</Text>}
              </View>
              {/* The hold gesture is not reachable by screen readers (the tabs are), so its hint is hidden from them. */}
              {result && stage === 'complete' && showing === 'after' && (
                <Text style={styles.statusNote} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                  Hold the picture to see the original.
                </Text>
              )}
            </View>
          </View>
        </View>

        {source && stage === 'ready' && (
          <View style={styles.actions}>
            <ActionButton label="Scan & clean" onPress={() => void clean(false)} />
            {chooseAnotherQuiet}
          </View>
        )}
        {stage === 'cleaning' && (
          <View style={styles.actions}>
            <ActionButton label={rescanning ? 'Scanning…' : 'Cleaning…'} onPress={() => {}} disabled busy />
            <ActionButton label="Cancel" onPress={cancel} variant="quiet" accessibilityLabel={rescanning ? 'Cancel scan' : 'Cancel cleaning'} />
          </View>
        )}
        {result && stage === 'complete' && (
          <View style={styles.actions}>
            {saved ? (
              <ActionButton label="Saved to gallery" onPress={() => {}} variant="secondary" disabled accessibilityLabel="Saved to gallery" />
            ) : (
              <ActionButton label={saving ? 'Saving…' : 'Save to gallery'} onPress={() => void save()} disabled={saving} busy={saving} />
            )}
            <View style={styles.actionRow}>
              <View style={styles.actionCell}><ActionButton label="Share" onPress={() => void share()} variant="secondary" disabled={sharing} /></View>
              <View style={styles.actionCell}>
                <ActionButton label="Scan again" onPress={() => void clean(true)} variant="secondary" accessibilityLabel="Scan the cleaned result again" />
              </View>
            </View>
            <ActionButton label="Clean another image" onPress={() => void pickImage()} variant="quiet" />
          </View>
        )}
        {source && stage === 'nothing' && <View style={styles.actions}>{chooseAnother}</View>}
        {source && stage === 'error' && (
          <View style={styles.actions}>
            {canRetry ? (
              <>
                <ActionButton label="Try again" onPress={() => void clean(false)} />
                {chooseAnotherQuiet}
              </>
            ) : chooseAnother}
          </View>
        )}

        <View style={styles.privacy}>
          <Text style={styles.privacyTitle}>Private by design</Text>
          <Text style={styles.privacyText}>Your image is processed in memory and is not stored. Only edit media you own or are authorized to use.</Text>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

export default function App() {
  const [fontsLoaded, fontError] = useFonts(FONTS);
  const ready = fontsLoaded || fontError !== null;

  useEffect(() => {
    if (ready) void SplashScreen.hideAsync();
  }, [ready]);

  if (!ready) return null;
  return <SafeAreaProvider><AppContent /></SafeAreaProvider>;
}

const { color, font, size, lineHeight, tracking, space, radius, border, opacity, control, frame, icon, measure } = tokens;

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: color.ground },
  scroll: { paddingHorizontal: space.gutter, paddingTop: space.md, paddingBottom: space.xxl + space.sm, gap: space.xl },

  bar: { flexDirection: 'row', alignItems: 'center', gap: space.stack },
  barIcon: { width: icon.bar, height: icon.bar, borderRadius: icon.barRadius },
  wordmark: { color: color.text, fontFamily: font.display, fontSize: size.title, letterSpacing: tracking.title },
  barNote: { flex: 1, textAlign: 'right', color: color.muted, fontFamily: font.body, fontSize: size.label },

  intro: { gap: space.md, paddingTop: space.sm },
  title: { color: color.text, fontFamily: font.display, fontSize: size.display, lineHeight: lineHeight.display, letterSpacing: tracking.display },
  lead: { color: color.muted, fontFamily: font.body, fontSize: size.lead, lineHeight: lineHeight.lead, maxWidth: measure.lead },

  stage: { gap: space.md },
  picture: { width: '100%', maxHeight: frame.max, borderRadius: radius.frame, backgroundColor: color.well },
  pictureHold: { borderRadius: radius.frame },
  pictureHoldPressed: { opacity: 1 },
  pictureFallback: { height: frame.fallback },
  empty: {
    minHeight: control.empty, borderRadius: radius.frame, borderWidth: border.dashed, borderStyle: 'dashed', borderColor: color.ruleStrong,
    backgroundColor: color.well, alignItems: 'center', justifyContent: 'center', gap: space.sm, padding: space.xl,
  },
  plusRing: { width: icon.plus, height: icon.plus, borderRadius: radius.pill, backgroundColor: color.accent, alignItems: 'center', justifyContent: 'center', marginBottom: space.sm },
  plusBarH: { position: 'absolute', width: icon.plusBar, height: icon.plusStroke, borderRadius: radius.pill, backgroundColor: color.onAccent },
  plusBarV: { position: 'absolute', width: icon.plusStroke, height: icon.plusBar, borderRadius: radius.pill, backgroundColor: color.onAccent },
  emptyTitle: { color: color.text, fontFamily: font.display, fontSize: size.title },
  emptyText: { color: color.muted, fontFamily: font.body, fontSize: size.label },

  stageFoot: { gap: space.md },
  segment: { alignSelf: 'flex-start', flexDirection: 'row', padding: space.segment, gap: space.hair, borderRadius: radius.pill, backgroundColor: color.raised },
  segmentItem: { minHeight: control.tab, minWidth: control.tabWidth, paddingHorizontal: space.lg, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
  segmentItemActive: { backgroundColor: color.text },
  segmentPressed: { opacity: opacity.pressed },
  segmentText: { color: color.muted, fontFamily: font.bodyMedium, fontSize: size.label },
  segmentTextActive: { color: color.ground },
  statusBlock: { gap: space.xs },
  status: { minHeight: control.status, gap: space.xs },
  statusText: { color: color.muted, fontFamily: font.body, fontSize: size.label, lineHeight: lineHeight.body },
  statusError: { color: color.error },
  statusNote: { color: color.muted, fontFamily: font.body, fontSize: size.label, lineHeight: lineHeight.body },

  actions: { gap: space.stack },
  actionRow: { flexDirection: 'row', gap: space.stack },
  actionCell: { flex: 1 },
  button: { minHeight: control.primary, borderRadius: radius.control, backgroundColor: color.accent, alignItems: 'center', justifyContent: 'center', paddingHorizontal: space.lg },
  buttonSecondary: { backgroundColor: color.raised, borderWidth: 1, borderColor: color.rule },
  buttonQuiet: { minHeight: control.min, backgroundColor: color.none },
  buttonBusy: { backgroundColor: color.accentPressed },
  buttonPrimaryPressed: { backgroundColor: color.accentPressed, transform: [{ scale: 0.985 }] },
  buttonOtherPressed: { opacity: opacity.pressedOther },
  buttonInner: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  buttonText: { color: color.onAccent, fontFamily: font.bodyMedium, fontSize: size.body },
  buttonTextOther: { color: color.text },
  buttonTextQuiet: { color: color.accentText },

  pressed: { opacity: opacity.pressed },
  focused: { borderWidth: border.focus, borderColor: color.accentText },
  disabled: { opacity: opacity.disabled },

  privacy: { marginTop: space.sm, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.ruleStrong, paddingTop: space.lg, gap: space.xs },
  privacyTitle: { color: color.text, fontFamily: font.bodyMedium, fontSize: size.label },
  privacyText: { color: color.muted, fontFamily: font.body, fontSize: size.label, lineHeight: lineHeight.small },
});
