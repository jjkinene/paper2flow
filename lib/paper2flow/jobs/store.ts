/**
 * Paper2Flow — Document Job & Source Document Persistence Stores
 *
 * Provides:
 * - `InMemoryDocumentJobStore` for deterministic unit/integration tests
 * - `SupabaseDocumentJobStore` for Postgres persistence (`source_documents` & `document_jobs`)
 *   with graceful missing-table degradation if migration `006` has not yet been applied.
 */

import { randomUUID } from 'node:crypto';
import {
  JOB_STATE_PROGRESS,
  canTransitionJobState,
  isRetryableJobErrorCategory,
  type CreateDocumentJobInput,
  type DocumentJobRecord,
  type DocumentJobState,
  type DocumentJobStore,
  type SourceDocumentRecord,
} from './types';
import type { AllowedUploadMimeType } from '../ingestion/validation';
import type { DocumentKind } from '../ingestion/normalize';

const DEFAULT_MAX_ATTEMPTS = 3;

export class InMemoryDocumentJobStore implements DocumentJobStore {
  readonly jobs = new Map<string, DocumentJobRecord>();
  readonly jobsByKey = new Map<string, string>();
  readonly sourceDocuments: SourceDocumentRecord[] = [];

  async createOrGetJob(
    input: CreateDocumentJobInput,
  ): Promise<{ job: DocumentJobRecord; created: boolean }> {
    const existingId = this.jobsByKey.get(input.idempotencyKey);
    if (existingId) {
      const existing = this.jobs.get(existingId);
      if (existing) return { job: { ...existing }, created: false };
    }

    const now = new Date().toISOString();
    const job: DocumentJobRecord = {
      id: input.id ?? randomUUID(),
      formId: input.formId,
      ownerId: input.ownerId,
      idempotencyKey: input.idempotencyKey,
      status: 'queued',
      progress: JOB_STATE_PROGRESS.queued,
      attemptCount: 0,
      maxAttempts: input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      nextRetryAt: null,
      errorCategory: null,
      errorMessage: null,
      canRetry: false,
      normalizationSummary: null,
      resultMetadata: null,
      startedAt: null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    this.jobs.set(job.id, job);
    this.jobsByKey.set(job.idempotencyKey, job.id);
    return { job: { ...job }, created: true };
  }

  async getJobById(jobId: string): Promise<DocumentJobRecord | null> {
    const job = this.jobs.get(jobId);
    return job ? { ...job } : null;
  }

  async getLatestJobForForm(formId: string, ownerId?: string): Promise<DocumentJobRecord | null> {
    const matching = Array.from(this.jobs.values())
      .filter((j) => j.formId === formId && (!ownerId || j.ownerId === ownerId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return matching[0] ? { ...matching[0] } : null;
  }

  async claimQueuedJob(jobId: string): Promise<DocumentJobRecord | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== 'queued') return null;

    const now = new Date().toISOString();
    const updated: DocumentJobRecord = {
      ...job,
      status: 'validating',
      progress: JOB_STATE_PROGRESS.validating,
      attemptCount: job.attemptCount + 1,
      errorCategory: null,
      errorMessage: null,
      canRetry: false,
      nextRetryAt: null,
      startedAt: job.startedAt ?? now,
      updatedAt: now,
    };
    this.jobs.set(jobId, updated);
    return { ...updated };
  }

  async transitionJob(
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
  ): Promise<DocumentJobRecord | null> {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    if (job.status !== to && !canTransitionJobState(job.status, to)) {
      throw new Error(`Invalid job state transition: ${job.status} -> ${to}`);
    }

    const now = new Date().toISOString();
    const isTerminal = to === 'awaiting_review' || to === 'completed';
    const updated: DocumentJobRecord = {
      ...job,
      status: to,
      progress: updates?.progress !== undefined ? updates.progress : JOB_STATE_PROGRESS[to],
      errorCategory: updates?.errorCategory !== undefined ? updates.errorCategory : job.errorCategory,
      errorMessage: updates?.errorMessage !== undefined ? updates.errorMessage : job.errorMessage,
      canRetry: updates?.canRetry !== undefined ? updates.canRetry : job.canRetry,
      nextRetryAt: updates?.nextRetryAt !== undefined ? updates.nextRetryAt : job.nextRetryAt,
      normalizationSummary:
        updates?.normalizationSummary !== undefined
          ? updates.normalizationSummary
          : job.normalizationSummary,
      resultMetadata:
        updates?.resultMetadata !== undefined ? updates.resultMetadata : job.resultMetadata,
      completedAt: isTerminal ? now : job.completedAt,
      updatedAt: now,
    };
    this.jobs.set(jobId, updated);
    return { ...updated };
  }

  async requeueFailedJob(jobId: string, ownerId: string): Promise<DocumentJobRecord | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.ownerId !== ownerId) return null;
    if (job.status !== 'failed') return null;
    const retryEligible = job.canRetry || isRetryableJobErrorCategory(job.errorCategory);
    if (!retryEligible || job.attemptCount >= job.maxAttempts) return null;

