-- PHASE 2 / ADDITIVE MIGRATION
-- Secure Document Pipeline: Source Documents & Durable Processing Jobs
--
-- Safe to run BEFORE or AFTER deploying Phase 2 server code.
-- Makes ZERO destructive changes to existing forms, fields, responses,
-- public_submit_limits, ai_operations, or ai_usage_quotas tables.
--
-- Rollback (if ever required):
--   DROP TABLE IF EXISTS public.document_jobs;
--   DROP TABLE IF EXISTS public.source_documents;

CREATE TABLE IF NOT EXISTS public.source_documents (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  form_id           uuid NOT NULL REFERENCES public.forms(id) ON DELETE CASCADE,
  owner_id          uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  file_index        integer NOT NULL DEFAULT 0 CHECK (file_index >= 0),
  storage_path      text NOT NULL,
  original_filename text NOT NULL DEFAULT 'document',
  mime_type         text NOT NULL,
  byte_size         bigint NOT NULL DEFAULT 0 CHECK (byte_size >= 0),
  sha256            text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  page_count        integer NOT NULL DEFAULT 1 CHECK (page_count >= 1),
  document_kind     text CHECK (document_kind IS NULL OR document_kind IN ('native_pdf', 'scanned_pdf', 'photograph', 'multi_file')),
  scan_status       text NOT NULL DEFAULT 'clean' CHECK (scan_status IN ('pending', 'clean', 'blocked')),
  duplicate_of_id   uuid REFERENCES public.source_documents(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz,
  UNIQUE (form_id, file_index)
);

-- Tenant-scoped duplicate detection index (owner_id + sha256)
CREATE INDEX IF NOT EXISTS source_documents_owner_sha256_idx
  ON public.source_documents (owner_id, sha256, created_at DESC);

CREATE INDEX IF NOT EXISTS source_documents_form_idx
  ON public.source_documents (form_id, file_index);

CREATE INDEX IF NOT EXISTS source_documents_expires_idx
  ON public.source_documents (expires_at)
  WHERE expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.document_jobs (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  form_id               uuid NOT NULL REFERENCES public.forms(id) ON DELETE CASCADE,
  owner_id              uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  idempotency_key       text NOT NULL UNIQUE,
  status                text NOT NULL DEFAULT 'queued'
                          CHECK (status IN (
                            'queued',
                            'validating',
                            'normalizing',
                            'extracting',
                            'validating_result',
                            'awaiting_review',
                            'completed',
                            'failed'
                          )),
  progress              integer NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 100),
  attempt_count         integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts          integer NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
  next_retry_at         timestamptz,
  error_category        text,
  error_message         text,
  can_retry             boolean NOT NULL DEFAULT false,
  normalization_summary jsonb,
  result_metadata       jsonb,
  started_at            timestamptz,
  completed_at          timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS document_jobs_form_created_idx
  ON public.document_jobs (form_id, created_at DESC);

CREATE INDEX IF NOT EXISTS document_jobs_owner_status_idx
  ON public.document_jobs (owner_id, status, updated_at DESC);

ALTER TABLE public.source_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_jobs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.source_documents FROM anon, authenticated;
REVOKE ALL ON TABLE public.document_jobs FROM anon, authenticated;

-- Authenticated owners may read their own source document metadata and job progress.
-- Only trusted server code (service_role) writes/transitions durable job records.
GRANT SELECT ON TABLE public.source_documents TO authenticated;
GRANT SELECT ON TABLE public.document_jobs TO authenticated;
GRANT ALL ON TABLE public.source_documents TO service_role;
GRANT ALL ON TABLE public.document_jobs TO service_role;

DROP POLICY IF EXISTS "owner_read_source_documents" ON public.source_documents;
CREATE POLICY "owner_read_source_documents" ON public.source_documents
  FOR SELECT TO authenticated
  USING (owner_id = auth.uid());

DROP POLICY IF EXISTS "owner_read_document_jobs" ON public.document_jobs;
CREATE POLICY "owner_read_document_jobs" ON public.document_jobs
  FOR SELECT TO authenticated
  USING (owner_id = auth.uid());
