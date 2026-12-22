import type { MetadataReport } from '@/lib/metadata/scan';

export type MediaKind = 'image' | 'video';

export type ProcessingPhase =
  | 'idle'
  | 'validating'
  | 'ready'
  | 'detecting'
  | 'processing'
  | 'encoding'
  | 'complete'
  | 'failed'
  | 'cancelled';

export type ProcessorErrorCode =
  | 'unsupported-format'
  | 'unsupported-codec'
  | 'no-watermark'
  | 'decode-failed'
  | 'encode-failed'
  | 'cancelled'
  | 'unsafe-removal'
  | 'processing-failed';

export type ImageRepairMode =
  | 'reverse-alpha'
  | 'bounded-texture'
  | 'content-aware-telea'
  | 'content-aware-migan'
  | 'content-aware-lama'
  | 'unchanged-unsafe';
export type RepairSafetyOutcome = 'not-needed' | 'passed' | 'rejected';

export interface ProcessorProgress {
  phase: Extract<ProcessingPhase, 'detecting' | 'processing' | 'encoding'>;
  progress: number;
  message: string;
  processedFrames?: number;
  frameEstimate?: number | null;
}

export interface WatermarkDetection {
  applied: boolean;
  decisionTier: string | null;
  skipReason: string | null;
  size: number | null;
  position: { x: number; y: number; width: number; height: number } | null;
  markCount?: number;
  positions?: Array<{ x: number; y: number; width: number; height: number }>;
  repairMode?: ImageRepairMode | null;
  repairSafety?: RepairSafetyOutcome | null;
  qualityStatus?: string | null;
  qualityWarning?: string | null;
  /** Part of the mark may still show in the result. */
  traceVisible?: boolean;
}

export interface MetadataOutcome {
  /** What the original file carried; container 'unknown' for HEIC, which is converted before cleaning. */
  before: MetadataReport | null;
  /** A re-scan of the file offered for download. */
  after: MetadataReport;
  /** True when the pixels were not re-encoded. */
  lossless: boolean;
}

export interface ProcessorResult {
  blob: Blob;
  mimeType: string;
  fileName: string;
  detection: WatermarkDetection;
  audioPreserved?: boolean;
  operation?: 'watermark' | 'metadata';
  metadata?: MetadataOutcome;
  /** Something the user should know about how the result was made, e.g. a model fallback. */
  notice?: string;
}

export interface ProcessingJob {
  phase: ProcessingPhase;
  progress: number;
  message: string;
  errorCode?: ProcessorErrorCode;
}

/** 'best' repaints leftovers with the larger LaMa model instead of MI-GAN (slower, browser only). */
export type RepairQuality = 'standard' | 'best';

export interface ProcessorOptions {
  signal: AbortSignal;
  onProgress: (progress: ProcessorProgress) => void;
  quality?: RepairQuality;
}