    const now = new Date().toISOString();
    const updated: DocumentJobRecord = {
      ...job,
      status: 'queued',
      progress: JOB_STATE_PROGRESS.queued,
      errorCategory: null,
      errorMessage: null,
      canRetry: false,
      nextRetryAt: null,
      updatedAt: now,
    };
    this.jobs.set(jobId, updated);
    return { ...updated };
  }

  async saveSourceDocuments(
    docs: Omit<SourceDocumentRecord, 'id' | 'createdAt'>[],
  ): Promise<SourceDocumentRecord[]> {
    const now = new Date().toISOString();
    const saved: SourceDocumentRecord[] = docs.map((d) => ({
      ...d,
      id: randomUUID(),
      createdAt: now,
    }));
    this.sourceDocuments.push(...saved);
    return saved;
  }

  async listSourceDocuments(formId: string): Promise<SourceDocumentRecord[]> {
    return this.sourceDocuments
      .filter((d) => d.formId === formId)
      .sort((a, b) => a.fileIndex - b.fileIndex);
  }

  async findDuplicateBySha256(
    ownerId: string,
    sha256: string,
    excludeFormId?: string,
  ): Promise<SourceDocumentRecord | null> {
    const found = this.sourceDocuments.find(
      (d) =>
        d.ownerId === ownerId &&
        d.sha256 === sha256 &&
        d.scanStatus !== 'blocked' &&
        (!excludeFormId || d.formId !== excludeFormId),
    );
    return found ? { ...found } : null;
  }
}

// ---------------------------------------------------------------------------
// Supabase Postgres Store
// ---------------------------------------------------------------------------

function isMissingTableError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  return (
    error.code === '42P01' ||
    error.code === 'PGRST205' ||
    /does not exist|schema cache/i.test(error.message ?? '')
  );
}

