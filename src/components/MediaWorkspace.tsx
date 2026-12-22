'use client';
/* eslint-disable @next/next/no-img-element -- object URLs are local user media and cannot use next/image */

import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Download,
  ImagePlus,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  Sparkles,
  Square,
  Upload,
  Video,
  X,
} from 'lucide-react';
import { decodeHeicToPng, formatBytes, isAbortError, isHeic, needsVideoOverride, ProcessorError, validateMediaFile } from '@/lib/media';
import { processImage } from '@/lib/processors/image';
import { useRepairQuality } from '@/lib/quality-preference';
import { processImageOnServer, SERVER_MAX_UPLOAD_BYTES, SERVER_MODE } from '@/lib/server-client';
import type { MediaKind, ProcessingJob, ProcessorResult } from '@/types/media';

const initialJob: ProcessingJob = { phase: 'idle', progress: 0, message: '' };

function getVideoDuration(url: string): Promise<number | null> {
  return new Promise((resolve) => {
    const video = document.createElement('video');
    video.preload = 'metadata';
    const finish = (value: number | null) => {
      video.removeAttribute('src');
      video.load();
      resolve(value);
    };
    video.onloadedmetadata = () => finish(Number.isFinite(video.duration) ? video.duration : null);
    video.onerror = () => finish(null);
    video.src = url;
  });
}

