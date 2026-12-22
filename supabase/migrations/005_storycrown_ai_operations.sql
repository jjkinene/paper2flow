-- PHASE 1 / ADDITIVE MIGRATION
-- Story Crown AI Gateway — Usage Metering, Cost Control & Operation Telemetry
--
-- Safe to run BEFORE or AFTER deploying Phase 1 server code.
-- Makes ZERO destructive changes to existing forms, fields, responses,
-- or public_submit_limits tables.
--
-- Rollback (if ever required):
--   DROP TABLE IF EXISTS public.ai_usage_quotas;
--   DROP TABLE IF EXISTS public.ai_operations;

CREATE TABLE IF NOT EXISTS public.ai_operations (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id          text NOT NULL,
  job_id              text,
  user_id             text NOT NULL,
  organization_id     text,
  product             text NOT NULL DEFAULT 'paper2flow',
  operation           text NOT NULL,
  provider            text NOT NULL,
  model               text NOT NULL,
  document_id         text,
  file_count          integer NOT NULL DEFAULT 0 CHECK (file_count >= 0),
  page_count          integer NOT NULL DEFAULT 0 CHECK (page_count >= 0),
  input_tokens        integer NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens       integer NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  estimated_cost_usd  numeric(12,6) NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
  duration_ms         integer NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  retries             integer NOT NULL DEFAULT 0 CHECK (retries >= 0),
  status              text NOT NULL CHECK (status IN ('succeeded', 'failed')),
  error_category      text,
  confidence_metrics  jsonb,
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_operations_user_created_idx
  ON public.ai_operations (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS ai_operations_org_created_idx
  ON public.ai_operations (organization_id, created_at DESC)
  WHERE organization_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS ai_operations_document_idx
  ON public.ai_operations (document_id, created_at DESC)
  WHERE document_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS ai_operations_product_provider_idx
  ON public.ai_operations (product, provider, model, created_at DESC);

CREATE TABLE IF NOT EXISTS public.ai_usage_quotas (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 text UNIQUE,
  organization_id         text UNIQUE,
  daily_max_operations    integer NOT NULL DEFAULT 100 CHECK (daily_max_operations > 0),
  monthly_max_operations  integer NOT NULL DEFAULT 1000 CHECK (monthly_max_operations > 0),
  daily_max_cost_usd      numeric(12,6) NOT NULL DEFAULT 10.000000 CHECK (daily_max_cost_usd > 0),
  monthly_max_cost_usd    numeric(12,6) NOT NULL DEFAULT 100.000000 CHECK (monthly_max_cost_usd > 0),
  burst_window_minutes    integer NOT NULL DEFAULT 10 CHECK (burst_window_minutes > 0),
  burst_max_operations    integer NOT NULL DEFAULT 20 CHECK (burst_max_operations > 0),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CHECK ((user_id IS NOT NULL) <> (organization_id IS NOT NULL))
);

ALTER TABLE public.ai_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_usage_quotas ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.ai_operations FROM anon, authenticated;
REVOKE ALL ON TABLE public.ai_usage_quotas FROM anon, authenticated;

-- Authenticated owners may read their own AI operation telemetry and quotas.
-- Only trusted server code (service_role) may write telemetry or modify quotas.
GRANT SELECT ON TABLE public.ai_operations TO authenticated;
GRANT SELECT ON TABLE public.ai_usage_quotas TO authenticated;
GRANT ALL ON TABLE public.ai_operations TO service_role;
GRANT ALL ON TABLE public.ai_usage_quotas TO service_role;

DROP POLICY IF EXISTS "owner_read_ai_operations" ON public.ai_operations;
CREATE POLICY "owner_read_ai_operations" ON public.ai_operations
  FOR SELECT TO authenticated
  USING (user_id = auth.uid()::text);

DROP POLICY IF EXISTS "owner_read_ai_usage_quotas" ON public.ai_usage_quotas;
CREATE POLICY "owner_read_ai_usage_quotas" ON public.ai_usage_quotas
  FOR SELECT TO authenticated
  USING (user_id = auth.uid()::text);