function mapJobRow(row: Record<string, unknown>): DocumentJobRecord {
  return {
    id: String(row.id),
    formId: String(row.form_id),
    ownerId: String(row.owner_id),
    idempotencyKey: String(row.idempotency_key),
    status: row.status as DocumentJobState,
    progress: Number(row.progress ?? 0),
    attemptCount: Number(row.attempt_count ?? 0),
    maxAttempts: Number(row.max_attempts ?? DEFAULT_MAX_ATTEMPTS),
    nextRetryAt: row.next_retry_at ? String(row.next_retry_at) : null,
    errorCategory: row.error_category ? String(row.error_category) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    canRetry: Boolean(row.can_retry),
    normalizationSummary: (row.normalization_summary as Record<string, unknown> | null) ?? null,
    resultMetadata: (row.result_metadata as Record<string, unknown> | null) ?? null,
    startedAt: row.started_at ? String(row.started_at) : null,
    completedAt: row.completed_at ? String(row.completed_at) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapSourceDocRow(row: Record<string, unknown>): SourceDocumentRecord {
  return {
    id: String(row.id),
    formId: String(row.form_id),
    ownerId: String(row.owner_id),
    fileIndex: Number(row.file_index ?? 0),
    storagePath: String(row.storage_path),
    originalFilename: String(row.original_filename ?? 'document'),
    mimeType: String(row.mime_type) as AllowedUploadMimeType,
    byteSize: Number(row.byte_size ?? 0),
    sha256: String(row.sha256),
    pageCount: Number(row.page_count ?? 1),
    documentKind: (row.document_kind as DocumentKind | null) ?? null,
    scanStatus: (row.scan_status as 'pending' | 'clean' | 'blocked') ?? 'clean',
    duplicateOfId: row.duplicate_of_id ? String(row.duplicate_of_id) : null,
    createdAt: String(row.created_at),
    expiresAt: row.expires_at ? String(row.expires_at) : null,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySupabaseClient = { from: (table: string) => any };

/**
 * Supabase-backed durable document job & source document store.
 * Falls back cleanly to an in-memory ephemeral job if migration `006` is not yet applied.
 */
export class SupabaseDocumentJobStore implements DocumentJobStore {
  private readonly getClient: () => AnySupabaseClient;

  constructor(getClient: () => AnySupabaseClient) {
    this.getClient = getClient;
  }

  async createOrGetJob(
    input: CreateDocumentJobInput,
  ): Promise<{ job: DocumentJobRecord; created: boolean }> {
    const supabase = this.getClient();
    const { data: existing, error: fetchErr } = await supabase
      .from('document_jobs')
      .select('*')
      .eq('idempotency_key', input.idempotencyKey)
      .maybeSingle();

    if (fetchErr && isMissingTableError(fetchErr)) {
      const now = new Date().toISOString();
      return {
        created: true,
        job: {
          id: input.id ?? randomUUID(),
          formId: input.formId,
          ownerId: input.ownerId,
          idempotencyKey: input.idempotencyKey,
          status: 'queued',
          progress: JOB_STATE_PROGRESS.queued,
          attemptCount: 0,
          maxAttempts: input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
          nextRetryAt: null,
          errorCategory: null,
          errorMessage: null,
          canRetry: false,
          normalizationSummary: null,
          resultMetadata: null,
          startedAt: null,
          completedAt: null,
          createdAt: now,
          updatedAt: now,
        },
      };
    }

    if (existing) {
      return { job: mapJobRow(existing), created: false };
    }

    const now = new Date().toISOString();
    const { data: inserted, error: insertErr } = await supabase
      .from('document_jobs')
      .insert({
        id: input.id ?? randomUUID(),
        form_id: input.formId,
        owner_id: input.ownerId,
        idempotency_key: input.idempotencyKey,
        status: 'queued',
        progress: JOB_STATE_PROGRESS.queued,
        attempt_count: 0,
        max_attempts: input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
        can_retry: false,
        created_at: now,
        updated_at: now,
      })
      .select('*')
      .single();

    if (insertErr) {
      // Handle race on UNIQUE(idempotency_key)
      if (insertErr.code === '23505') {
        const { data: winner } = await supabase
          .from('document_jobs')
          .select('*')
          .eq('idempotency_key', input.idempotencyKey)
          .single();
        if (winner) return { job: mapJobRow(winner), created: false };
      }
      throw new Error(`Could not create document job: ${insertErr.message}`);
    }

    return { job: mapJobRow(inserted), created: true };
  }

  async getJobById(jobId: string): Promise<DocumentJobRecord | null> {
    const supabase = this.getClient();
    const { data, error } = await supabase
      .from('document_jobs')
      .select('*')
      .eq('id', jobId)
      .maybeSingle();
    if (error && isMissingTableError(error)) return null;
    return data ? mapJobRow(data) : null;
  }

  async getLatestJobForForm(formId: string, ownerId?: string): Promise<DocumentJobRecord | null> {
    const supabase = this.getClient();
    let query = supabase
      .from('document_jobs')
      .select('*')
      .eq('form_id', formId)
      .order('created_at', { ascending: false })
      .limit(1);
    if (ownerId) query = query.eq('owner_id', ownerId);

    const { data, error } = await query.maybeSingle();
    if (error && isMissingTableError(error)) return null;
    return data ? mapJobRow(data) : null;
  }

  async claimQueuedJob(jobId: string): Promise<DocumentJobRecord | null> {
    const supabase = this.getClient();
    const existing = await this.getJobById(jobId);
    if (!existing) return null;
    if (existing.status !== 'queued') return null;

    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('document_jobs')
      .update({
        status: 'validating',
        progress: JOB_STATE_PROGRESS.validating,
        attempt_count: existing.attemptCount + 1,
        error_category: null,
        error_message: null,
        can_retry: false,
        next_retry_at: null,
        started_at: existing.startedAt ?? now,
        updated_at: now,
      })
      .eq('id', jobId)
      .eq('status', 'queued')
      .select('*')
      .maybeSingle();

    if (error && isMissingTableError(error)) return null;
    return data ? mapJobRow(data) : null;
  }

  async transitionJob(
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
  ): Promise<DocumentJobRecord | null> {
    const supabase = this.getClient();
    const existing = await this.getJobById(jobId);
    if (!existing) return null;
    if (existing.status !== to && !canTransitionJobState(existing.status, to)) {
      throw new Error(`Invalid job state transition: ${existing.status} -> ${to}`);
    }

    const now = new Date().toISOString();
    const isTerminal = to === 'awaiting_review' || to === 'completed';
    const patch: Record<string, unknown> = {
      status: to,
      progress: updates?.progress !== undefined ? updates.progress : JOB_STATE_PROGRESS[to],
      updated_at: now,
    };
    if (updates?.errorCategory !== undefined) patch.error_category = updates.errorCategory;
    if (updates?.errorMessage !== undefined) patch.error_message = updates.errorMessage;
    if (updates?.canRetry !== undefined) patch.can_retry = updates.canRetry;
    if (updates?.nextRetryAt !== undefined) patch.next_retry_at = updates.nextRetryAt;
    if (updates?.normalizationSummary !== undefined) {
      patch.normalization_summary = updates.normalizationSummary;
    }
    if (updates?.resultMetadata !== undefined) patch.result_metadata = updates.resultMetadata;
    if (isTerminal) patch.completed_at = now;

    const { data, error } = await supabase
      .from('document_jobs')
      .update(patch)
      .eq('id', jobId)
      .select('*')
      .maybeSingle();

    if (error && isMissingTableError(error)) return null;
    return data ? mapJobRow(data) : null;
  }

  async requeueFailedJob(jobId: string, ownerId: string): Promise<DocumentJobRecord | null> {
    const supabase = this.getClient();
    const existing = await this.getJobById(jobId);
    if (!existing || existing.ownerId !== ownerId) return null;
    if (existing.status !== 'failed') return null;
    const retryEligible = existing.canRetry || isRetryableJobErrorCategory(existing.errorCategory);
    if (!retryEligible || existing.attemptCount >= existing.maxAttempts) return null;

    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('document_jobs')
      .update({
        status: 'queued',
        progress: JOB_STATE_PROGRESS.queued,
        error_category: null,
        error_message: null,
        can_retry: false,
        next_retry_at: null,
        updated_at: now,
      })
      .eq('id', jobId)
      .eq('owner_id', ownerId)
      .eq('status', 'failed')
      .select('*')
      .maybeSingle();

    if (error && isMissingTableError(error)) return null;
    return data ? mapJobRow(data) : null;
  }

  async saveSourceDocuments(
    docs: Omit<SourceDocumentRecord, 'id' | 'createdAt'>[],
  ): Promise<SourceDocumentRecord[]> {
    if (!docs.length) return [];
    const supabase = this.getClient();
    const now = new Date().toISOString();
    const rows = docs.map((d) => ({
      id: randomUUID(),
      form_id: d.formId,
      owner_id: d.ownerId,
      file_index: d.fileIndex,
      storage_path: d.storagePath,
      original_filename: d.originalFilename,
      mime_type: d.mimeType,
      byte_size: d.byteSize,
      sha256: d.sha256,
      page_count: d.pageCount,
      document_kind: d.documentKind,
      scan_status: d.scanStatus,
      duplicate_of_id: d.duplicateOfId,
      expires_at: d.expiresAt,
      created_at: now,
    }));

    const { data, error } = await supabase
      .from('source_documents')
      .insert(rows)
      .select('*');

    if (error && isMissingTableError(error)) {
      return rows.map((r) => mapSourceDocRow(r));
    }
    if (error) {
      throw new Error(`Could not save source documents: ${error.message}`);
    }
    return (data ?? []).map((r: Record<string, unknown>) => mapSourceDocRow(r));
  }

  async listSourceDocuments(formId: string): Promise<SourceDocumentRecord[]> {
    const supabase = this.getClient();
    const { data, error } = await supabase
      .from('source_documents')
      .select('*')
      .eq('form_id', formId)
      .order('file_index', { ascending: true });

    if (error && isMissingTableError(error)) return [];
    if (error) return [];
    return (data ?? []).map((r: Record<string, unknown>) => mapSourceDocRow(r));
  }

  async findDuplicateBySha256(
    ownerId: string,
    sha256: string,
    excludeFormId?: string,
  ): Promise<SourceDocumentRecord | null> {
    const supabase = this.getClient();
    let query = supabase
      .from('source_documents')
      .select('*')
      .eq('owner_id', ownerId)
      .eq('sha256', sha256)
      .neq('scan_status', 'blocked')
      .order('created_at', { ascending: false })
      .limit(1);
    if (excludeFormId) query = query.neq('form_id', excludeFormId);

    const { data, error } = await query.maybeSingle();
    if (error && isMissingTableError(error)) return null;
    return data ? mapSourceDocRow(data) : null;
  }
}
