-- PHASE 4 / ADDITIVE, NON-DESTRUCTIVE MIGRATION
-- International Commercial Readiness: Organizations, Workspace Roles, Plan Foundation & Retention
--
-- Safe to apply at any time. Makes ZERO destructive changes to existing forms,
-- fields, responses, source_documents, document_jobs, ai_operations, or ai_usage_quotas.
-- Does NOT activate billing or store payment credentials.
--
-- Rollback (if ever required):
--   DROP FUNCTION IF EXISTS public.list_expired_source_document_paths(integer);
--   DROP TABLE IF EXISTS public.workspace_plan_assignments;
--   DROP TABLE IF EXISTS public.organization_members;
--   DROP TABLE IF EXISTS public.organizations;

CREATE TABLE IF NOT EXISTS public.organizations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name              text NOT NULL CHECK (char_length(trim(name)) >= 2),
  slug              text NOT NULL UNIQUE,
  owner_id          uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  default_locale    text NOT NULL DEFAULT 'en',
  retention_days    integer NOT NULL DEFAULT 30 CHECK (retention_days >= 1 AND retention_days <= 365),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.organization_members (
  organization_id   uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id           uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role              text NOT NULL CHECK (role IN ('owner', 'admin', 'editor', 'viewer')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);

CREATE INDEX IF NOT EXISTS organization_members_user_idx
  ON public.organization_members (user_id, organization_id);

-- Plan-foundation table: stores plan tier and quota status WITHOUT activating billing or prices.
CREATE TABLE IF NOT EXISTS public.workspace_plan_assignments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  organization_id   uuid UNIQUE REFERENCES public.organizations(id) ON DELETE CASCADE,
  plan_code         text NOT NULL DEFAULT 'starter' CHECK (plan_code IN ('starter', 'team', 'enterprise')),
  billing_active    boolean NOT NULL DEFAULT false,
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'trial', 'paused')),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CHECK ((user_id IS NOT NULL) <> (organization_id IS NOT NULL))
);

ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organization_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_plan_assignments ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.organizations FROM anon, authenticated;
REVOKE ALL ON TABLE public.organization_members FROM anon, authenticated;
REVOKE ALL ON TABLE public.workspace_plan_assignments FROM anon, authenticated;

GRANT SELECT ON TABLE public.organizations TO authenticated;
GRANT SELECT ON TABLE public.organization_members TO authenticated;
GRANT SELECT ON TABLE public.workspace_plan_assignments TO authenticated;
GRANT ALL ON TABLE public.organizations TO service_role;
GRANT ALL ON TABLE public.organization_members TO service_role;
GRANT ALL ON TABLE public.workspace_plan_assignments TO service_role;

DROP POLICY IF EXISTS "member_read_organizations" ON public.organizations;
CREATE POLICY "member_read_organizations" ON public.organizations
  FOR SELECT TO authenticated
  USING (
    owner_id = auth.uid()
    OR EXISTS (
      SELECT 1 FROM public.organization_members m
      WHERE m.organization_id = organizations.id AND m.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "member_read_organization_members" ON public.organization_members;
CREATE POLICY "member_read_organization_members" ON public.organization_members
  FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR EXISTS (
      SELECT 1 FROM public.organization_members m
      WHERE m.organization_id = organization_members.organization_id
        AND m.user_id = auth.uid()
        AND m.role IN ('owner', 'admin')
    )
  );

DROP POLICY IF EXISTS "owner_read_workspace_plan" ON public.workspace_plan_assignments;
CREATE POLICY "owner_read_workspace_plan" ON public.workspace_plan_assignments
  FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR EXISTS (
      SELECT 1 FROM public.organization_members m
      WHERE m.organization_id = workspace_plan_assignments.organization_id
        AND m.user_id = auth.uid()
    )
  );

-- Retention helper for scheduled server-side cleanup of expired source documents.
CREATE OR REPLACE FUNCTION public.list_expired_source_document_paths(p_limit integer DEFAULT 100)
RETURNS TABLE (id uuid, form_id uuid, owner_id uuid, storage_path text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT sd.id, sd.form_id, sd.owner_id, sd.storage_path
  FROM public.source_documents sd
  WHERE sd.expires_at IS NOT NULL
    AND sd.expires_at < now()
  ORDER BY sd.expires_at ASC
  LIMIT GREATEST(1, LEAST(p_limit, 500));
$$;

REVOKE ALL ON FUNCTION public.list_expired_source_document_paths(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.list_expired_source_document_paths(integer) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_expired_source_document_paths(integer) TO service_role;
