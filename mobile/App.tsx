import { useMemo, useState } from 'react';
import { ActivityIndicator, Alert, Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { fetch } from 'expo/fetch';
import { File, Paths } from 'expo-file-system';
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator';
import * as ImagePicker from 'expo-image-picker';
import * as MediaLibrary from 'expo-media-library';
import * as Sharing from 'expo-sharing';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

const CLEAN_API = 'https://gemini-watermark-gamma.vercel.app/api/clean/';
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 48 * 1024 * 1024;

type LocalImage = {
  uri: string;
  name: string;
  mimeType: string;
  size: number;
  width?: number;
  height?: number;
};

type Stage = 'empty' | 'ready' | 'cleaning' | 'complete' | 'error';

function ActionButton({ label, onPress, secondary = false, disabled = false }: {
  label: string;
  onPress: () => void;
  secondary?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        secondary && styles.buttonSecondary,
        pressed && !disabled && styles.buttonPressed,
        disabled && styles.buttonDisabled,
      ]}
    >
      <Text style={[styles.buttonText, secondary && styles.buttonTextSecondary]}>{label}</Text>
    </Pressable>
  );
}

function AppContent() {
  const [source, setSource] = useState<LocalImage | null>(null);
  const [result, setResult] = useState<LocalImage | null>(null);
  const [stage, setStage] = useState<Stage>('empty');
  const [message, setMessage] = useState('Choose a Gemini image to begin.');
  const [showing, setShowing] = useState<'before' | 'after'>('after');
  const [markCount, setMarkCount] = useState(0);

  const preview = useMemo(() => (showing === 'after' && result ? result : source), [result, showing, source]);

  const pickImage = async () => {
    const picked = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsEditing: false,
      quality: 1,
    });
    if (picked.canceled) return;
    const asset = picked.assets[0];
    setSource({
      uri: asset.uri,
      name: asset.fileName ?? `gemini-${Date.now()}.jpg`,
      mimeType: asset.mimeType ?? 'image/jpeg',
      size: asset.fileSize ?? new File(asset.uri).size ?? 0,
      width: asset.width,
      height: asset.height,
    });
    setResult(null);
    setMarkCount(0);
    setShowing('before');
    setStage('ready');
    setMessage('Ready to scan the full picture.');
  };

  const prepareUpload = async (image: LocalImage): Promise<LocalImage> => {
    const supported = ['image/jpeg', 'image/png', 'image/webp'].includes(image.mimeType);
    if (supported && image.size > 0 && image.size <= MAX_UPLOAD_BYTES) return image;

    setMessage('Preparing the image for secure upload…');
    let compressed = await manipulateAsync(image.uri, [], { compress: 0.82, format: SaveFormat.JPEG });
    let file = new File(compressed.uri);
    if ((file.size ?? 0) > MAX_UPLOAD_BYTES) {
      compressed = await manipulateAsync(
        image.uri,
        image.width && image.width > 2400 ? [{ resize: { width: 2400 } }] : [],
        { compress: 0.68, format: SaveFormat.JPEG },
      );
      file = new File(compressed.uri);
    }
    if ((file.size ?? 0) > MAX_UPLOAD_BYTES) {
      throw new Error('This image is still over 4 MB after preparation. Choose a smaller copy.');
    }
    return {
      ...image,
      uri: compressed.uri,
      name: image.name.replace(/\.[^.]+$/, '') + '.jpg',
      mimeType: 'image/jpeg',
      size: file.size ?? 0,
      width: compressed.width,
      height: compressed.height,
    };
  };

  const clean = async (again = false) => {
    const input = again ? result : source;
    if (!input) return;
    setStage('cleaning');
    setMessage(again ? 'Scanning the cleaned result again…' : 'Scanning the full picture for Gemini marks…');

    try {
      const upload = await prepareUpload(input);
      const form = new FormData();
      form.append('file', new File(upload.uri), upload.name);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 65_000);
      const response = await fetch(CLEAN_API, { method: 'POST', body: form, signal: controller.signal })
        .finally(() => clearTimeout(timeout));
      const contentType = response.headers.get('content-type') ?? '';

      if (!response.ok || contentType.includes('application/json')) {
        const body = await response.json().catch(() => ({})) as { error?: string; message?: string };
        if (again && result && response.ok) {
          setStage('complete');
          setMessage('Scan complete. No additional Gemini marks were found.');
          return;
        }
        throw new Error(body.error ?? body.message ?? `Cleaning failed (${response.status}).`);
      }

      const declaredSize = Number(response.headers.get('content-length') ?? 0);
      if (declaredSize > MAX_OUTPUT_BYTES) throw new Error('The cleaned image is too large to save safely on this device.');
      const bytes = await response.bytes();
      if (bytes.byteLength > MAX_OUTPUT_BYTES) throw new Error('The cleaned image is too large to save safely on this device.');
      const output = new File(Paths.cache, `gemclean-${Date.now()}.png`);
      output.create({ overwrite: true, intermediates: true });
      await output.write(bytes);
      const cleanedCount = Math.max(1, Number(response.headers.get('x-gemclean-mark-count') ?? 1));
      const nextCount = (again ? markCount : 0) + cleanedCount;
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
      setMessage(`${nextCount} visible Gemini mark${nextCount === 1 ? '' : 's'} removed.`);
    } catch (error) {
      setStage(result ? 'complete' : 'error');
      setMessage(error instanceof Error ? error.message : 'The image could not be cleaned.');
    }
  };

  const save = async () => {
    if (!result) return;
    const permission = await MediaLibrary.requestPermissionsAsync(true, ['photo']);
    if (!permission.granted) {
      Alert.alert('Permission needed', 'Allow photo access to save the cleaned image to your gallery.');
      return;
    }
    await MediaLibrary.saveToLibraryAsync(result.uri);
    Alert.alert('Saved', 'The cleaned image is now in your gallery.');
  };

  const share = async () => {
    if (!result) return;
    if (!(await Sharing.isAvailableAsync())) {
      Alert.alert('Sharing unavailable', 'This device cannot open the share sheet.');
      return;
    }
    await Sharing.shareAsync(result.uri, { dialogTitle: 'Share cleaned image', mimeType: 'image/png', UTI: 'public.png' });
  };

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
      <StatusBar style="light" />
      <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
        <View style={styles.header}>
          <View style={styles.brandMark}><Text style={styles.brandSpark}>✦</Text></View>
          <View>
            <Text style={styles.brand}>GemClean</Text>
            <Text style={styles.kicker}>GEMINI WATERMARK CLEANER</Text>
          </View>
        </View>

        <View style={styles.hero}>
          <Text style={styles.title}>Remove every mark.{`\n`}Keep the picture.</Text>
          <Text style={styles.subtitle}>Scans the full image for one or multiple visible Gemini marks.</Text>
        </View>

        <View style={styles.card}>
          {preview ? (
            <>
              <Image source={{ uri: preview.uri }} style={styles.preview} resizeMode="contain" />
              {result && (
                <View style={styles.toggle}>
                  <Pressable onPress={() => setShowing('before')} style={[styles.toggleItem, showing === 'before' && styles.toggleActive]}>
                    <Text style={[styles.toggleText, showing === 'before' && styles.toggleTextActive]}>Before</Text>
                  </Pressable>
                  <Pressable onPress={() => setShowing('after')} style={[styles.toggleItem, showing === 'after' && styles.toggleActive]}>
                    <Text style={[styles.toggleText, showing === 'after' && styles.toggleTextActive]}>After</Text>
                  </Pressable>
                </View>
              )}
            </>
          ) : (
            <Pressable accessibilityRole="button" onPress={pickImage} style={styles.emptyState}>
              <Text style={styles.emptyGlyph}>＋</Text>
              <Text style={styles.emptyTitle}>Choose a picture</Text>
              <Text style={styles.emptyText}>PNG, JPG, WebP or HEIC</Text>
            </Pressable>
          )}

          <View style={styles.status} accessibilityLiveRegion="polite">
            {stage === 'cleaning' ? <ActivityIndicator color="#d4744f" /> : <View style={[styles.statusDot, stage === 'error' && styles.statusDotError]} />}
            <Text style={[styles.statusText, stage === 'error' && styles.errorText]}>{message}</Text>
          </View>
        </View>

        {source && stage === 'ready' && <ActionButton label="Scan & clean" onPress={() => void clean(false)} />}
        {stage === 'cleaning' && <ActionButton label="Cleaning…" onPress={() => {}} disabled />}
        {result && stage === 'complete' && (
          <View style={styles.actions}>
            <ActionButton label="Save to gallery" onPress={() => void save()} />
            <ActionButton label="Scan result again" onPress={() => void clean(true)} secondary />
            <ActionButton label="Share" onPress={() => void share()} secondary />
            <ActionButton label="Clean another image" onPress={() => void pickImage()} secondary />
          </View>
        )}
        {source && stage === 'error' && (
          <View style={styles.actions}>
            <ActionButton label="Try again" onPress={() => void clean(false)} />
            <ActionButton label="Choose another image" onPress={() => void pickImage()} secondary />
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
  return <SafeAreaProvider><AppContent /></SafeAreaProvider>;
}

const colors = { ink: '#101116', sheet: '#17191f', cream: '#fcf8f2', muted: '#aaa7a1', line: '#31333a', ember: '#b8472b', emberLight: '#d4744f', error: '#f18b7a' };

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.ink },
  scroll: { padding: 20, paddingBottom: 36, gap: 18 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  brandMark: { width: 42, height: 42, borderRadius: 21, backgroundColor: colors.ember, alignItems: 'center', justifyContent: 'center' },
  brandSpark: { color: colors.cream, fontSize: 24, lineHeight: 28 },
  brand: { color: colors.cream, fontSize: 21, fontWeight: '700', letterSpacing: -0.4 },
  kicker: { color: colors.muted, fontSize: 9, fontWeight: '700', letterSpacing: 1.5, marginTop: 2 },
  hero: { marginTop: 10, gap: 10 },
  title: { color: colors.cream, fontSize: 39, lineHeight: 42, fontWeight: '700', letterSpacing: -1.5 },
  subtitle: { color: colors.muted, fontSize: 16, lineHeight: 23, maxWidth: 350 },
  card: { backgroundColor: colors.sheet, borderColor: colors.line, borderWidth: 1, borderRadius: 20, padding: 12, gap: 12 },
  preview: { width: '100%', height: 360, backgroundColor: '#0b0c10', borderRadius: 14 },
  emptyState: { minHeight: 330, borderRadius: 14, borderWidth: 1, borderStyle: 'dashed', borderColor: '#464952', alignItems: 'center', justifyContent: 'center', gap: 8 },
  emptyGlyph: { color: colors.emberLight, fontSize: 42, fontWeight: '300' },
  emptyTitle: { color: colors.cream, fontSize: 19, fontWeight: '700' },
  emptyText: { color: colors.muted, fontSize: 13 },
  toggle: { position: 'absolute', top: 24, alignSelf: 'center', flexDirection: 'row', padding: 3, borderRadius: 99, backgroundColor: '#101116dd' },
  toggleItem: { paddingVertical: 7, paddingHorizontal: 16, borderRadius: 99 },
  toggleActive: { backgroundColor: colors.cream },
  toggleText: { color: colors.muted, fontWeight: '700', fontSize: 12 },
  toggleTextActive: { color: colors.ink },
  status: { minHeight: 46, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 4 },
  statusDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#84b99a' },
  statusDotError: { backgroundColor: colors.error },
  statusText: { flex: 1, color: colors.muted, fontSize: 13, lineHeight: 18 },
  errorText: { color: colors.error },
  actions: { gap: 10 },
  button: { minHeight: 54, borderRadius: 14, backgroundColor: colors.ember, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 18 },
  buttonSecondary: { backgroundColor: 'transparent', borderWidth: 1, borderColor: colors.line },
  buttonPressed: { transform: [{ scale: 0.985 }], opacity: 0.9 },
  buttonDisabled: { opacity: 0.55 },
  buttonText: { color: colors.cream, fontSize: 15, fontWeight: '800' },
  buttonTextSecondary: { color: colors.cream },
  privacy: { borderTopWidth: 1, borderTopColor: colors.line, paddingTop: 18, gap: 5 },
  privacyTitle: { color: colors.cream, fontSize: 13, fontWeight: '800' },
  privacyText: { color: colors.muted, fontSize: 12, lineHeight: 18 },
});
