import { useEffect, useMemo, useRef, useState } from 'react';
import type { ComponentRef, RefObject } from 'react';
import type { ReactNode } from 'react';
import { ActivityIndicator, Alert, BackHandler, FlatList, Image, Linking, Platform, Pressable, StyleSheet, Text, useColorScheme, useWindowDimensions, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import { fetch } from 'expo/fetch';
import Feather from '@expo/vector-icons/Feather';
import { BlurTargetView, BlurView } from 'expo-blur';
import * as DocumentPicker from 'expo-document-picker';
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import { useFonts } from 'expo-font';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
type ImageRef = Awaited<ReturnType<ReturnType<typeof ImageManipulator.manipulate>['renderAsync']>>;
import * as ImagePicker from 'expo-image-picker';
import { Asset, requestPermissionsAsync as requestMediaPermissions } from 'expo-media-library';
import * as Sharing from 'expo-sharing';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { BlendMode, ImageFormat, Skia } from '@shopify/react-native-skia';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import appIcon from './assets/icon.png';
import cabinetGroteskBold from './assets/fonts/CabinetGrotesk-Bold.ttf';
import ranadeMedium from './assets/fonts/Ranade-Medium.ttf';
import ranadeRegular from './assets/fonts/Ranade-Regular.ttf';
import { createZipImageReader, ZipReadError } from './lib/zipImages';
import type { ZipSkips } from './lib/zipImages';
import { createZipWriter } from './lib/zipWriter';

/** EXPO_PUBLIC_CLEAN_API points a development run at a local server; builds use the hosted one. */
const CLEAN_API = process.env.EXPO_PUBLIC_CLEAN_API || 'https://gemini-watermark-gamma.vercel.app/api/clean/';
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
/** A guard against a runaway response, above what the largest upload can come back as (24 MP is 96 MB of raw pixels). */
const MAX_OUTPUT_BYTES = 128 * 1024 * 1024;
/** The server decodes at most 24 MP; Gemini's largest outputs are about 17 MP. */
const MAX_UPLOAD_PIXELS = 24_000_000;
/** Measured on 2K and 4K Gemini sizes: q95 to q82 JPEG keeps the exact removal working at full size. */
const FULL_SIZE_JPEG_QUALITIES = [0.97, 0.94, 0.9, 0.85, 0.8];
const FALLBACK_WIDTHS = [3072, 2400];
/**
 * A picture over the upload limit is sent as its bottom-right corner only, where Gemini puts its
 * mark: at least 768 px, or a quarter of the side for bigger pictures. Same rule as the server's
 * src/lib/upload-corner.ts; keep the two in step.
 */
const UPLOAD_CORNER_MIN = 768;
/** Formats whose pixels match their stored layout (no camera rotation flag), so a corner pastes back into the file itself. */
const CORNER_TYPES = ['image/png', 'image/webp'];
/** Covers the upload, the server's work and the download of the cleaned image. */
const CLEAN_TIMEOUT_MS = 65_000;
/** A busy server is asked again quietly, this often and this many times, before the picture counts as failed. */
const BUSY_RETRY_MS = 5_000;
const BUSY_RETRIES = 6;
const KEEP_AWAKE_TAG = 'gemclean-cleaning';
const PRIVACY_URL = 'https://raghavsanoriya.github.io/gemini-watermark/privacy/';
/** One ZIP picture is inflated in memory, so a damaged or hostile entry past this would crash the app. */
const MAX_ZIP_ENTRY_BYTES = 128 * 1024 * 1024;
/** The archive is read in pieces of this size, so it is never in memory whole. */
const ZIP_CHUNK_BYTES = 1024 * 1024;
/** With more cleaned pictures than this, a batch offers one ZIP as its main download. */
const ZIP_DOWNLOAD_OVER = 5;
/** A ZIP without the 64-bit extension ends at 4 GB; a bigger batch continues in a second file. */
const ZIP_PART_BYTES = 2 * 1024 * 1024 * 1024;
/**
 * Where the folder picker opens on Android: Documents, which any app may be given. Left alone, it
 * can open on the top of the storage or on Downloads, and Android refuses both.
 */
const FIRST_FOLDER = Platform.OS === 'android'
  ? 'content://com.android.externalstorage.documents/document/primary%3ADocuments'
  : undefined;
/** Cache folders the gallery picker, the file picker and the image tools copy pictures into and never empty. */
const TOOL_CACHE_FOLDERS = ['ImagePicker', 'DocumentPicker', 'ImageManipulator'];
/** An empty list keeps its identity between renders. */
const NO_ITEMS: BatchItem[] = [];

void SplashScreen.preventAutoHideAsync();

/* Hallmark · shape: app screen · genre: modern-minimal (from the user's reference) · theme: custom, from the user's reference (light ground, one soft green, black pill actions, a frosted glass dock), the brand faces Cabinet Grotesk and Ranade kept · redesign: full · scope: app
 * signature: the green card that starts a clean (the gallery, a ZIP), and a batch read like a statement, one row per picture · v2.0.0
 * critique: the first screen is two choices and nothing else; every later screen keeps its one primary action in the dock, in black.
 * waive 38iii: the headline mixes a regular and a bold line, as the user's reference does.
 * Hallmark · reworded "Choose a Gemini image to begin." to the two start cards · the cards now carry the choice */
const tokens = {
  color: {
    ground: '#f2f5f3',
    surface: '#ffffff',
    sunk: '#eef2ef',
    green: '#cfe9d6',
    greenInk: '#163d24',
    ink: '#111214',
    muted: '#59625c',
    rule: '#dde4df',
    /** The floating bar: frosted white over the blur, with a brighter edge. */
    glass: '#ffffffa6',
    glassEdge: '#ffffffd9',
    onInk: '#ffffff',
    inkPressed: '#2a2c30',
    success: '#1f6b3f',
    successWash: '#dff0e4',
    error: '#b3261e',
    errorWash: '#fbe3e0',
    focus: '#1f6b3f',
    shadow: '#0f1a20',
    none: 'transparent',
  },
  font: {
    display: 'CabinetGrotesk-Bold',
    body: 'Ranade-Regular',
    bodyMedium: 'Ranade-Medium',
  },
  size: { note: 14, label: 15, body: 16, lead: 17, title: 20, card: 24, display: 42 },
  lineHeight: { display: 44, card: 28, lead: 25, body: 22, small: 20 },
  tracking: { title: -0.3, display: -1.2 },
  space: { hair: 2, segment: 4, xs: 4, sm: 8, stack: 10, md: 12, lg: 16, gutter: 20, xl: 24, xxl: 32 },
  radius: { card: 28, frame: 24, row: 20, control: 999, thumb: 14 },
  border: { focus: 2 },
  opacity: { pressed: 0.85, disabled: 0.45 },
  control: { primary: 56, min: 48, tab: 44, tabWidth: 84, status: 24, iconButton: 56, dockPad: 8 },
  /** The picture frame: height clamp (min, max, share of the window), fallback height and aspect range. */
  frame: { min: 280, max: 520, fallback: 380, ratio: 0.5, aspectMin: 0.62, aspectMax: 1.6 },
  icon: { bar: 32, barRadius: 9, sm: 18, md: 22, badge: 44, thumb: 56 },
  measure: { lead: 340 },
  elevation: { card: 2, dock: 10 },
} as const;

/** Every colour the app uses, by role; the light and dark themes fill the same roles. */
type Palette = { [K in keyof typeof tokens.color]: string };

/**
 * The dark theme: a near-black green-grey ground, raised surfaces a step lighter, the same soft
 * green as a deep card with light green ink, and the black pill actions turned into light pills
 * with dark text. Text and icons keep at least 4.5:1 contrast on the grounds they sit on.
 */
const DARK_COLOR: Palette = {
  ground: '#0e1210',
  surface: '#171c19',
  sunk: '#1f2522',
  green: '#1e3a29',
  greenInk: '#cfe9d6',
  ink: '#eef2ef',
  muted: '#a3ada6',
  rule: '#2b332e',
  glass: '#171c19b3',
  glassEdge: '#ffffff1f',
  onInk: '#0e1210',
  inkPressed: '#cdd4cf',
  success: '#7fd4a0',
  successWash: '#1b3626',
  error: '#f2b8b5',
  errorWash: '#3d1d1b',
  focus: '#7fd4a0',
  shadow: '#000000',
  none: 'transparent',
};

const FONTS = {
  ...Feather.font,
  [tokens.font.display]: cabinetGroteskBold,
  [tokens.font.body]: ranadeRegular,
  [tokens.font.bodyMedium]: ranadeMedium,
};

type IconName = keyof typeof Feather.glyphMap;

type LocalImage = {
  uri: string;
  name: string;
  mimeType: string;
  size: number;
  width?: number;
  height?: number;
};

/** Where an uploaded corner sits in the full picture. */
type UploadCorner = { left: number; top: number; width: number; height: number; frameWidth: number; frameHeight: number };

function markCorner(width: number, height: number): UploadCorner {
  const cornerWidth = Math.min(width, Math.max(UPLOAD_CORNER_MIN, Math.ceil(width / 4)));
  const cornerHeight = Math.min(height, Math.max(UPLOAD_CORNER_MIN, Math.ceil(height / 4)));
  return { left: width - cornerWidth, top: height - cornerHeight, width: cornerWidth, height: cornerHeight, frameWidth: width, frameHeight: height };
}

/**
 * Pastes the cleaned corner back into the untouched original on a CPU canvas (a GPU one would hit
 * texture limits on 4K pictures) and returns the full picture as PNG. Returns null if either image
 * cannot be read or does not have the size the corner was cut for.
 */
async function pasteCorner(originalUri: string, cornerBytes: Uint8Array, corner: UploadCorner): Promise<Uint8Array | null> {
  const original = Skia.Image.MakeImageFromEncoded(Skia.Data.fromBytes(await new File(originalUri).bytes()));
  const cleaned = Skia.Image.MakeImageFromEncoded(Skia.Data.fromBytes(cornerBytes));
  const surface = original && cleaned ? Skia.Surface.Make(corner.frameWidth, corner.frameHeight) : null;
  try {
    if (!original || !cleaned || !surface) return null;
    if (original.width() !== corner.frameWidth || original.height() !== corner.frameHeight
      || cleaned.width() !== corner.width || cleaned.height() !== corner.height) return null;
    const canvas = surface.getCanvas();
    const replace = Skia.Paint();
    // Src, not the default blend: a transparent original must get the corner's pixels, not both layered.
    replace.setBlendMode(BlendMode.Src);
    canvas.drawImage(original, 0, 0, replace);
    canvas.drawImage(cleaned, corner.left, corner.top, replace);
    surface.flush();
    const snapshot = surface.makeImageSnapshot();
    try {
      const bytes = snapshot.encodeToBytes(ImageFormat.PNG, 100);
      return bytes.byteLength > 0 ? bytes : null;
    } finally {
      snapshot.dispose();
    }
  } finally {
    surface?.dispose();
    cleaned?.dispose();
    original?.dispose();
  }
}

/** `nothing`: a first scan that went through and found no mark it could remove. */
type Stage = 'empty' | 'ready' | 'cleaning' | 'complete' | 'nothing' | 'error';

type Tone = 'info' | 'error';

type Variant = 'primary' | 'secondary' | 'quiet';

type BatchStatus = 'queued' | 'cleaning' | 'cleaned' | 'nothing' | 'failed';

type BatchItem = {
  id: string;
  source: LocalImage;
  status: BatchStatus;
  result: LocalImage | null;
  markCount: number | null;
  note: string;
  /** Whether trying the same picture again could help. */
  retry: boolean;
  /** Saved to the gallery. */
  saved: boolean;
  /** Saved somewhere other than the gallery: in a downloaded ZIP or a folder. */
  kept: boolean;
};

/** `ready`: picked, not started. `stopped`: cancelled with pictures still queued. */
type BatchPhase = 'opening' | 'ready' | 'running' | 'stopped' | 'done';

type Batch = {
  items: BatchItem[];
  phase: BatchPhase;
  /** What the batch's source left out (unreadable or oversized entries). */
  notice: string;
  /** The folder ZIP entries were written to, removed with the batch. */
  folderUri: string | null;
};

type Run = { controller: AbortController; reason: 'user' | 'timeout' | null };

type CleanOutcome =
  | { kind: 'cleaned'; image: LocalImage; markCount: number | null; trace: boolean }
  | { kind: 'nothing'; unsafe: boolean; viaCorner?: boolean };

/** A Pressable with every state drawn: rest, pressed, focused (hardware keyboard, D-pad), disabled. */
function Control({
  onPress, onPressIn, onPressOut, disabled = false, busy, style, pressedStyle, accessibilityLabel, accessibilityHint,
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
  accessibilityHint?: string;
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
      accessibilityHint={accessibilityHint}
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

function ActionButton({ label, onPress, variant = 'primary', disabled = false, busy = false, icon, accessibilityLabel }: {
  label: string;
  onPress: () => void;
  variant?: Variant;
  disabled?: boolean;
  busy?: boolean;
  icon?: IconName;
  accessibilityLabel?: string;
}) {
  const ink = variant === 'primary' ? color.onInk : color.ink;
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
        {busy ? <ActivityIndicator color={ink} size="small" /> : icon && <Feather name={icon} size={tokens.icon.sm} color={ink} />}
        <Text style={[styles.buttonText, variant !== 'primary' && styles.buttonTextOther]}>{label}</Text>
      </View>
    </Control>
  );
}

/** A round icon control for the dock, with its name written under it. */
function DockButton({ icon, label, onPress, disabled = false, busy = false, accessibilityLabel }: {
  icon: IconName;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
  accessibilityLabel?: string;
}) {
  return (
    <Control
      onPress={onPress}
      disabled={disabled}
      busy={busy}
      accessibilityLabel={accessibilityLabel ?? label}
      style={styles.dockButton}
      pressedStyle={styles.dockButtonPressed}
    >
      <View style={styles.dockIcon}>
        {busy ? <ActivityIndicator color={color.ink} size="small" /> : <Feather name={icon} size={tokens.icon.md} color={color.ink} />}
      </View>
      <Text style={styles.dockLabel} numberOfLines={1}>{label}</Text>
    </Control>
  );
}

/**
 * The floating bar that holds a screen's actions, above the home indicator: frosted glass over the
 * screen behind it. Android blurs only what sits in `blurTarget` (Android 12 and later); older
 * versions show the translucent white layer alone.
 */
function Dock({ children, blurTarget }: { children: ReactNode; blurTarget: RefObject<ComponentRef<typeof View> | null> }) {
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.dockWrap, { paddingBottom: Math.max(insets.bottom, space.md) }]} pointerEvents="box-none">
      <View style={styles.dockShadow}>
        <View style={styles.dock}>
          <BlurView
            style={StyleSheet.absoluteFill}
            tint={isDark ? 'dark' : 'light'}
            intensity={40}
            blurMethod="dimezisBlurViewSdk31Plus"
            blurTarget={blurTarget}
            pointerEvents="none"
          />
          <View style={styles.dockGlass} pointerEvents="none" />
          {children}
        </View>
      </View>
    </View>
  );
}

