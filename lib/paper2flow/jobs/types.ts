/**
 * Paper2Flow — Durable Document Processing Job Types & State Machine
 */

import type { AllowedUploadMimeType } from '../ingestion/validation';
import type { DocumentKind } from '../ingestion/normalize';

export const DOCUMENT_JOB_STATES = [
  'queued',
  'validating',
  'normalizing',
  'extracting',
  'validating_result',
  'awaiting_review',
  'completed',
  'failed',
] as const;

export type DocumentJobState = (typeof DOCUMENT_JOB_STATES)[number];

export const JOB_STATE_PROGRESS: Readonly<Record<DocumentJobState, number>> = Object.freeze({
  queued: 5,
  validating: 20,
  normalizing: 40,
  extracting: 70,
  validating_result: 90,
  awaiting_review: 100,
  completed: 100,
  failed: 0,
});

export const JOB_STATE_LABELS: Readonly<Record<DocumentJobState, string>> = Object.freeze({
  queued: 'Queued for processing',
  validating: 'Validating document & security checks',
  normalizing: 'Normalizing pages and image orientation',
  extracting: 'Extracting form structure with AI',
  validating_result: 'Validating extracted schema & confidence',
  awaiting_review: 'Ready for human review',
  completed: 'Completed',
  failed: 'Processing failed',
});

const ALLOWED_TRANSITIONS: Readonly<Record<DocumentJobState, readonly DocumentJobState[]>> = Object.freeze({
  queued: ['validating', 'failed'],
  validating: ['normalizing', 'failed'],
  normalizing: ['extracting', 'failed'],
  extracting: ['validating_result', 'failed'],
  validating_result: ['awaiting_review', 'completed', 'failed'],
  awaiting_review: ['completed', 'failed'],
  completed: [],
  failed: ['queued'], // Safe retry path
});

export function canTransitionJobState(from: DocumentJobState, to: DocumentJobState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function isActiveJobState(state: DocumentJobState): boolean {
  return (
    state === 'validating' ||
    state === 'normalizing' ||
    state === 'extracting' ||
    state === 'validating_result'
  );
}

const RETRYABLE_ERROR_CATEGORIES = new Set<string>([
  'TIMEOUT',
  'RATE_LIMITED',
  'MODEL_UNAVAILABLE',
  'PROVIDER_UNAVAILABLE',
  'INCOMPLETE',
  'SOURCE_UNAVAILABLE',
  'INTERNAL_ERROR',
]);

export function isRetryableJobErrorCategory(category: string | null | undefined): boolean {
  if (!category) return false;
  return RETRYABLE_ERROR_CATEGORIES.has(category);
}

export function computeRetryBackoffMs(attemptCount: number): number {
  const safeAttempt = Math.max(1, attemptCount);
  // 5s, 15s, 45s (capped at 60s)
  return Math.min(60_000, 5_000 * Math.pow(3, safeAttempt - 1));
}

export interface SourceDocumentRecord {
  id: string;
  formId: string;
  ownerId: string;
  fileIndex: number;
  storagePath: string;
  originalFilename: string;
  mimeType: AllowedUploadMimeType;
  byteSize: number;
  sha256: string;
  pageCount: number;
  documentKind: DocumentKind | null;
  scanStatus: 'pending' | 'clean' | 'blocked';
  duplicateOfId: string | null;
  createdAt: string;
  expiresAt: string | null;
}

export interface DocumentJobRecord {
  id: string;
  formId: string;
  ownerId: string;
  idempotencyKey: string;
  status: DocumentJobState;
  progress: number;
  attemptCount: number;
  maxAttempts: number;
  nextRetryAt: string | null;
  errorCategory: string | null;
  errorMessage: string | null;
  canRetry: boolean;
  normalizationSummary: Record<string, unknown> | null;
  resultMetadata: Record<string, unknown> | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDocumentJobInput {
  id?: string;
  formId: string;
  ownerId: string;
  idempotencyKey: string;
  maxAttempts?: number;
}

export interface DocumentJobStore {
  /** Create or return an existing job matching `idempotencyKey` (idempotent). */
  createOrGetJob(input: CreateDocumentJobInput): Promise<{ job: DocumentJobRecord; created: boolean }>;
  getJobById(jobId: string): Promise<DocumentJobRecord | null>;
  getLatestJobForForm(formId: string, ownerId?: string): Promise<DocumentJobRecord | null>;
  /** Atomically claim a queued job (`queued -> validating`) incrementing `attemptCount`. */
  claimQueuedJob(jobId: string): Promise<DocumentJobRecord | null>;
  /** Transition an active job to the next valid state. */
  transitionJob(
    jobId: string,
    to: DocumentJobState,
    updates?: {
      progress?: number;
      errorCategory?: string | null;
      errorMessage?: string | null;
      canRetry?: boolean;
      nextRetryAt?: string | null;
      normalizationSummary?: Record<string, unknown> | null;
      resultMetadata?: Record<string, unknown> | null;
    },
  ): Promise<DocumentJobRecord | null>;
  /** Safely requeue a failed retryable job (`failed -> queued`). */
  requeueFailedJob(jobId: string, ownerId: string): Promise<DocumentJobRecord | null>;
  /** Save verified source document metadata rows for a form. */
  saveSourceDocuments(docs: Omit<SourceDocumentRecord, 'id' | 'createdAt'>[]): Promise<SourceDocumentRecord[]>;
  /** List source documents ordered by `fileIndex` for a form. */
  listSourceDocuments(formId: string): Promise<SourceDocumentRecord[]>;
  /** Find a prior source document owned by the same user with an identical SHA-256 hash. */
  findDuplicateBySha256(ownerId: string, sha256: string, excludeFormId?: string): Promise<SourceDocumentRecord | null>;
}
