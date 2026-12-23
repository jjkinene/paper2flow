/**
 * Story Crown Core — Workspace Roles, Quota Notifications & Plan Capability Foundation
 *
 * Prepares international multi-tenant organization roles and subscription-tier
 * quota infrastructure WITHOUT activating billing, payment links, or invented prices.
 */

import type { AiQuotaPolicy, AiUsageSummary } from './ai/usage-meter';

export type WorkspaceRole = 'owner' | 'admin' | 'editor' | 'viewer';

export type WorkspacePermission =
  | 'workspace:manage'
  | 'members:manage'
  | 'usage:view'
  | 'forms:create'
  | 'forms:edit'
  | 'forms:publish'
  | 'forms:delete'
  | 'responses:view'
  | 'responses:export'
  | 'sources:purge';

const ROLE_PERMISSIONS: Record<WorkspaceRole, ReadonlySet<WorkspacePermission>> = {
  owner: new Set<WorkspacePermission>([
    'workspace:manage',
    'members:manage',
    'usage:view',
    'forms:create',
    'forms:edit',
    'forms:publish',
    'forms:delete',
    'responses:view',
    'responses:export',
    'sources:purge',
  ]),
  admin: new Set<WorkspacePermission>([
    'members:manage',
    'usage:view',
    'forms:create',
    'forms:edit',
    'forms:publish',
    'forms:delete',
    'responses:view',
    'responses:export',
    'sources:purge',
  ]),
  editor: new Set<WorkspacePermission>([
    'usage:view',
    'forms:create',
    'forms:edit',
    'forms:publish',
    'responses:view',
    'responses:export',
  ]),
  viewer: new Set<WorkspacePermission>([
    'usage:view',
    'responses:view',
  ]),
};

export function canRolePerform(role: WorkspaceRole, permission: WorkspacePermission): boolean {
  return ROLE_PERMISSIONS[role]?.has(permission) ?? false;
}

export type PlanTierCode = 'starter' | 'team' | 'enterprise';

export interface PlanCapabilityDefinition {
  code: PlanTierCode;
  name: string;
  description: string;
  /** Billing is intentionally inactive; no checkout or prices are invented here. */
  billingActive: false;
  pricingStatus: 'not_configured';
  maxMembers: number | null;
  maxPagesPerDocument: number;
  retentionDaysDefault: number;
  organizationRolesSupported: boolean;
  defaultQuotaPolicy: AiQuotaPolicy;
}

export const PLAN_CAPABILITY_TIERS: Readonly<Record<PlanTierCode, PlanCapabilityDefinition>> =
  Object.freeze({
    starter: {
      code: 'starter',
      name: 'Starter Workspace',
      description: 'Individual document-to-form digitization with standard daily and monthly AI limits.',
      billingActive: false,
      pricingStatus: 'not_configured',
      maxMembers: 1,
      maxPagesPerDocument: 30,
      retentionDaysDefault: 30,
      organizationRolesSupported: false,
      defaultQuotaPolicy: {
        dailyMaxOperations: 250,
        monthlyMaxOperations: 2_500,
        dailyMaxCostUsd: 15.0,
        monthlyMaxCostUsd: 150.0,
        burstWindowMinutes: 10,
        burstMaxOperations: 50,
      },
    },
    team: {
      code: 'team',
      name: 'Team Organization',
      description: 'Shared organization workspace with Owner, Admin, Editor, and Viewer roles.',
      billingActive: false,
      pricingStatus: 'not_configured',
      maxMembers: 25,
      maxPagesPerDocument: 30,
      retentionDaysDefault: 90,
      organizationRolesSupported: true,
      defaultQuotaPolicy: {
        dailyMaxOperations: 1_000,
        monthlyMaxOperations: 10_000,
        dailyMaxCostUsd: 60.0,
        monthlyMaxCostUsd: 600.0,
        burstWindowMinutes: 10,
        burstMaxOperations: 120,
      },
    },
    enterprise: {
      code: 'enterprise',
      name: 'Enterprise Organization',
      description: 'High-volume international deployments with custom retention and quota policies.',
      billingActive: false,
      pricingStatus: 'not_configured',
      maxMembers: null,
      maxPagesPerDocument: 50,
      retentionDaysDefault: 365,
      organizationRolesSupported: true,
      defaultQuotaPolicy: {
        dailyMaxOperations: 5_000,
        monthlyMaxOperations: 50_000,
        dailyMaxCostUsd: 250.0,
        monthlyMaxCostUsd: 2_500.0,
        burstWindowMinutes: 10,
        burstMaxOperations: 300,
      },
    },
  });