export function MediaWorkspace() {
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const objectUrlsRef = useRef(new Set<string>());
  const [file, setFile] = useState<File | null>(null);
  const [kind, setKind] = useState<MediaKind | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [result, setResult] = useState<(ProcessorResult & { url: string }) | null>(null);
  const [job, setJob] = useState<ProcessingJob>(initialJob);
  const [dragging, setDragging] = useState(false);
  const [duration, setDuration] = useState<number | null>(null);
  const [showWarning, setShowWarning] = useState(false);
  const [comparison, setComparison] = useState<'before' | 'after'>('after');
  const [target, setTarget] = useState<'device' | 'server'>('device');
  const [runningOnServer, setRunningOnServer] = useState(false);
  const [quality, setQuality] = useRepairQuality();
  const serverAvailable = SERVER_MODE && kind === 'image' && !!file && file.size <= SERVER_MAX_UPLOAD_BYTES;
  const useServer = serverAvailable && target === 'server';
  // processImageOnServer tags its results, so the wording follows where the file really went.
  const cleanedOnServer = result?.detection.decisionTier === 'server';
  const where = cleanedOnServer || (useServer && !result)
    ? (cleanedOnServer ? 'uploaded for cleaning, not stored' : 'will be uploaded when you clean it, not stored')
    : 'stays on your device';

  useEffect(() => () => {
    abortRef.current?.abort();
    objectUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    objectUrlsRef.current.clear();
  }, []);

  const createObjectUrl = (blob: Blob) => {
    const url = URL.createObjectURL(blob);
    objectUrlsRef.current.add(url);
    return url;
  };

  const revokeObjectUrl = (url: string | null | undefined) => {
    if (!url) return;
    URL.revokeObjectURL(url);
    objectUrlsRef.current.delete(url);
  };

  const reset = () => {
    abortRef.current?.abort();
    revokeObjectUrl(previewUrl);
    revokeObjectUrl(result?.url);
    if (inputRef.current) inputRef.current.value = '';
    setFile(null);
    setKind(null);
    setPreviewUrl(null);
    setResult(null);
    setDuration(null);
    setShowWarning(false);
    setComparison('after');
    setJob(initialJob);
  };

  const acceptFile = async (picked: File | undefined) => {
    if (!picked) return;
    setJob({ phase: 'validating', progress: 0, message: 'Checking file…' });
    try {
      const nextKind = validateMediaFile(picked);
      // Most browsers cannot preview HEIC, so decode it to PNG up front.
      if (isHeic(picked)) setJob({ phase: 'validating', progress: 0, message: 'Decoding HEIC photo locally…' });
      const next = isHeic(picked) ? await decodeHeicToPng(picked) : picked;
      revokeObjectUrl(previewUrl);
      revokeObjectUrl(result?.url);
      const url = createObjectUrl(next);
      setFile(next);
      setKind(nextKind);
      setPreviewUrl(url);
      setResult(null);
      setComparison('after');
      const nextDuration = nextKind === 'video' ? await getVideoDuration(url) : null;
      setDuration(nextDuration);
      setShowWarning(false);
      setJob({ phase: 'ready', progress: 0, message: 'Ready to process locally.' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'This file cannot be used.';
      setJob({ phase: 'failed', progress: 0, message, errorCode: error instanceof ProcessorError ? error.code : 'processing-failed' });
    }
  };

  const startProcessing = async (overrideLimits = false, sourceOverride?: File, isRescan = false) => {
    if (!file || !kind) return;
    const sourceFile = sourceOverride ?? file;
    if (kind === 'video' && needsVideoOverride(sourceFile.size, duration) && !overrideLimits) {
      setShowWarning(true);
      return;
    }
    setShowWarning(false);
    const controller = new AbortController();
    abortRef.current = controller;
    // A cleaned picture comes back as PNG and can pass the upload limit; it is then scanned here instead.
    const sendToServer = useServer && sourceFile.size <= SERVER_MAX_UPLOAD_BYTES;
    setRunningOnServer(sendToServer);
    setJob({ phase: 'detecting', progress: 0.01, message: sendToServer ? 'Uploading the image…' : 'Starting local detection…' });

    try {
      const processor = sendToServer
        ? processImageOnServer
        : kind === 'image'
          ? processImage
          : (await import('@/lib/processors/video')).processVideo;
      const processorOptions = {
        quality,
        signal: controller.signal,
        onProgress: ({ phase, progress, message }: { phase: ProcessingJob['phase']; progress: number; message: string }) => setJob({ phase, progress, message }),
      };
      const processed = await processor(sourceFile, processorOptions);
      if (!processed.detection.applied) {
        if (isRescan && result) {
          setJob({ phase: 'complete', progress: 1, message: 'Full-image scan complete. No additional Gemini marks were found.' });
          return;
        }
        const unsafeRemoval = processed.detection.repairMode === 'unchanged-unsafe';
        setJob({
          phase: 'failed',
          progress: 0,
          message: unsafeRemoval
            ? processed.detection.qualityWarning ?? 'The original was kept because automatic removal could damage this area.'
            : 'No supported Gemini, Veo, or Flow mark was detected. The original was left unchanged.',
          errorCode: unsafeRemoval ? 'unsafe-removal' : 'no-watermark',
        });
        return;
      }
      const previousCount = isRescan ? (result?.detection.markCount ?? 1) : 0;
      const url = createObjectUrl(processed.blob);
      if (isRescan) revokeObjectUrl(result?.url);
      setResult({
        ...processed,
        operation: 'watermark',
        detection: {
          ...processed.detection,
          // A picture that was uploaded once stays labelled so, even if a later scan ran on this device.
          decisionTier: isRescan && cleanedOnServer ? 'server' : processed.detection.decisionTier,
          markCount: previousCount + (processed.detection.markCount ?? 1),
        },
        url,
      });
      setComparison('after');
      const contentAware = processed.detection.repairMode?.startsWith('content-aware') || processed.detection.repairMode === 'bounded-texture';
      setJob({
        phase: 'complete',
        progress: 1,
        message: `${kind === 'image' ? 'Gemini mark removal complete.' : 'Your cleaned video is ready.'}${processed.detection.repairMode === 'content-aware-lama' ? ' The best-quality AI fill was used.' : contentAware ? ' A safe local content-aware repair was used.' : ''}${processed.detection.traceVisible ? ' A trace of the mark may still show, so compare before and after.' : ''}${processed.notice ? ` ${processed.notice}` : ''}`,
      });
    } catch (error) {
      if (isAbortError(error)) {
        setJob({ phase: 'cancelled', progress: 0, message: 'Processing cancelled.', errorCode: 'cancelled' });
      } else {
        setJob({
          phase: 'failed',
          progress: 0,
          message: error instanceof Error ? error.message : 'Processing failed.',
          errorCode: error instanceof ProcessorError ? error.code : 'processing-failed',
        });
      }
    } finally {
      abortRef.current = null;
    }
  };

  const scanResultAgain = () => {
    if (!result || kind !== 'image') return;
    const current = new File([result.blob], result.fileName, { type: result.mimeType });
    void startProcessing(true, current, true);
  };

  const chooseAnother = () => {
    reset();
    requestAnimationFrame(() => inputRef.current?.click());
  };

  const download = () => {
    if (!result) return;
    const link = document.createElement('a');
    link.href = result.url;
    link.download = result.fileName;
    link.click();
  };

  const isRunning = ['detecting', 'processing', 'encoding'].includes(job.phase);
  const shownUrl = result && comparison === 'after' ? result.url : previewUrl;

  return (
    <div
      className={`workspace ${dragging ? 'dragging' : ''} ${file ? 'has-file' : ''}`}
      onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => { event.preventDefault(); setDragging(false); void acceptFile(event.dataTransfer.files[0]); }}
    >
      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/heic,image/heif,.heic,.heif,video/mp4,video/webm,video/quicktime,video/x-matroska,video/mpeg"
        onChange={(event) => void acceptFile(event.target.files?.[0])}
        hidden
      />

      {!file ? (
        <>
          <div className="image-orbs"><div className="file-card left"><span>✦</span><small>Gemini</small></div><div className="connector"><span>→</span></div><div className="file-card right"><ImagePlus size={23} /><small>Clean</small></div></div>
          <h2>Drop a file here</h2><p>image or video, processed only on this device</p>
          <button className="upload-btn" onClick={() => inputRef.current?.click()}><Upload size={18} /> Choose file</button>
          <small className="formats">PNG, JPG, WEBP, HEIC, MP4, MOV, WEBM, MKV, MPG or MPEG</small>
          {job.phase === 'failed' && <div className="inline-error" role="alert"><AlertTriangle size={16} />{job.message}</div>}
        </>
      ) : (
        <>
          <div className={`preview-shell ${kind === 'image' ? 'full-image-preview' : ''}`}>
            {kind === 'video'
              ? <video key={shownUrl} src={shownUrl ?? undefined} controls playsInline aria-label={`${comparison} video preview`} />
              : <img src={shownUrl ?? undefined} alt={`${comparison} image preview`} />}

            {result && (
              <div className="compare-toggle" aria-label="Compare result">
                <button className={comparison === 'before' ? 'active' : ''} onClick={() => setComparison('before')}>Before</button>
                <button className={comparison === 'after' ? 'active' : ''} onClick={() => setComparison('after')}>After</button>
              </div>
            )}
            {isRunning && (
              <div className="processing" role="status" aria-live="polite">
                <span /><b>{runningOnServer ? 'Cleaning on the server…' : job.phase === 'encoding' ? 'Encoding locally…' : 'Cleaning locally…'}</b><small>{job.message}</small>
                <div className="progress-track"><i style={{ transform: `scaleX(${job.progress})` }} /></div>
                <em>{Math.round(job.progress * 100)}%</em>
                <button className="cancel-btn" onClick={() => abortRef.current?.abort()}><Square size={12} /> Cancel</button>
              </div>
            )}
            {job.phase === 'complete' && (
              <div className="done"><Check size={16} />
                {`${result?.detection.markCount && result.detection.markCount > 1 ? `${result.detection.markCount} visible marks` : 'Visible mark'} repaired ${cleanedOnServer ? 'on the server' : 'locally'}${result?.detection.repairMode === 'content-aware-lama' ? ', with best-quality AI fill' : result?.detection.repairMode?.startsWith('content-aware') || result?.detection.repairMode === 'bounded-texture' ? ', with content-aware fill' : ''}`}
              </div>
            )}
            <button className="remove-file" aria-label="Remove selected file" onClick={reset}><X size={17} /></button>
          </div>

          <div className="file-actions">
            <div className="file-meta"><b>{file.name}</b><small>{formatBytes(file.size)}{duration ? `, ${duration.toFixed(1)} sec` : ''}, {where}</small></div>
            {result?.detection.size && <div className="detection-chip"><Sparkles size={13} /> {result.detection.markCount && result.detection.markCount > 1 ? `${result.detection.markCount} marks found` : `${result.detection.size}px calibrated mark`}</div>}
            {job.phase === 'ready' && SERVER_MODE && kind === 'image' && (
              <div className="target-toggle" role="radiogroup" aria-label="Where to process">
                <button role="radio" aria-checked={!useServer} className={!useServer ? 'active' : ''} onClick={() => setTarget('device')}>This device</button>
                <button role="radio" aria-checked={useServer} className={useServer ? 'active' : ''} disabled={!serverAvailable} title={serverAvailable ? 'Uploads this image; it is cleaned in memory and not stored.' : `Server processing accepts images up to ${Math.round(SERVER_MAX_UPLOAD_BYTES / 1024 / 1024)} MB.`} onClick={() => setTarget('server')}>Upload to server</button>
              </div>
            )}
            {job.phase === 'ready' && kind === 'image' && !useServer && (
              <label className="quality-toggle" title="Uses the larger LaMa model to repaint leftovers. Better on hair and edges, but it can take a minute, and the 92 MB model downloads once, only when a repaint is needed.">
                <input type="checkbox" checked={quality === 'best'} onChange={(event) => setQuality(event.target.checked ? 'best' : 'standard')} />
                <span>Best quality <small>slower</small></span>
              </label>
            )}
            {job.phase === 'ready' && <button className="process-btn" onClick={() => void startProcessing()}>{kind === 'video' ? <Video size={17} /> : <Sparkles size={17} />} Remove visible mark</button>}
            {job.phase === 'complete' && (
              <div className="result-actions">
                <button className="process-btn" onClick={download}><Download size={17} /> Download</button>
                {kind === 'image' && <button className="process-btn secondary" onClick={scanResultAgain}><ScanSearch size={16} /> Scan result again</button>}
                <button className="process-btn secondary" onClick={chooseAnother}><ImagePlus size={16} /> Clean another image</button>
              </div>
            )}
            {(job.phase === 'failed' || job.phase === 'cancelled') && <button className="process-btn secondary" onClick={() => void startProcessing(true)}><RefreshCw size={16} /> Try again</button>}
          </div>

          {showWarning && (
            <div className="limit-warning" role="alert">
              <AlertTriangle size={18} />
              <div><b>Large local video</b><p>This file exceeds 120 seconds or 500 MB. Processing may use significant memory and must keep this tab open.</p></div>
              <button onClick={() => void startProcessing(true)}>Process anyway</button>
            </div>
          )}
          {(job.phase === 'failed' || job.phase === 'cancelled') && (
            <div className="inline-error" role="alert"><AlertTriangle size={16} /><span>{job.message}</span>
              <button onClick={reset}><RotateCcw size={14} /> Start over</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
