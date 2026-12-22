/**
 * Story Crown Core — Provider-Independent AI Gateway Types & Error Taxonomy
 *
 * Shared infrastructure usable across Paper2Flow, Agri Sense Africa,
 * Bible Kingdoms, and future Story Crown Technologies products.
 */

import type { ConfidenceSummary } from '@/lib/storycrown/confidence';
import type { Paper2FlowDocumentV1 } from '@/lib/paper2flow/schema/v1';

export type AiProviderId = 'gemini' | 'openai' | (string & {});

export type AiCapability =
  | 'extractDocument'
  | 'detectLayout'
  | 'extractFields'
  | 'classifyDocument'
  | 'translateContent'
  | 'analyzeImage'
  | 'generateFormSchema'
  | 'validateExtraction';

export type AiTaskComplexity = 'standard' | 'complex';

export type AiErrorCategory =
  | 'UNAUTHORIZED'
  | 'QUOTA_EXCEEDED'
  | 'ABNORMAL_USAGE'
  | 'INVALID_DOCUMENT'
  | 'REFUSED'
  | 'INCOMPLETE'
  | 'INVALID_SCHEMA'
  | 'TIMEOUT'
  | 'RATE_LIMITED'
  | 'MODEL_UNAVAILABLE'
  | 'PROVIDER_UNAVAILABLE'
  | 'CONFIGURATION_ERROR'
  | 'INTERNAL_ERROR';

const SAFE_USER_MESSAGES: Record<AiErrorCategory, string> = {
  UNAUTHORIZED: 'Authentication is required to run AI document processing.',
  QUOTA_EXCEEDED: 'Your AI usage quota has been reached. Please contact support or try again later.',
  ABNORMAL_USAGE: 'Unusual request volume detected. Please wait a few minutes before retrying.',
  INVALID_DOCUMENT: 'This file could not be read as a valid PDF, JPG, or PNG form. Please check the file and upload it again.',
  REFUSED: 'The document could not be processed. Please check the file and try a different document.',
  INCOMPLETE: 'The document could not be fully read. Try a clearer or shorter PDF, or upload a sharper image.',
  INVALID_SCHEMA: 'We could not identify form fields in this document. Upload a clearer form with at least one readable field.',
  TIMEOUT: 'Document processing timed out. You can safely retry processing.',
  RATE_LIMITED: 'AI processing is temporarily busy. Please wait a moment and retry processing.',
  MODEL_UNAVAILABLE: 'The configured AI model is currently unavailable for this project. Please retry or check model settings.',
  PROVIDER_UNAVAILABLE: 'Form extraction is temporarily unavailable. Please try again in a few minutes.',
  CONFIGURATION_ERROR: 'AI provider credentials or permissions need attention on the server. Please contact the administrator.',
  INTERNAL_ERROR: 'Document processing failed unexpectedly. Please try again.',
};

export interface AiAttemptDiagnostic {
  provider: AiProviderId;
  model: string;
  category: AiErrorCategory;
  httpStatus?: number;
  providerStatus?: string;
  providerCode?: string;
  reason?: string;
  providerMessage?: string;
}

/** Strictly non-secret, non-PII diagnostic metadata for observability logs. */
export interface AiErrorDiagnostic {
  httpStatus?: number;
  providerStatus?: string;
  providerCode?: string;
  reason?: string;
  providerMessage?: string;
  discoveredModels?: string[];
  attempts?: AiAttemptDiagnostic[];
}

export class StoryCrownAiError extends Error {
  readonly category: AiErrorCategory;
  readonly retryable: boolean;
  readonly provider?: AiProviderId;
  readonly model?: string;
  readonly diagnostic?: AiErrorDiagnostic;

  constructor(
    category: AiErrorCategory,
    options?: {
      retryable?: boolean;
      provider?: AiProviderId;
      model?: string;
      message?: string;
      diagnostic?: AiErrorDiagnostic;
    },
  ) {
    super(options?.message ?? SAFE_USER_MESSAGES[category]);
    this.name = 'StoryCrownAiError';
    this.category = category;
    this.retryable =
      options?.retryable ??
      (category === 'INCOMPLETE' ||
        category === 'RATE_LIMITED' ||
        category === 'TIMEOUT' ||
        category === 'MODEL_UNAVAILABLE' ||
        category === 'PROVIDER_UNAVAILABLE');
    this.provider = options?.provider;
    this.model = options?.model;
    this.diagnostic = options?.diagnostic;
  }
}