export type QuotaAlertSeverity = 'ok' | 'warning' | 'exceeded';

export interface QuotaNotification {
  severity: QuotaAlertSeverity;
  metric: 'daily_operations' | 'monthly_operations' | 'daily_cost' | 'monthly_cost';
  percentUsed: number;
  message: string;
}

export interface QuotaStatusEvaluation {
  overallSeverity: QuotaAlertSeverity;
  notifications: QuotaNotification[];
  dailyOpsPercent: number;
  monthlyOpsPercent: number;
  dailyCostPercent: number;
  monthlyCostPercent: number;
}

const WARNING_RATIO = 0.8;

/**
 * Evaluate current usage against quota policy to power clear, proactive limit notifications
 * on the dashboard and usage report before users hit hard quota stops.
 */
export function evaluateQuotaNotifications(
  usage: AiUsageSummary,
  policy: AiQuotaPolicy,
): QuotaStatusEvaluation {
  const pct = (used: number, max: number) =>
    max > 0 ? Math.min(999, Math.round((used / max) * 100)) : 0;

  const dailyOpsPercent = pct(usage.dailyOperations, policy.dailyMaxOperations);
  const monthlyOpsPercent = pct(usage.monthlyOperations, policy.monthlyMaxOperations);
  const dailyCostPercent = pct(usage.dailyCostUsd, policy.dailyMaxCostUsd);
  const monthlyCostPercent = pct(usage.monthlyCostUsd, policy.monthlyMaxCostUsd);

  const notifications: QuotaNotification[] = [];

  const checkMetric = (
    metric: QuotaNotification['metric'],
    used: number,
    max: number,
    percentUsed: number,
    label: string,
  ) => {
    if (max <= 0) return;
    if (used >= max) {
      notifications.push({
        severity: 'exceeded',
        metric,
        percentUsed,
        message: `${label} limit reached (${percentUsed}%). New AI extractions are paused until the window resets or your quota is raised.`,
      });
    } else if (used / max >= WARNING_RATIO) {
      notifications.push({
        severity: 'warning',
        metric,
        percentUsed,
        message: `Approaching ${label.toLowerCase()} limit (${percentUsed}% used).`,
      });
    }
  };

  checkMetric('daily_operations', usage.dailyOperations, policy.dailyMaxOperations, dailyOpsPercent, 'Daily AI operations');
  checkMetric('monthly_operations', usage.monthlyOperations, policy.monthlyMaxOperations, monthlyOpsPercent, 'Monthly AI operations');
  checkMetric('daily_cost', usage.dailyCostUsd, policy.dailyMaxCostUsd, dailyCostPercent, 'Daily AI spend cap');
  checkMetric('monthly_cost', usage.monthlyCostUsd, policy.monthlyMaxCostUsd, monthlyCostPercent, 'Monthly AI spend cap');

  const overallSeverity: QuotaAlertSeverity = notifications.some((n) => n.severity === 'exceeded')
    ? 'exceeded'
    : notifications.some((n) => n.severity === 'warning')
      ? 'warning'
      : 'ok';

  return {
    overallSeverity,
    notifications,
    dailyOpsPercent,
    monthlyOpsPercent,
    dailyCostPercent,
    monthlyCostPercent,
  };
}
