import { NextResponse } from 'next/server';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { createSupabaseServiceClient } from '@/lib/supabase/service';
import {
  SupabaseAiTelemetryStore,
  resolveDefaultQuotaPolicy,
  type SupabaseTelemetryClient,
} from '@/lib/storycrown/ai/usage-meter';

export const runtime = 'nodejs';

/**
 * GET /api/admin/usage
 * Returns the authenticated user's daily and monthly AI usage, estimated USD cost,
 * and active quota limits for operational cost visibility.
 */
export async function GET() {
  const supabase = createSupabaseServerClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const telemetryStore = new SupabaseAiTelemetryStore(
    () => createSupabaseServiceClient() as unknown as SupabaseTelemetryClient,
  );

  const policy =
    (await telemetryStore.getQuotaPolicy({ userId: user.id })) ??
    resolveDefaultQuotaPolicy();

  const usage = await telemetryStore.getUsageSummary({
    userId: user.id,
    burstWindowMinutes: policy.burstWindowMinutes,
  });

  return NextResponse.json(
    {
      usage,
      quota: {
        dailyMaxOperations: policy.dailyMaxOperations,
        monthlyMaxOperations: policy.monthlyMaxOperations,
        dailyMaxCostUsd: policy.dailyMaxCostUsd,
        monthlyMaxCostUsd: policy.monthlyMaxCostUsd,
      },
      remaining: {
        dailyOperations: Math.max(0, policy.dailyMaxOperations - usage.dailyOperations),
        monthlyOperations: Math.max(0, policy.monthlyMaxOperations - usage.monthlyOperations),
        dailyCostUsd: Number(Math.max(0, policy.dailyMaxCostUsd - usage.dailyCostUsd).toFixed(4)),
        monthlyCostUsd: Number(Math.max(0, policy.monthlyMaxCostUsd - usage.monthlyCostUsd).toFixed(4)),
      },
    },
    {
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );
}