export interface AiRequestContext {
  userId: string;
  organizationId?: string | null;
  product: string;
  requestId?: string;
  jobId?: string | null;
  documentId?: string | null;
  fileCount?: number;
  pageCount?: number;
  /** Optional explicit override for system/background workers with no user session. */
  allowSystemExecution?: boolean;
  /** Optional preferred provider override (still validated by the gateway router). */
  preferredProvider?: AiProviderId;
  /** Optional preferred model override. */
  preferredModel?: string;
  signal?: AbortSignal;
}

export interface AiFilePart {
  bytes: Uint8Array;
  mimeType: string;
  filename?: string;
}

export interface AiTokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** True if tokens were estimated because the provider omitted usage metadata. */
  estimated: boolean;
}

export interface AiJsonTaskRequest {
  capability: AiCapability;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  files?: AiFilePart[];
  /** Optional JSON Schema (standard JSON Schema object) for structured output enforcement. */
  jsonSchema?: Record<string, unknown>;
  schemaName?: string;
  maxOutputTokens: number;
  temperature?: number;
  signal?: AbortSignal;
}

export interface AiJsonTaskResponse {
  rawText: string;
  parsedJson?: unknown;
  usage: AiTokenUsage | null;
  provider: AiProviderId;
  model: string;
  modelVersion?: string | null;
  finishReason?: string;
}

export interface AiProviderAdapter {
  readonly id: AiProviderId;
  isConfigured(): boolean;
  defaultModelFor(complexity: AiTaskComplexity): string;
  /**
   * Optional dynamic discovery returning ordered live-verified models supported
   * by this provider/key for the requested complexity tier.
   */
  resolveCandidateModels?(complexity: AiTaskComplexity, signal?: AbortSignal): Promise<string[]>;
  executeJsonTask(request: AiJsonTaskRequest): Promise<AiJsonTaskResponse>;
}

export interface AiOperationRecord {
  requestId: string;
  jobId: string | null;
  userId: string;
  organizationId: string | null;
  product: string;
  operation: AiCapability;
  provider: AiProviderId;
  model: string;
  timestamp: string;
  documentId: string | null;
  fileCount: number;
  pageCount: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  durationMs: number;
  retries: number;
  success: boolean;
  errorCategory: AiErrorCategory | null;
  confidenceMetrics: Partial<ConfidenceSummary> | null;
}

export interface AiGatewayResult<T> {
  data: T;
  telemetry: AiOperationRecord;
}

// ---------------------------------------------------------------------------
// Capability-specific request/response payloads
// ---------------------------------------------------------------------------

export interface ExtractDocumentInput {
  files: AiFilePart[];
  pageCount?: number;
  /** Optional 1-based page numbers represented by this extraction batch (for multi-page chunking). */
  pageNumbers?: number[];
  hintLanguage?: string;
}

export interface LayoutDetectionResult {
  documentLanguage: string;
  textDirection: 'ltr' | 'rtl' | 'auto';
  pageCount: number;
  sections: Array<{
    heading: string;
    instruction: string;
    pageNumber: number;
  }>;
  tables: Array<{
    title: string;
    pageNumber: number;
    columns: string[];
  }>;
}

export interface DocumentClassificationResult {
  documentType: string;
  language: string;
  textDirection: 'ltr' | 'rtl' | 'auto';
  isForm: boolean;
  estimatedComplexity: AiTaskComplexity;
  confidence: number;
}

export interface TranslateContentInput {
  sourceLanguage: string;
  targetLanguage: string;
  entries: Record<string, string>;
}

export interface TranslateContentResult {
  sourceLanguage: string;
  targetLanguage: string;
  translations: Record<string, string>;
}

export interface AnalyzeImageResult {
  isReadableForm: boolean;
  detectedLanguage: string;
  estimatedRotationDegrees: number;
  qualityIssues: string[];
  confidence: number;
}

export interface ValidateExtractionInput {
  document: Paper2FlowDocumentV1;
}

export interface ValidateExtractionResult {
  isConsistent: boolean;
  warnings: Array<{
    fieldId: string | null;
    code: string;
    message: string;
  }>;
}