/** One of the two ways to start, drawn as a soft coloured card. */
function StartCard({ tone, icon, title, text, detail, onPress, busy = false, disabled = false, accessibilityLabel }: {
  tone: 'green' | 'plain';
  icon: IconName;
  title: string;
  text: string;
  detail: string;
  onPress: () => void;
  busy?: boolean;
  disabled?: boolean;
  accessibilityLabel: string;
}) {
  const ink = tone === 'green' ? color.greenInk : color.ink;
  return (
    <Control
      onPress={onPress}
      disabled={disabled}
      busy={busy}
      accessibilityLabel={accessibilityLabel}
      style={[styles.startCard, tone === 'green' ? styles.startGreen : styles.startPlain]}
      pressedStyle={styles.startPressed}
    >
      <View style={styles.startTop}>
        <View style={[styles.startBadge, tone === 'plain' && styles.startBadgePlain]}>
          <Feather name={icon} size={tokens.icon.md} color={ink} />
        </View>
        <View style={[styles.startArrow, tone === 'plain' && styles.startArrowPlain]}>
          {busy
            ? <ActivityIndicator color={tone === 'plain' ? color.onInk : color.ink} size="small" />
            : <Feather name="arrow-up-right" size={tokens.icon.md} color={tone === 'plain' ? color.onInk : color.ink} />}
        </View>
      </View>
      <Text style={[styles.startTitle, { color: ink }]}>{title}</Text>
      <Text style={[styles.startText, { color: ink }]}>{text}</Text>
      <Text style={[styles.startDetail, { color: ink }]}>{detail}</Text>
    </Control>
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

/** The server is cleaning other pictures (503); the same upload works once its turn comes. */
class ServerBusy extends PlainError {}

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

/** Removes a folder this app wrote, with everything in it. */
function deleteFolderQuietly(uri: string) {
  try {
    new Directory(uri).delete();
  } catch {
    // Already removed.
  }
}

/** Removes a cleaned picture this app wrote, with the folder made to hold it. */
function deleteResultQuietly(uri: string) {
  const holder = new File(uri).parentDirectory;
  // Only ever a folder this app made: anything else would take other files with it.
  if (holder.name.startsWith('gemclean-')) deleteFolderQuietly(holder.uri);
  else deleteQuietly(uri);
}

/**
 * Empties what earlier runs left in the app's cache: cleaned pictures, ZIP entries, and the copies
 * the pickers make. Runs once at launch, before anything is picked, so nothing in use is touched.
 */
function clearLeftovers() {
  try {
    for (const entry of new Directory(Paths.cache).list()) {
      if (entry.name.startsWith('gemclean-')) entry.delete();
      else if (entry instanceof Directory && TOOL_CACHE_FOLDERS.includes(entry.name)) for (const copy of entry.list()) copy.delete();
    }
  } catch {
    // Only space is at stake; the next launch tries again.
  }
}

/** A picked folder's name as people know it: Android reports "primary:Documents" for Documents. */
function folderLabel(folder: Directory): string {
  let name = folder.name ?? '';
  try {
    name = decodeURIComponent(name);
  } catch {
    // Already plain text.
  }
  const last = name.split(/[:/]/).filter(Boolean).pop() ?? '';
  // Storage volumes and some providers use an id (such as "primary" or "1A2B-3C4D") instead of a name.
  return !last || last === 'primary' || /^[\dA-F-]+$/.test(last) ? 'the folder you chose' : last;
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

/** A gallery pick as this app's own image record. */
function fromPickerAsset(asset: ImagePicker.ImagePickerAsset, index: number): LocalImage {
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
  return {
    uri: asset.uri,
    name: asset.fileName ?? `gemini-${Date.now()}-${index + 1}.${inferred?.extension ?? 'jpg'}`,
    mimeType,
    size,
    width: asset.width || undefined,
    height: asset.height || undefined,
  };
}

/** The name a cleaned copy is saved under: the original's name, marked as cleaned, as PNG. */
function cleanedName(sourceName: string): string {
  const stem = sourceName.replace(/\.[^.]+$/, '').replace(/-cleaned$/, '').replace(/[\\/:*?"<>|#%\u0000-\u001f]/g, '').trim().slice(0, 80);
  return `${stem || 'picture'}-cleaned.png`;
}

/**
 * Turns a refused upload into a sentence the app writes itself, chosen by status. The server's own
 * text is written for the web app, so it is never shown here.
 */
function refusalMessage(status: number): { text: string; retry: boolean } {
  if (status === 429) return { text: 'The cleaning service is busy. Try again in a moment.', retry: true };
  if (status === 400) return { text: 'The image did not arrive in a form the cleaner could read. Choose another image.', retry: false };
  if (status === 413) return { text: 'The cleaner could not take this image at its size. Choose a smaller copy.', retry: false };
  if (status === 415) return { text: 'This file type is not supported. Choose a PNG, JPG or WebP image.', retry: false };
  if (status === 422) return { text: 'The cleaner could not read this image. Choose another copy.', retry: false };
  if (status === 503) return { text: 'The cleaning service is busy. Try again in a moment.', retry: true };
  if (status >= 500) return { text: 'The cleaning service had a problem. Try again in a moment.', retry: true };
  return { text: 'The image could not be cleaned. Try again in a moment.', retry: true };
}

/** The shorter reason a batch row gives, by what went wrong. */
function rowFailure(error: unknown, timedOut: boolean): string {
  if (timedOut) return 'Took too long and was stopped';
  if (!(error instanceof PlainError)) return 'Could not be cleaned';
  if (/too large|over 4 MB/.test(error.message)) return 'Too large for the cleaner';
  if (/not supported/.test(error.message)) return 'File type not supported';
  if (/reach the cleaning service|connection dropped/.test(error.message)) return 'No connection';
  if (/could not read|form the cleaner|prepared/.test(error.message)) return 'Could not be read';
  if (/service had a problem/.test(error.message)) return 'The service had a problem';
  return 'Could not be cleaned';
}

/** A corner upload: what is sent, where it sits, and the full picture it is pasted back into. */
type CornerPlan = { image: LocalImage; corner: UploadCorner; base: string; baseIsCopy: boolean };

/**
 * For a picture over the upload limit, cuts out the bottom-right corner that holds Gemini's mark as
 * a lossless PNG. Only that corner is sent; the cleaned corner is pasted back into the full picture,
 * so a large picture keeps its full size and every pixel outside the mark.
 *
 * A PNG or WebP is used as it is. Any other format (JPEG, HEIC) is first drawn upright into a
 * lossless PNG copy, so a camera rotation flag cannot put the corner in the wrong place; that copy
 * is the picture the corner goes back into. Returns null when this does not apply (a picture under
 * the limit, or over the server's pixel cap) or the corner is still too big, and the whole-picture
 * preparation below is used instead.
 */
async function prepareCorner(image: LocalImage, isCancelled: () => boolean, onPreparing: () => void): Promise<CornerPlan | null> {
  const knownPixels = (image.width ?? 0) * (image.height ?? 0);
  if (image.size <= MAX_UPLOAD_BYTES) return null;
  if (knownPixels > MAX_UPLOAD_PIXELS) return null;
  onPreparing();

  let base = image.uri;
  let baseIsCopy = false;
  let width = image.width ?? 0;
  let height = image.height ?? 0;
  const dropCopy = () => {
    if (baseIsCopy) deleteQuietly(base);
  };
  if (!CORNER_TYPES.includes(image.mimeType) || !width || !height) {
    const context = ImageManipulator.manipulate(image.uri);
    let full: ImageRef | null = null;
    try {
      full = await context.renderAsync();
      if (isCancelled()) throw new Cancelled();
      if (full.width * full.height > MAX_UPLOAD_PIXELS) return null;
      const saved = await full.saveAsync({ format: SaveFormat.PNG, compress: 1 });
      base = saved.uri;
      baseIsCopy = true;
      width = full.width;
      height = full.height;
      if (isCancelled()) {
        dropCopy();
        throw new Cancelled();
      }
    } finally {
      releaseQuietly(full);
      releaseQuietly(context);
    }
  }

  const corner = markCorner(width, height);
  const context = ImageManipulator.manipulate(base);
  let cropped: ImageRef | null = null;
  let kept = false;
  try {
    context.crop({ originX: corner.left, originY: corner.top, width: corner.width, height: corner.height });
    cropped = await context.renderAsync();
    if (isCancelled()) throw new Cancelled();
    // A picture whose real size differs from what the picker reported cannot be pasted back exactly.
    if (cropped.width !== corner.width || cropped.height !== corner.height) return null;
    const saved = await cropped.saveAsync({ format: SaveFormat.PNG, compress: 1 });
    if (isCancelled()) {
      deleteQuietly(saved.uri);
      throw new Cancelled();
    }
    let size = 0;
    try {
      size = new File(saved.uri).size ?? 0;
    } catch {
      size = 0;
    }
    if (size <= 0 || size > MAX_UPLOAD_BYTES) {
      deleteQuietly(saved.uri);
      return null;
    }
    const baseName = image.name.replace(/.[^.]+$/, '');
    kept = true;
    return {
      image: { uri: saved.uri, name: `${baseName}-corner.png`, mimeType: 'image/png', size, width: corner.width, height: corner.height },
      corner,
      base,
      baseIsCopy,
    };
  } finally {
    releaseQuietly(cropped);
    releaseQuietly(context);
    if (!kept) dropCopy();
  }
}

/**
 * Fits the picture under the server's upload limit while keeping it as close to the original as
 * possible, for pictures the corner upload does not cover (large JPEGs, unknown sizes, a corner
 * still over the limit). The exact removal works best on untouched pixels at the original size: a
 * lossless copy is tried first, then JPEG from near-lossless quality downwards, and only then a
 * smaller copy, since resizing moves the mark off the sizes Gemini uses.
 *
 * Every native image and context is released before this returns, and a cancelled run stops after
 * the step it is on, removing anything it wrote.
 */
async function prepareUpload(image: LocalImage, isCancelled: () => boolean, onPreparing: () => void): Promise<LocalImage> {
  const supported = ['image/jpeg', 'image/png', 'image/webp'].includes(image.mimeType);
  const pixels = (image.width ?? 0) * (image.height ?? 0);
  if (supported && image.size > 0 && image.size <= MAX_UPLOAD_BYTES && pixels <= MAX_UPLOAD_PIXELS) return image;

  onPreparing();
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
    // A picture whose size was unknown (a ZIP entry the decoder could not measure) is measured here. One
    // over the pixel cap starts again with its size known, so it is scaled like any other.
    if (!pixels && full.width * full.height > MAX_UPLOAD_PIXELS) {
      const measured = { ...image, width: full.width, height: full.height };
      releaseQuietly(full);
      full = null;
      return await prepareUpload(measured, isCancelled, onPreparing);
    }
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
}

/**
 * Sends one picture to the cleaner and writes the result to the cache. Shared by the single-picture
 * screen and the batch. Returns null when the run stopped being current (cancelled or replaced);
 * throws `Cancelled`, a `PlainError` or an `aborted` Error otherwise.
 */
async function cleanImage(input: LocalImage, run: Run, current: () => boolean, onPreparing: () => void): Promise<CleanOutcome | null> {
  const first = await cleanWhenFree(input, run, current, onPreparing, true);
  // A large picture is sent as its marked corner. If that corner holds no mark, the mark may sit
  // elsewhere (a collage, a cropped picture), so the whole picture is scanned too.
  if (first?.kind === 'nothing' && first.viaCorner && !first.unsafe && current()) {
    return cleanWhenFree(input, run, current, onPreparing, false);
  }
  return first;
}

/** Sends a picture, asking again for a while when the server is busy with others. */
async function cleanWhenFree(input: LocalImage, run: Run, current: () => boolean, onPreparing: () => void, allowCorner: boolean): Promise<CleanOutcome | null> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await cleanOnce(input, run, current, onPreparing, allowCorner);
    } catch (error) {
      if (!(error instanceof ServerBusy) || attempt >= BUSY_RETRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, BUSY_RETRY_MS));
      if (!current()) return null;
    }
  }
}

async function cleanOnce(input: LocalImage, run: Run, current: () => boolean, onPreparing: () => void, allowCorner: boolean): Promise<CleanOutcome | null> {
  let upload: LocalImage | null = null;
  let corner: UploadCorner | null = null;
  let cornerPlan: CornerPlan | null = null;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    try {
      cornerPlan = allowCorner ? await prepareCorner(input, () => !current(), onPreparing) : null;
      if (cornerPlan) {
        upload = cornerPlan.image;
        corner = cornerPlan.corner;
      } else {
        upload = await prepareUpload(input, () => !current(), onPreparing);
      }
    } catch (error) {
      if (error instanceof Cancelled || error instanceof PlainError) throw error;
      throw new PlainError('This image could not be prepared for upload. Choose another image.', false);
    }
    // A cancel that landed after the last preparation step is honoured here, before anything is sent.
    if (!current()) return null;

    const form = new FormData();
    form.append('file', new File(upload.uri), upload.name);
    if (corner) {
      form.append('frameWidth', String(corner.frameWidth));
      form.append('frameHeight', String(corner.frameHeight));
      form.append('cropLeft', String(corner.left));
      form.append('cropTop', String(corner.top));
    }
    // The timeout covers the request and the download of the body; it is cleared in the finally below.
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
    if (!current()) return null;
    const contentType = response.headers.get('content-type') ?? '';

    if (!response.ok) {
      const refusal = refusalMessage(response.status);
      if (response.status === 503) throw new ServerBusy(refusal.text);
      throw new PlainError(refusal.text, refusal.retry);
    }
    if (contentType.includes('application/json')) {
      // An OK JSON answer means the server kept the picture as it was. `unchanged-unsafe` says it found a
      // likely mark but removing it would damage the area; anything else means no mark was found.
      const body = await response.json().catch(() => null) as { applied?: unknown; repairMode?: unknown } | null;
      if (!current()) return null;
      if (body?.applied !== false) throw new PlainError('The image could not be cleaned. Try again in a moment.');
      return { kind: 'nothing', unsafe: body.repairMode === 'unchanged-unsafe', viaCorner: !!corner };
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
    if (!current()) return null;
    if (bytes.byteLength === 0) throw new PlainError('The image could not be cleaned. Try again in a moment.');
    if (bytes.byteLength > MAX_OUTPUT_BYTES) throw new PlainError(tooLarge, false);
    // A corner upload comes back as the cleaned corner; it goes back into the untouched original here.
    let full = bytes;
    if (corner) {
      let pasted: Uint8Array | null = null;
      try {
        pasted = await pasteCorner(cornerPlan?.base ?? input.uri, bytes, corner);
      } catch {
        pasted = null;
      }
      if (!current()) return null;
      if (!pasted) throw new PlainError('The cleaned corner could not be put back into the picture. Try again.', false);
      if (pasted.byteLength > MAX_OUTPUT_BYTES) throw new PlainError(tooLarge, false);
      full = pasted;
    }
    // A folder of its own lets the file carry the picture's name, which the gallery and shares show.
    const holder = new Directory(Paths.cache, `gemclean-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    holder.create({ intermediates: true, idempotent: true });
    const output = new File(holder, cleanedName(input.name));
    output.create({ overwrite: true });
    await output.write(full);
    if (!current()) {
      deleteResultQuietly(output.uri);
      return null;
    }
    // Only the server's own count is shown; a missing or unreadable header leaves the number out.
    const header = Number(response.headers.get('x-gemclean-mark-count'));
    return {
      kind: 'cleaned',
      image: {
        uri: output.uri,
        name: cleanedName(input.name),
        mimeType: 'image/png',
        size: output.size ?? full.byteLength,
        width: corner ? corner.frameWidth : upload.width,
        height: corner ? corner.frameHeight : upload.height,
      },
      markCount: Number.isInteger(header) && header > 0 ? header : null,
      trace: response.headers.get('x-gemclean-trace') === '1',
    };
  } finally {
    clearTimeout(timeout);
    // The prepared copy is only needed for the upload; the picked picture itself is never touched.
    if (upload && upload.uri !== input.uri) deleteQuietly(upload.uri);
    if (cornerPlan?.baseIsCopy) deleteQuietly(cornerPlan.base);
  }
}

/** Writes one cleaned picture into a folder the person picked. */
async function writeToFolder(folder: Directory, image: LocalImage) {
  const bytes = await new File(image.uri).bytes();
  let target: File;
  try {
    target = folder.createFile(image.name, 'image/png');
  } catch {
    // A file of that name is already there (Android renames on its own; iOS refuses).
    target = folder.createFile(image.name.replace(/\.png$/i, `-${Date.now()}.png`), 'image/png');
  }
  await target.write(bytes);
}

function AppContent() {
  const [source, setSource] = useState<LocalImage | null>(null);
  const [result, setResult] = useState<LocalImage | null>(null);
  const [stage, setStage] = useState<Stage>('empty');
  const [message, setMessage] = useState('');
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
  const [folderSaving, setFolderSaving] = useState(false);
  const [picking, setPicking] = useState<'gallery' | 'zip' | null>(null);
  const [batch, setBatchState] = useState<Batch | null>(null);
  const runRef = useRef<Run | null>(null);
  const batchRef = useRef<Batch | null>(null);
  const batchRunRef = useRef<Run | null>(null);
  const itemRunRef = useRef<Run | null>(null);
  // Set before the first await, so a second tap in the same frame is ignored; the state above only draws.
  const savingRef = useRef(false);
  const sharingRef = useRef(false);
  const folderRef = useRef(false);
  /** Pictures already in the ZIP being written, or null when none is. */
  const [zipping, setZipping] = useState<number | null>(null);
  const zippingRef = useRef(false);
  const pickingRef = useRef(false);
  /** The single result that has been saved to a folder, so leaving it needs no question. */
  const keptUriRef = useRef<string | null>(null);
  /** The result last handed to another app, which may still be reading the file. */
  const sharedUriRef = useRef<string | null>(null);
  /** What the glass dock blurs on Android: the scrolling screen behind it. */
  const blurTargetRef = useRef<ComponentRef<typeof View> | null>(null);
  const { height: windowHeight } = useWindowDimensions();

  useEffect(clearLeftovers, []);

  // Leaving the screen ends any upload still in flight.
  useEffect(() => () => {
    runRef.current?.controller.abort();
    batchRunRef.current?.controller.abort();
    itemRunRef.current?.controller.abort();
  }, []);

  // The screen stays on while a picture or a batch is being cleaned: Android pauses the app when
  // the screen sleeps, which would stall a long batch halfway. It is released as soon as work ends.
  const working = stage === 'cleaning' || batch?.phase === 'running' || zipping !== null;
  useEffect(() => {
    if (!working) return;
    activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => undefined);
    return () => {
      deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => undefined);
    };
  }, [working]);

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

  /** The batch lives in a ref for the running loop and in state for the screen; both change together. */
  const commitBatch = (next: Batch | null) => {
    batchRef.current = next;
    setBatchState(next);
  };
  const patchBatch = (patch: Partial<Batch>) => {
    const current = batchRef.current;
    if (current) commitBatch({ ...current, ...patch });
  };
  const patchItem = (id: string, patch: Partial<BatchItem>) => {
    const current = batchRef.current;
    if (current) commitBatch({ ...current, items: current.items.map((item) => (item.id === id ? { ...item, ...patch } : item)) });
  };

  /** Stops any batch and removes the files it wrote: ZIP entries and cleaned copies. */
  const discardBatch = () => {
    const run = batchRunRef.current;
    if (run) {
      run.reason = 'user';
      run.controller.abort();
    }
    const item = itemRunRef.current;
    if (item) {
      item.reason = 'user';
      item.controller.abort();
    }
    batchRunRef.current = null;
    itemRunRef.current = null;
    const current = batchRef.current;
    if (current) {
      for (const entry of current.items) if (entry.result) deleteResultQuietly(entry.result.uri);
      if (current.folderUri) deleteFolderQuietly(current.folderUri);
    }
    commitBatch(null);
  };

  /** Removes the single result's file, unless another app may be reading it; the next launch clears that one. */
  const dropResult = () => {
    if (result && sharedUriRef.current !== result.uri) deleteResultQuietly(result.uri);
  };

  /** What leaving the current screen would lose, as a question; null when nothing would be lost. */
  const lossQuestion = (): { title: string; text: string } | null => {
    if (batchRunRef.current) return { title: 'Stop and leave?', text: 'The batch is still running. Cleaned pictures you have not saved will be removed from this device.' };
    if (batchRef.current?.items.some((item) => item.status === 'cleaned' && !item.saved && !item.kept)) {
      return { title: 'Leave this batch?', text: 'Cleaned pictures you have not saved will be removed from this device.' };
    }
    if (result && !saved && keptUriRef.current !== result.uri) return { title: 'Leave without saving?', text: 'The cleaned picture is not saved yet and will be removed from this device.' };
    return null;
  };

  /** Runs `leave` at once, or after asking when something would be lost. */
  const leaveWith = (leave: () => void) => {
    if (zippingRef.current || folderRef.current || savingRef.current) {
      Alert.alert('Still saving', 'Wait for your pictures to be saved before leaving.');
      return;
    }
    const question = lossQuestion();
    if (!question) {
      leave();
      return;
    }
    Alert.alert(question.title, question.text, [
      { text: 'Stay', style: 'cancel' },
      { text: 'Leave', style: 'destructive', onPress: leave },
    ]);
  };

  /** Back to the start screen, from either the single picture or a batch. */
  const startOver = () => leaveWith(() => {
    runRef.current?.controller.abort();
    runRef.current = null;
    discardBatch();
    dropResult();
    setSource(null);
    setResult(null);
    setStage('empty');
    setMarkCount(0);
    setSavedUri(null);
    setHolding(false);
    say('');
  });

  /** Another picture from the result screen: the unsaved one is asked about before the gallery opens. */
  const pickAnother = () => leaveWith(() => void pickImages());

  const openSingle = (image: LocalImage) => {
    discardBatch();
    dropResult();
    setSource(image);
    setResult(null);
    setMarkCount(0);
    setSavedUri(null);
    setHolding(false);
    setShowing('before');
    setStage('ready');
    setCanRetry(true);
    say('Ready to scan for Gemini marks.');
  };

  const openBatch = (images: LocalImage[], notice: string, folderUri: string | null) => {
    runRef.current?.controller.abort();
    runRef.current = null;
    setSource(null);
    setResult(null);
    setStage('empty');
    commitBatch({
      items: images.map((image, index) => ({
        id: `${Date.now()}-${index}`,
        source: image,
        status: 'queued',
        result: null,
        markCount: null,
        note: 'Waiting to be cleaned',
        retry: true,
        saved: false,
        kept: false,
      })),
      phase: 'ready',
      notice,
      folderUri,
    });
  };

  const pickImages = async () => {
    if (pickingRef.current) return;
    pickingRef.current = true;
    setPicking('gallery');
    try {
      const picked = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsMultipleSelection: true,
        // 0 asks for as many as Android's own picker allows (usually 100 at a time).
        selectionLimit: 0,
        quality: 1,
      });
      if (picked.canceled || !picked.assets.length) return;
      const images = picked.assets.map(fromPickerAsset);
      if (images.length === 1) {
        openSingle(images[0]);
        return;
      }
      openBatch(images, '', null);
    } catch {
      Alert.alert('Could not open your gallery', 'Try again.');
    } finally {
      pickingRef.current = false;
      setPicking(null);
    }
  };

  /**
   * Reads the pictures out of a ZIP the person picks. The picker's cache copy is read in pieces, each
   * picture is written to a folder of its own as soon as it is complete, and the copy is then removed.
   */
  const importZip = async () => {
    if (pickingRef.current) return;
    pickingRef.current = true;
    setPicking('zip');
    let pickedUri: string | null = null;
    let folder: Directory | null = null;
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        // Android file providers often report a ZIP as octet-stream; the name is checked below.
        type: ['application/zip', 'application/x-zip-compressed', 'application/octet-stream'],
        copyToCacheDirectory: true,
        multiple: false,
      });
      if (picked.canceled || !picked.assets.length) return;
      const asset = picked.assets[0];
      pickedUri = asset.uri;
      const isZip = /\.zip$/i.test(asset.name) || /zip/i.test(asset.mimeType ?? '');
      if (!isZip) {
        Alert.alert('Not a ZIP file', 'Choose a .zip file that holds PNG, JPG, WebP or HEIC pictures.');
        return;
      }
      const archive = new File(asset.uri);
      const size = asset.size ?? archive.size ?? 0;
      if (!size) throw new ZipReadError('empty');

      folder = new Directory(Paths.cache, `gemclean-zip-${Date.now()}`);
      folder.create({ intermediates: true, idempotent: true });
      const reader = createZipImageReader({ maxEntryBytes: MAX_ZIP_ENTRY_BYTES });
      const images: LocalImage[] = [];
      const handle = archive.open(FileMode.ReadOnly);
      try {
        const total = handle.size ?? size;
        while ((handle.offset ?? 0) < total) {
          const chunk = await handle.readBytes(Math.min(ZIP_CHUNK_BYTES, total - (handle.offset ?? 0)));
          if (!chunk.length) break;
          reader.push(chunk, (handle.offset ?? total) >= total);
          for (const entry of reader.drain()) {
            // The file name is this app's own; the entry's name is only ever shown.
            const file = new File(folder, `${entry.index}.${entry.extension}`);
            file.create({ overwrite: true });
            await file.write(entry.bytes);
            const dimensions = await Image.getSize(file.uri).catch(() => null);
            images.push({
              uri: file.uri,
              name: entry.name,
              mimeType: entry.mimeType,
              size: entry.bytes.byteLength,
              width: dimensions?.width,
              height: dimensions?.height,
            });
          }
        }
      } finally {
        handle.close();
      }

      const notice = describeSkips(reader.skips);
      if (!images.length) {
        deleteFolderQuietly(folder.uri);
        Alert.alert('No pictures found', notice || 'This ZIP holds no PNG, JPG, WebP or HEIC pictures.');
        return;
      }
      openBatch(images, notice, folder.uri);
      folder = null;
    } catch (error) {
      if (folder) deleteFolderQuietly(folder.uri);
      Alert.alert('Could not open the ZIP', error instanceof ZipReadError
        ? 'This file is damaged or is not a ZIP archive. Choose another file.'
        : 'The ZIP could not be read on this device. Try again, or choose the pictures from your gallery.');
    } finally {
      // The picker's copy lives in this app's cache; the pictures are already out of it.
      if (pickedUri) deleteQuietly(pickedUri);
      pickingRef.current = false;
      setPicking(null);
    }
  };

  const clean = async (again = false) => {
    const input = again ? result : source;
    if (!input || runRef.current) return;
    const run: Run = { controller: new AbortController(), reason: null };
    runRef.current = run;
    const current = () => runRef.current === run;
    setHolding(false);
    setStage('cleaning');
    setCanRetry(true);
    say(again ? 'Scanning the cleaned result again…' : 'Scanning for Gemini marks…');

    try {
      const outcome = await cleanImage(input, run, current, () => say('Preparing the image for secure upload…'));
      if (!outcome || !current()) return;
      if (outcome.kind === 'nothing') {
        if (again && result) {
          setStage('complete');
          say(outcome.unsafe
            ? 'Scan complete. A likely mark was left in place, because removing it would damage this area. The cleaned picture is unchanged.'
            : 'Scan complete. No additional Gemini marks were found.');
        } else {
          setStage('nothing');
          say(outcome.unsafe
            ? 'A likely Gemini mark was found but left in place, because removing it would damage this area. The picture is unchanged.'
            : 'No Gemini mark was found. The picture is unchanged.');
        }
        return;
      }
      const cleanedCount = outcome.markCount;
      const previous = again ? markCount : 0;
      const nextCount = cleanedCount !== null && previous !== null ? previous + cleanedCount : null;
      // A rescan replaces the earlier result, which this app wrote and no longer shows.
      if (again) dropResult();
      setResult({ ...outcome.image, name: cleanedName((source ?? input).name) });
      setMarkCount(nextCount);
      setShowing('after');
      setStage('complete');
      // The running total sits on the quiet line under this one; the status says what this scan did.
      say(outcome.trace
        ? 'Clean complete, but a trace of the mark may still show. Compare before and after.'
        : !again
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

  /** Cleans the queued pictures one at a time, without pauses, until none are left. */
  const runBatch = async () => {
    if (batchRunRef.current || !batchRef.current) return;
    const run: Run = { controller: new AbortController(), reason: null };
    batchRunRef.current = run;
    const current = () => batchRunRef.current === run;
    patchBatch({ phase: 'running' });
    try {
      while (current()) {
        const next = batchRef.current?.items.find((item) => item.status === 'queued');
        if (!next) break;
        patchItem(next.id, { status: 'cleaning', note: 'Scanning for Gemini marks' });
        const itemRun: Run = { controller: new AbortController(), reason: null };
        itemRunRef.current = itemRun;
        try {
          const outcome = await cleanImage(next.source, itemRun, current, () => patchItem(next.id, { note: 'Preparing for upload' }));
          if (!outcome || !current()) break;
          if (outcome.kind === 'cleaned') {
            patchItem(next.id, {
              status: 'cleaned',
              result: outcome.image,
              markCount: outcome.markCount,
              note: `${outcome.markCount ? `${plural(outcome.markCount, 'mark')} removed` : 'Cleaned'}${outcome.trace ? ', a trace may still show' : ''}`,
            });
          } else {
            patchItem(next.id, {
              status: 'nothing',
              note: outcome.unsafe ? 'Likely mark left: removing it would damage the picture' : 'No Gemini mark found',
            });
          }
        } catch (error) {
          if (!current() || error instanceof Cancelled) break;
          const timedOut = itemRun.reason === 'timeout';
          patchItem(next.id, {
            status: 'failed',
            retry: timedOut || !(error instanceof PlainError) || error.retry,
            note: rowFailure(error, timedOut),
          });
        } finally {
          if (itemRunRef.current === itemRun) itemRunRef.current = null;
        }
      }
    } finally {
      if (current()) {
        batchRunRef.current = null;
        const left = batchRef.current?.items.some((item) => item.status === 'queued');
        patchBatch({ phase: left ? 'stopped' : 'done' });
      }
    }
  };

  /** Stops the batch after the picture in flight; pictures not yet cleaned stay queued. */
  const cancelBatch = () => {
    const run = batchRunRef.current;
    if (!run) return;
    run.reason = 'user';
    run.controller.abort();
    const item = itemRunRef.current;
    if (item) {
      item.reason = 'user';
      item.controller.abort();
    }
    batchRunRef.current = null;
    itemRunRef.current = null;
    const current = batchRef.current;
    if (current) {
      commitBatch({
        ...current,
        phase: 'stopped',
        items: current.items.map((entry) => (entry.status === 'cleaning' ? { ...entry, status: 'queued', note: 'Waiting to be cleaned' } : entry)),
      });
    }
  };

  const retryFailed = () => {
    const current = batchRef.current;
    if (!current || batchRunRef.current) return;
    commitBatch({
      ...current,
      items: current.items.map((entry) => (entry.status === 'failed' && entry.retry ? { ...entry, status: 'queued', note: 'Waiting to be cleaned' } : entry)),
    });
    void runBatch();
  };

  // Android's Back steps back inside the app: it stops a scan, or returns to the start screen, and
  // only leaves the app from there.
  const goBackRef = useRef<() => boolean>(() => false);
  useEffect(() => {
    goBackRef.current = () => {
      if (stage === 'cleaning') cancel();
      else if (source || batch) startOver();
      else return false;
      return true;
    };
  });
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => goBackRef.current());
    return () => subscription.remove();
  }, []);

  /** Asks once for permission to add photos; true when the app may save. */
  const mayAddPhotos = async () => {
    const permission = await requestMediaPermissions(true, ['photo']);
    if (permission.granted) return true;
    Alert.alert('Permission needed', 'Allow GemClean to add photos, so cleaned pictures can be saved to your gallery.');
    return false;
  };

  const save = async () => {
    if (!result || savingRef.current || savedUri === result.uri) return;
    savingRef.current = true;
    const target = result.uri;
    setSaving(true);
    try {
      if (!(await mayAddPhotos())) return;
      await Asset.create(target);
      setSavedUri(target);
      Alert.alert('Saved', 'The cleaned picture is now in your gallery.');
    } catch {
      Alert.alert('Could not save', 'The cleaned picture could not be saved to your gallery. Try again, or save it to a folder.');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const saveAllToGallery = async () => {
    const current = batchRef.current;
    const pending = current?.items.filter((item) => item.status === 'cleaned' && item.result && !item.saved) ?? [];
    if (!pending.length || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      if (!(await mayAddPhotos())) return;
      let added = 0;
      for (const item of pending) {
        try {
          await Asset.create(item.result!.uri);
          patchItem(item.id, { saved: true });
          added += 1;
        } catch {
          // Counted below; the others are still saved.
        }
      }
      const missed = pending.length - added;
      Alert.alert(missed ? 'Partly saved' : 'Saved', missed
        ? `${plural(added, 'picture')} saved to your gallery; ${missed} could not be saved. Try again, or save them to a folder.`
        : `${plural(added, 'cleaned picture')} now in your gallery.`);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  /** Lets the person choose any folder (Downloads, a memory card, a cloud drive) and writes the pictures there. */
  const saveToFolder = async (images: LocalImage[]) => {
    if (!images.length || folderRef.current) return;
    folderRef.current = true;
    setFolderSaving(true);
    try {
      let folder: Directory;
      try {
        folder = await Directory.pickDirectoryAsync(FIRST_FOLDER);
      } catch (error) {
        // Closing the folder picker is not an error worth a message.
        if (!/cancel/i.test(error instanceof Error ? error.message : String(error))) {
          Alert.alert('Could not open your folders', 'Try again, or save to the gallery instead.');
        }
        return;
      }
      let written = 0;
      for (const image of images) {
        try {
          await writeToFolder(folder, image);
          written += 1;
          const item = batchRef.current?.items.find((entry) => entry.result?.uri === image.uri);
          if (item) patchItem(item.id, { kept: true });
          else keptUriRef.current = image.uri;
        } catch {
          // Counted below.
        }
      }
      const missed = images.length - written;
      if (!written) {
        Alert.alert('Could not save', 'This folder does not accept new files. Choose another folder.');
      } else {
        Alert.alert(missed ? 'Partly saved' : 'Saved', missed
          ? `${plural(written, 'picture')} saved to ${folderLabel(folder)}; ${missed} could not be written.`
          : `${written === 1 ? 'The cleaned picture is' : `${written} cleaned pictures are`} now in ${folderLabel(folder)}.`);
      }
    } finally {
      folderRef.current = false;
      setFolderSaving(false);
    }
  };

  /** Writes every cleaned picture of the batch into one ZIP, in a folder the person picks. */
  const downloadZip = async () => {
    const items = batchRef.current?.items.filter((item) => item.status === 'cleaned' && item.result) ?? [];
    if (!items.length || zippingRef.current || folderRef.current) return;
    zippingRef.current = true;
    const files: File[] = [];
    try {
      let folder: Directory;
      try {
        folder = await Directory.pickDirectoryAsync(FIRST_FOLDER);
      } catch (error) {
        // Closing the folder picker is not an error worth a message.
        if (!/cancel/i.test(error instanceof Error ? error.message : String(error))) {
          Alert.alert('Could not open your folders', 'Try again, or save to the gallery instead.');
        }
        return;
      }
      setZipping(0);
      const stamp = new Date().toISOString().slice(0, 19).replace(/\D/g, '');
      let next = 0;
      while (next < items.length) {
        const file = folder.createFile(`gemclean-${stamp}${files.length ? `-part${files.length + 1}` : ''}.zip`, 'application/zip');
        files.push(file);
        const output = file.open(FileMode.WriteOnly);
        try {
          const zip = createZipWriter((bytes) => output.writeBytes(bytes));
          while (next < items.length && zip.size < ZIP_PART_BYTES) {
            const image = items[next].result!;
            const input = new File(image.uri).open(FileMode.ReadOnly);
            try {
              await zip.add(image.name, async () => {
                const piece = await input.readBytes(ZIP_CHUNK_BYTES);
                return piece.length ? piece : null;
              });
            } finally {
              input.close();
            }
            next += 1;
            setZipping(next);
          }
          await zip.finish();
        } finally {
          output.close();
        }
      }
      for (const item of items) patchItem(item.id, { kept: true });
      Alert.alert('ZIP saved', `${plural(items.length, 'cleaned picture')} saved in ${files.length === 1 ? 'one ZIP' : `${files.length} ZIP files`} in ${folderLabel(folder)}.`);
    } catch {
      // A half-written archive would look finished but not open, so it is removed.
      for (const file of files) deleteQuietly(file.uri);
      Alert.alert('Could not make the ZIP', 'The folder may not accept new files, or the phone may be out of space. Choose another folder, or save to the gallery.');
    } finally {
      zippingRef.current = false;
      setZipping(null);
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
      sharedUriRef.current = result.uri;
      await Sharing.shareAsync(result.uri, { dialogTitle: 'Share cleaned picture', mimeType: 'image/png', UTI: 'public.png' });
    } catch {
      Alert.alert('Could not share', 'The share sheet could not open the cleaned picture. Try again.');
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
  const home = !source && !batch;

  const counts = useMemo(() => {
    const items = batch?.items ?? [];
    const count = (status: BatchStatus) => items.filter((item) => item.status === status).length;
    return {
      total: items.length,
      queued: count('queued'),
      cleaned: count('cleaned'),
      nothing: count('nothing'),
      failed: count('failed'),
      retryable: items.filter((item) => item.status === 'failed' && item.retry).length,
      unsaved: items.filter((item) => item.status === 'cleaned' && !item.saved).length,
      finished: items.length - count('queued') - count('cleaning'),
    };
  }, [batch]);

  const batchStatus = (() => {
    if (!batch) return '';
    switch (batch.phase) {
      case 'opening': return 'Opening the ZIP…';
      case 'ready': return `${plural(counts.total, 'picture')} ready to clean.`;
      case 'running': return `Cleaning picture ${Math.min(counts.finished + 1, counts.total)} of ${counts.total}…`;
      case 'stopped': return `Stopped. ${plural(counts.queued, 'picture')} not cleaned yet.`;
      case 'done': return [
        `${counts.cleaned} cleaned`,
        counts.nothing ? `${counts.nothing} without a mark` : '',
        counts.failed ? `${counts.failed} could not be cleaned` : '',
      ].filter(Boolean).join(', ') + '.';
    }
  })();

  const cleanedImages = batch?.items.filter((item) => item.status === 'cleaned' && item.result).map((item) => item.result!) ?? [];

  /** The dock's contents, for whichever screen is showing; null shows no dock. */
  const dock = (() => {
    if (batch) {
      if (batch.phase === 'ready') {
        return <View style={styles.dockFill}><ActionButton label={`Clean ${plural(counts.total, 'picture')}`} icon="zap" onPress={() => void runBatch()} /></View>;
      }
      if (batch.phase === 'running') {
        return (
          <>
            <View style={styles.dockFill}>
              <ActionButton label={`${counts.finished} of ${counts.total} done`} onPress={() => {}} disabled busy />
            </View>
            <DockButton icon="x" label="Stop" onPress={cancelBatch} accessibilityLabel="Stop the batch" />
          </>
        );
      }
      if (batch.phase === 'stopped' || batch.phase === 'done') {
        if (!counts.cleaned) return null;
        if (counts.cleaned > ZIP_DOWNLOAD_OVER) {
          return (
            <>
              <DockButton
                icon={counts.unsaved ? 'image' : 'check'}
                label={counts.unsaved ? 'Gallery' : 'Saved'}
                onPress={() => void saveAllToGallery()}
                busy={saving}
                disabled={saving || !counts.unsaved}
                accessibilityLabel={counts.unsaved ? `Save ${plural(counts.unsaved, 'picture')} to gallery` : 'All pictures are in your gallery'}
              />
              <View style={styles.dockFill}>
                <ActionButton
                  label={zipping === null ? `Download ${counts.cleaned} as ZIP` : `Zipping ${zipping} of ${counts.cleaned}…`}
                  icon="download"
                  onPress={() => void downloadZip()}
                  disabled={zipping !== null || folderSaving}
                  busy={zipping !== null}
                />
              </View>
            </>
          );
        }
        return (
          <>
            <DockButton icon="folder" label="Folder" onPress={() => void saveToFolder(cleanedImages)} busy={folderSaving} disabled={folderSaving} accessibilityLabel="Save all cleaned pictures to a folder" />
            <View style={styles.dockFill}>
              {counts.unsaved ? (
                <ActionButton label={saving ? 'Saving…' : `Save ${counts.unsaved} to gallery`} icon="download" onPress={() => void saveAllToGallery()} disabled={saving} busy={saving} />
              ) : (
                <ActionButton label="All in gallery" icon="check" onPress={() => {}} variant="secondary" disabled />
              )}
            </View>
          </>
        );
      }
      return null;
    }
    if (!source) {
      return (
        <>
          <DockButton icon="archive" label="ZIP" onPress={() => void importZip()} busy={picking === 'zip'} disabled={picking !== null} accessibilityLabel="Import a ZIP file of pictures" />
          <View style={styles.dockFill}>
            <ActionButton label="Choose pictures" icon="image" onPress={() => void pickImages()} busy={picking === 'gallery'} disabled={picking !== null} />
          </View>
        </>
      );
    }
    if (stage === 'ready') return <View style={styles.dockFill}><ActionButton label="Scan & clean" icon="zap" onPress={() => void clean(false)} /></View>;
    if (stage === 'cleaning') {
      return (
        <>
          <View style={styles.dockFill}><ActionButton label={rescanning ? 'Scanning…' : 'Cleaning…'} onPress={() => {}} disabled busy /></View>
          <DockButton icon="x" label="Cancel" onPress={cancel} accessibilityLabel={rescanning ? 'Cancel scan' : 'Cancel cleaning'} />
        </>
      );
    }
    if (stage === 'complete' && result) {
      return (
        <>
          <DockButton icon="folder" label="Folder" onPress={() => void saveToFolder([result])} busy={folderSaving} disabled={folderSaving} accessibilityLabel="Save the cleaned picture to a folder" />
          <View style={styles.dockFill}>
            {saved ? (
              <ActionButton label="In gallery" icon="check" onPress={() => {}} variant="secondary" disabled accessibilityLabel="Saved to gallery" />
            ) : (
              <ActionButton label={saving ? 'Saving…' : 'Save to gallery'} icon="download" onPress={() => void save()} disabled={saving} busy={saving} />
            )}
          </View>
          <DockButton icon="share-2" label="Share" onPress={() => void share()} disabled={sharing} accessibilityLabel="Share the cleaned picture" />
        </>
      );
    }
    if (stage === 'error' && canRetry) return <View style={styles.dockFill}><ActionButton label="Try again" icon="rotate-ccw" onPress={() => void clean(false)} /></View>;
    return <View style={styles.dockFill}><ActionButton label="Choose another picture" icon="image" onPress={() => void pickImages()} /></View>;
  })();

  return (
    <SafeAreaView style={styles.safe} edges={['top']}>
      <StatusBar style={isDark ? 'light' : 'dark'} />
      {/* The header stays put while the screen scrolls under it; a hairline divides the two. */}
      <View style={styles.header}>
        {home ? (
          <Image source={appIcon} alt="" style={styles.barIcon} accessibilityIgnoresInvertColors accessible={false} />
        ) : (
          <Control onPress={startOver} style={styles.backButton} pressedStyle={styles.dockButtonPressed} accessibilityLabel="Back to the start">
            <Feather name="chevron-left" size={tokens.icon.md} color={color.ink} />
          </Control>
        )}
        <View style={styles.headerText}>
          <Text style={styles.headerNote} numberOfLines={1}>
            {batch ? 'Batch' : source ? 'One picture' : 'Gemini watermark cleaner'}
          </Text>
          <Text style={styles.wordmark} accessibilityRole="header">GemClean.</Text>
        </View>
        {batch && batch.phase !== 'opening' && (
          <View style={styles.headerChip}>
            <Text style={styles.headerChipText}>{plural(batch.items.length, 'picture')}</Text>
          </View>
        )}
      </View>
      <BlurTargetView ref={blurTargetRef} style={styles.blurTarget}>
      {/* One list for every screen: a batch can hold hundreds of pictures, and only the rows in view are drawn. */}
      <FlatList
        data={batch?.items ?? NO_ITEMS}
        keyExtractor={(item) => item.id}
        renderItem={({ item, index }) => (
          <View style={[styles.listRow, index === 0 && styles.listFirst, index === counts.total - 1 && styles.listLast]}>
            <BatchRow item={item} />
          </View>
        )}
        contentContainerStyle={[styles.scroll, dock && styles.scrollDocked]}
        showsVerticalScrollIndicator={false}
        ListHeaderComponent={<View style={styles.section}>
        {home && (
          <>
            <View style={styles.intro}>
              <Text style={styles.title} accessibilityRole="header">
                <Text style={styles.titleLight}>Remove{'\n'}</Text>
                <Text>every mark.{'\n'}</Text>
                <Text style={styles.titleLight}>Keep the picture.</Text>
              </Text>
              <Text style={styles.lead}>Finds and removes visible Gemini marks, one or several per picture.</Text>
            </View>
            <View style={styles.startCards}>
              <StartCard
                tone="green"
                icon="image"
                title="From your gallery"
                text="One picture, or many at once."
                detail="PNG, JPG, WebP or HEIC"
                onPress={() => void pickImages()}
                busy={picking === 'gallery'}
                disabled={picking !== null}
                accessibilityLabel="Choose one or more pictures from your gallery"
              />
              <StartCard
                tone="plain"
                icon="archive"
                title="A ZIP of pictures"
                text="Every picture in one archive."
                detail="ZIP files of any size"
                onPress={() => void importZip()}
                busy={picking === 'zip'}
                disabled={picking !== null}
                accessibilityLabel="Import a ZIP file of pictures"
              />
            </View>
          </>
        )}

        {source && !batch && (
          <View style={styles.stage}>
            <View style={styles.frameCard}>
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
              ) : preview && (
                <Image
                  source={{ uri: preview.uri }}
                  style={[styles.picture, { maxHeight: frameMaxHeight }, frameRatio ? { aspectRatio: frameRatio } : styles.pictureFallback]}
                  resizeMode="contain"
                  alt={preview === result ? 'The cleaned picture' : 'The original picture'}
                />
              )}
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
            </View>

            <View style={styles.statusBlock}>
              <Text style={styles.fileName} numberOfLines={1}>{source.name}</Text>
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

            <View style={styles.actions}>
              {result && stage === 'complete' && (
                <ActionButton label="Scan again" icon="refresh-cw" onPress={() => void clean(true)} variant="secondary" accessibilityLabel="Scan the cleaned result again" />
              )}
              {stage !== 'cleaning' && (
                <ActionButton label={stage === 'complete' ? 'Clean another picture' : 'Choose another picture'} onPress={pickAnother} variant="quiet" />
              )}
            </View>
          </View>
        )}

        {batch && (
          <View style={styles.stage}>
            <View style={styles.summaryCard}>
              <Text style={styles.summaryLabel}>{batch.phase === 'done' ? 'Cleaned' : 'This batch'}</Text>
              <Text style={styles.summaryFigure}>
                {batch.phase === 'ready' ? counts.total : counts.cleaned}
                <Text style={styles.summaryOf}>{batch.phase === 'ready' ? ' pictures' : ` of ${counts.total}`}</Text>
              </Text>
              <View style={styles.summaryTrack} accessible={false}>
                <View style={[styles.summaryFill, { width: `${counts.total ? Math.round((counts.finished / counts.total) * 100) : 0}%` }]} />
              </View>
              <View style={styles.status} accessibilityLiveRegion="polite">
                <Text style={styles.summaryStatus}>{batchStatus}</Text>
              </View>
            </View>

            {batch.notice ? (
              <View style={styles.noteBlock}>
                <Text style={styles.statusNote}>{batch.notice}</Text>
              </View>
            ) : null}

            <View style={styles.listHead}>
              <Text style={styles.listTitle}>Pictures</Text>
              {counts.failed > 0 && <Text style={styles.listMeta}>{plural(counts.failed, 'problem')}</Text>}
            </View>
          </View>
        )}
        </View>}
        ListFooterComponent={<View style={[styles.section, styles.sectionAfter]}>
        {batch && (batch.phase === 'stopped' || batch.phase === 'done') && (
              <View style={styles.actions}>
                {counts.cleaned > ZIP_DOWNLOAD_OVER && <ActionButton label={folderSaving ? 'Saving…' : 'Save separately to a folder'} icon="folder" onPress={() => void saveToFolder(cleanedImages)} disabled={folderSaving || zipping !== null} busy={folderSaving} variant="secondary" />}
                {counts.queued > 0 && <ActionButton label={`Continue with ${plural(counts.queued, 'picture')}`} icon="play" onPress={() => void runBatch()} variant="secondary" />}
                {counts.retryable > 0 && <ActionButton label={`Try ${plural(counts.retryable, 'failed picture')} again`} icon="rotate-ccw" onPress={retryFailed} variant="secondary" />}
                <ActionButton label="Start a new batch" onPress={startOver} variant="quiet" />
              </View>
        )}

        <View style={styles.privacy}>
          <Feather name="shield" size={tokens.icon.sm} color={color.muted} />
          <Text style={styles.privacyText}>
            Pictures are cleaned in memory and not stored on the server. Only edit media you own or may use.{' '}
            <Text style={styles.privacyLink} accessibilityRole="link" onPress={openPrivacy}>Privacy policy</Text>
          </Text>
        </View>
        </View>}
      />
      </BlurTargetView>
      {dock && <Dock blurTarget={blurTargetRef}>{dock}</Dock>}
    </SafeAreaView>
  );
}

function openPrivacy() {
  Linking.openURL(PRIVACY_URL).catch(() => Alert.alert('Could not open the page', `No browser answered. The policy is at ${PRIVACY_URL}`));
}

/** How a batch row shows its status, in the current theme's colours. */
function rowIcon(status: BatchStatus): { name: IconName; ink: string; wash: string; label: string } {
  switch (status) {
    case 'queued': return { name: 'clock', ink: color.muted, wash: color.sunk, label: 'Waiting' };
    case 'cleaning': return { name: 'loader', ink: color.ink, wash: color.green, label: 'Cleaning' };
    case 'cleaned': return { name: 'check', ink: color.success, wash: color.successWash, label: 'Cleaned' };
    case 'nothing': return { name: 'minus', ink: color.muted, wash: color.sunk, label: 'Unchanged' };
    default: return { name: 'alert-circle', ink: color.error, wash: color.errorWash, label: 'Failed' };
  }
}

/** One picture in a batch: its thumbnail, its name and what happened to it. */
function BatchRow({ item }: { item: BatchItem }) {
  const icon = rowIcon(item.status);
  const shown = item.result ?? item.source;
  return (
    <View style={styles.row} accessible accessibilityLabel={`${item.source.name}. ${icon.label}. ${item.note}${item.saved ? '. In gallery' : ''}`}>
      <Image source={{ uri: shown.uri }} style={styles.rowThumb} resizeMode="cover" resizeMethod="resize" alt="" />
      <View style={styles.rowText}>
        <Text style={styles.rowName} numberOfLines={1}>{item.source.name}</Text>
        <Text style={[styles.rowNote, item.status === 'failed' && styles.statusError]} numberOfLines={2}>
          {item.note}{item.saved ? ', in gallery' : ''}
        </Text>
      </View>
      <View style={[styles.rowBadge, { backgroundColor: icon.wash }]}>
        {item.status === 'cleaning'
          ? <ActivityIndicator color={icon.ink} size="small" />
          : <Feather name={icon.name} size={tokens.icon.sm} color={icon.ink} />}
      </View>
    </View>
  );
}

/** One sentence on what a ZIP left out, or nothing when it left nothing out. */
function describeSkips(skips: ZipSkips): string {
  const parts = [
    skips.tooLarge ? `${plural(skips.tooLarge, 'picture')} too large to open` : '',
    skips.unreadable ? `${plural(skips.unreadable, 'picture')} that could not be read` : '',
  ].filter(Boolean);
  return parts.length ? `Left out of this ZIP: ${parts.join(', ')}.` : '';
}

export default function App() {
  const [fontsLoaded, fontError] = useFonts(FONTS);
  const ready = fontsLoaded || fontError !== null;
  // Follows the phone's light or dark setting, live: every screen below redraws in the new theme.
  applyTheme(useColorScheme());

  useEffect(() => {
    if (ready) void SplashScreen.hideAsync();
  }, [ready]);

  if (!ready) return null;
  return <SafeAreaProvider><AppContent /></SafeAreaProvider>;
}

const { font, size, lineHeight, tracking, space, radius, border, opacity, control, frame, icon, measure, elevation } = tokens;

/**
 * The current theme. Components read `color` and `styles` while they render, and the root
 * switches both before rendering when the phone's light or dark setting changes, so every
 * screen redraws in the new theme without losing what it is doing.
 */
let color: Palette = tokens.color;
let isDark = false;

function makeStyles(color: Palette) {
const softShadow = {
  shadowColor: color.shadow,
  shadowOpacity: 0.06,
  shadowRadius: 16,
  shadowOffset: { width: 0, height: 6 },
  elevation: elevation.card,
} as const;

return StyleSheet.create({
  safe: { flex: 1, backgroundColor: color.ground },
  blurTarget: { flex: 1, backgroundColor: color.ground },
  scroll: { paddingHorizontal: space.gutter, paddingTop: space.lg, paddingBottom: space.xxl + space.sm },
  /** What sits above and below the batch's rows. */
  section: { gap: space.xl },
  sectionAfter: { marginTop: space.xl },
  // Room for the floating dock, so the last control never sits under it.
  scrollDocked: { paddingBottom: control.primary + control.dockPad * 2 + space.xxl * 2 + space.xl },

  header: {
    flexDirection: 'row', alignItems: 'center', gap: space.md, minHeight: 64, paddingHorizontal: space.gutter,
    paddingVertical: space.sm, backgroundColor: color.ground, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: color.rule,
  },
  headerText: { flex: 1, gap: 0 },
  headerNote: { color: color.muted, fontFamily: font.body, fontSize: size.note, lineHeight: lineHeight.small },
  headerChip: { paddingHorizontal: space.md, paddingVertical: space.xs + space.hair, borderRadius: radius.control, backgroundColor: color.green },
  headerChipText: { color: color.greenInk, fontFamily: font.bodyMedium, fontSize: size.note },
  barIcon: { width: control.min - space.xs, height: control.min - space.xs, borderRadius: icon.barRadius + 2 },
  backButton: {
    width: control.min, height: control.min, borderRadius: radius.control, backgroundColor: color.surface,
    alignItems: 'center', justifyContent: 'center', ...softShadow,
  },
  wordmark: { color: color.ink, fontFamily: font.display, fontSize: size.title, lineHeight: lineHeight.body + 2, letterSpacing: tracking.title },

  intro: { gap: space.md, paddingTop: space.lg },
  title: { color: color.ink, fontFamily: font.display, fontSize: size.display, lineHeight: lineHeight.display, letterSpacing: tracking.display },
  titleLight: { fontFamily: font.body },
  lead: { color: color.muted, fontFamily: font.body, fontSize: size.lead, lineHeight: lineHeight.lead, maxWidth: measure.lead },

  startCards: { gap: space.md },
  startCard: { borderRadius: radius.card, padding: space.xl, gap: space.xs, minHeight: 188 },
  startGreen: { backgroundColor: color.green },
  startPlain: { backgroundColor: color.surface, ...softShadow },
  startPressed: { opacity: opacity.pressed, transform: [{ scale: 0.99 }] },
  startTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: space.lg },
  startBadge: { width: icon.badge, height: icon.badge, borderRadius: radius.control, backgroundColor: color.surface, alignItems: 'center', justifyContent: 'center' },
  startArrow: { width: icon.badge, height: icon.badge, borderRadius: radius.control, backgroundColor: color.surface, alignItems: 'center', justifyContent: 'center' },
  startBadgePlain: { backgroundColor: color.green },
  startArrowPlain: { backgroundColor: color.ink },
  startTitle: { fontFamily: font.display, fontSize: size.card, lineHeight: lineHeight.card, letterSpacing: tracking.title },
  startText: { fontFamily: font.body, fontSize: size.body, lineHeight: lineHeight.body },
  startDetail: { fontFamily: font.body, fontSize: size.note, lineHeight: lineHeight.small, marginTop: space.sm, opacity: 0.8 },

  stage: { gap: space.lg },
  frameCard: { backgroundColor: color.surface, borderRadius: radius.card, padding: space.md, gap: space.md, ...softShadow },
  picture: { width: '100%', maxHeight: frame.max, borderRadius: radius.frame, backgroundColor: color.sunk },
  pictureHold: { borderRadius: radius.frame },
  pictureHoldPressed: { opacity: 1 },
  pictureFallback: { height: frame.fallback },

  segment: { alignSelf: 'center', flexDirection: 'row', padding: space.segment, gap: space.hair, borderRadius: radius.control, backgroundColor: color.sunk },
  segmentItem: { minHeight: control.tab, minWidth: control.tabWidth, paddingHorizontal: space.lg, borderRadius: radius.control, alignItems: 'center', justifyContent: 'center' },
  segmentItemActive: { backgroundColor: color.ink },
  segmentPressed: { opacity: opacity.pressed },
  segmentText: { color: color.muted, fontFamily: font.bodyMedium, fontSize: size.label },
  segmentTextActive: { color: color.onInk },

  statusBlock: { gap: space.xs, paddingHorizontal: space.xs },
  fileName: { color: color.ink, fontFamily: font.bodyMedium, fontSize: size.body },
  status: { minHeight: control.status, gap: space.xs },
  statusText: { color: color.muted, fontFamily: font.body, fontSize: size.label, lineHeight: lineHeight.body },
  statusError: { color: color.error },
  statusNote: { color: color.muted, fontFamily: font.body, fontSize: size.label, lineHeight: lineHeight.body },

  summaryCard: { backgroundColor: color.green, borderRadius: radius.card, padding: space.xl, gap: space.sm },
  summaryLabel: { color: color.greenInk, fontFamily: font.body, fontSize: size.label },
  summaryFigure: { color: color.ink, fontFamily: font.display, fontSize: size.display, lineHeight: lineHeight.display, letterSpacing: tracking.display },
  summaryOf: { fontFamily: font.body, fontSize: size.title, letterSpacing: 0, color: color.greenInk },
  summaryTrack: { height: 6, borderRadius: radius.control, backgroundColor: color.surface, overflow: 'hidden', marginVertical: space.xs },
  summaryFill: { height: '100%', borderRadius: radius.control, backgroundColor: color.ink },
  summaryStatus: { color: color.greenInk, fontFamily: font.body, fontSize: size.label, lineHeight: lineHeight.body },
  noteBlock: { gap: space.xs, paddingHorizontal: space.xs },

  listHead: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', paddingHorizontal: space.xs, marginTop: space.xs },
  listTitle: { color: color.ink, fontFamily: font.display, fontSize: size.title, letterSpacing: tracking.title },
  listMeta: { color: color.error, fontFamily: font.body, fontSize: size.label },
  /** The rows share one card: each carries its colour, the first and last its rounded ends. */
  listRow: { backgroundColor: color.surface },
  listFirst: { marginTop: space.lg, paddingTop: space.sm, borderTopLeftRadius: radius.card, borderTopRightRadius: radius.card },
  listLast: { paddingBottom: space.sm, borderBottomLeftRadius: radius.card, borderBottomRightRadius: radius.card },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.stack },
  rowThumb: { width: icon.thumb, height: icon.thumb, borderRadius: radius.thumb, backgroundColor: color.sunk },
  rowText: { flex: 1, gap: space.hair },
  rowName: { color: color.ink, fontFamily: font.bodyMedium, fontSize: size.body },
  rowNote: { color: color.muted, fontFamily: font.body, fontSize: size.note, lineHeight: lineHeight.small },
  rowBadge: { width: 36, height: 36, borderRadius: radius.control, alignItems: 'center', justifyContent: 'center' },

  actions: { gap: space.stack },
  button: { minHeight: control.primary, borderRadius: radius.control, backgroundColor: color.ink, alignItems: 'center', justifyContent: 'center', paddingHorizontal: space.xl },
  buttonSecondary: { backgroundColor: color.surface, borderWidth: 1, borderColor: color.rule },
  buttonQuiet: { minHeight: control.min, backgroundColor: color.none },
  buttonBusy: { backgroundColor: color.inkPressed },
  buttonPrimaryPressed: { backgroundColor: color.inkPressed, transform: [{ scale: 0.985 }] },
  buttonOtherPressed: { opacity: opacity.pressed },
  buttonInner: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  buttonText: { color: color.onInk, fontFamily: font.bodyMedium, fontSize: size.body },
  buttonTextOther: { color: color.ink },

  dockWrap: { position: 'absolute', left: 0, right: 0, bottom: 0, paddingHorizontal: space.lg },
  // The shadow sits on an outer view, since the glass clips to its rounded corners.
  dockShadow: {
    borderRadius: radius.card, shadowColor: color.shadow, shadowOpacity: 0.12, shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 }, elevation: elevation.dock, backgroundColor: color.none,
  },
  dock: {
    flexDirection: 'row', alignItems: 'center', gap: space.sm, padding: control.dockPad, borderRadius: radius.card,
    overflow: 'hidden', borderWidth: 1, borderColor: color.glassEdge,
  },
  dockGlass: { ...StyleSheet.absoluteFill, backgroundColor: color.glass },
  dockFill: { flex: 1 },
  dockButton: { minWidth: control.iconButton + space.sm, minHeight: control.primary, alignItems: 'center', justifyContent: 'center', gap: space.hair, borderRadius: radius.row, paddingHorizontal: space.xs },
  dockButtonPressed: { opacity: opacity.pressed },
  dockIcon: { height: 26, alignItems: 'center', justifyContent: 'center' },
  dockLabel: { color: color.ink, fontFamily: font.body, fontSize: size.note },

  pressed: { opacity: opacity.pressed },
  focused: { borderWidth: border.focus, borderColor: color.focus },
  disabled: { opacity: opacity.disabled },

  privacy: { flexDirection: 'row', gap: space.sm, alignItems: 'flex-start', paddingHorizontal: space.xs, paddingTop: space.sm },
  privacyText: { flex: 1, color: color.muted, fontFamily: font.body, fontSize: size.note, lineHeight: lineHeight.small },
  privacyLink: { color: color.ink, textDecorationLine: 'underline' },
});
}

const THEMES = { light: makeStyles(tokens.color), dark: makeStyles(DARK_COLOR) };
let styles = THEMES.light;

function applyTheme(scheme: string | null | undefined) {
  isDark = scheme === 'dark';
  color = isDark ? DARK_COLOR : tokens.color;
  styles = isDark ? THEMES.dark : THEMES.light;
}

