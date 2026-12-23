import Link from 'next/link';
import { redirect } from 'next/navigation';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { createSupabaseServiceClient } from '@/lib/supabase/service';
import {
  SupabaseAiTelemetryStore,
  resolveDefaultQuotaPolicy,
  type SupabaseTelemetryClient,
} from '@/lib/storycrown/ai/usage-meter';
import {
  PLAN_CAPABILITY_TIERS,
  evaluateQuotaNotifications,
} from '@/lib/storycrown/plans';

interface AiOperationRow {
  id: string;
  operation: string;
  provider: string;
  model: string;
  document_id: string | null;
  page_count: number;
  input_tokens: number;
  output_tokens: number;
  estimated_cost_usd: number | string;
  duration_ms: number;
  retries: number;
  status: string;
  error_category: string | null;
  created_at: string;
}

export default async function AdminUsageReportPage() {
  const supabase = createSupabaseServerClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    redirect('/login');
  }

  const service = createSupabaseServiceClient();
  const telemetryStore = new SupabaseAiTelemetryStore(
    () => service as unknown as SupabaseTelemetryClient,
  );

  const startOfMonth = new Date(
    Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1),
  ).toISOString();

  const [policy, usage, opsResult] = await Promise.all([
    telemetryStore
      .getQuotaPolicy({ userId: user.id })
      .then((p) => p ?? resolveDefaultQuotaPolicy())
      .catch(() => resolveDefaultQuotaPolicy()),
    telemetryStore.getUsageSummary({ userId: user.id }).catch(() => ({
      dailyOperations: 0,
      monthlyOperations: 0,
      dailyCostUsd: 0,
      monthlyCostUsd: 0,
      burstOperations: 0,
    })),
    service
      .from('ai_operations')
      .select(
        'id, operation, provider, model, document_id, page_count, input_tokens, output_tokens, estimated_cost_usd, duration_ms, retries, status, error_category, created_at',
      )
      .eq('user_id', user.id)
      .gte('created_at', startOfMonth)
      .order('created_at', { ascending: false })
      .limit(100),
  ]);

  const operations: AiOperationRow[] = Array.isArray(opsResult.data)
    ? (opsResult.data as AiOperationRow[])
    : [];

  const quotaEval = evaluateQuotaNotifications(usage, policy);

  const succeededCount = operations.filter((o) => o.status === 'succeeded').length;
  const totalInputTokens = operations.reduce((s, o) => s + Number(o.input_tokens ?? 0), 0);
  const totalOutputTokens = operations.reduce((s, o) => s + Number(o.output_tokens ?? 0), 0);
  const avgDurationMs =
    operations.length > 0
      ? Math.round(operations.reduce((s, o) => s + Number(o.duration_ms ?? 0), 0) / operations.length)
      : 0;

  // Aggregate cost & volume by provider + model
  const modelMap = new Map<
    string,
    { provider: string; model: string; ops: number; succeeded: number; pages: number; costUsd: number }
  >();
  for (const op of operations) {
    const key = `${op.provider}:${op.model}`;
    const entry = modelMap.get(key) ?? {
      provider: op.provider,
      model: op.model,
      ops: 0,
      succeeded: 0,
      pages: 0,
      costUsd: 0,
    };
    entry.ops += 1;
    if (op.status === 'succeeded') entry.succeeded += 1;
    entry.pages += Number(op.page_count ?? 0);
    entry.costUsd += Number(op.estimated_cost_usd ?? 0);
    modelMap.set(key, entry);
  }
  const modelBreakdown = Array.from(modelMap.values()).sort((a, b) => b.costUsd - a.costUsd);

  return (
    <div className="mx-auto max-w-6xl space-y-6 text-gray-900">
      <header className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <Link href="/admin" className="text-sm font-semibold text-indigo-700 hover:underline">
            ← Back to dashboard
          </Link>
          <h1 className="mt-1 text-2xl font-bold text-gray-950 sm:text-3xl">
            AI Processing, Usage &amp; Cost Report
          </h1>
          <p className="mt-1 text-sm text-gray-700">
            Track extraction token usage, per-model costs, and active account limits for your workspace.
          </p>
        </div>
      </header>

      {/* Proactive Quota Notifications */}
      {quotaEval.notifications.length > 0 && (
        <div
          role="status"
          className={`space-y-1 rounded-xl border px-4 py-3 text-sm ${
            quotaEval.overallSeverity === 'exceeded'
              ? 'border-red-300 bg-red-50 text-red-900'
              : 'border-amber-300 bg-amber-50 text-amber-900'
          }`}
        >
          <p className="font-semibold">
            {quotaEval.overallSeverity === 'exceeded'
              ? 'Quota Limit Reached'
              : 'Approaching Usage Limit'}
          </p>
          <ul className="list-inside list-disc text-xs">
            {quotaEval.notifications.map((n) => (
              <li key={n.metric}>{n.message}</li>
            ))}
          </ul>
        </div>
      )}

      {/* KPI Cards */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
          <p className="text-xs font-medium text-gray-600">Daily Operations</p>
          <p className="mt-1 text-2xl font-bold text-gray-950">{usage.dailyOperations}</p>
          <p className="mt-1 text-xs text-gray-600">
            Cap: {policy.dailyMaxOperations} ({quotaEval.dailyOpsPercent}%)
          </p>
        </div>
        <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
          <p className="text-xs font-medium text-gray-600">Monthly Operations</p>
          <p className="mt-1 text-2xl font-bold text-gray-950">{usage.monthlyOperations}</p>
          <p className="mt-1 text-xs text-gray-600">
            Cap: {policy.monthlyMaxOperations} ({quotaEval.monthlyOpsPercent}%)
          </p>
        </div>
        <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
          <p className="text-xs font-medium text-gray-600">Estimated Monthly Cost</p>
          <p className="mt-1 text-2xl font-bold text-gray-950">
            ${usage.monthlyCostUsd.toFixed(4)}
          </p>
          <p className="mt-1 text-xs text-gray-600">
            Cap: ${policy.monthlyMaxCostUsd.toFixed(2)} ({quotaEval.monthlyCostPercent}%)
          </p>
        </div>
        <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
          <p className="text-xs font-medium text-gray-600">Monthly Tokens &amp; Latency</p>
          <p className="mt-1 text-xl font-bold text-gray-950">
            {(totalInputTokens + totalOutputTokens).toLocaleString()}
          </p>
          <p className="mt-1 text-xs text-gray-600">
            {succeededCount}/{operations.length} succeeded · avg {(avgDurationMs / 1000).toFixed(1)}s
          </p>
        </div>
      </section>

      {/* Provider / Model Cost Breakdown */}
      <section className="rounded-xl border border-gray-200 bg-white p-5 shadow-sm">
        <h2 className="text-base font-semibold text-gray-950">Cost &amp; Volume by AI Model (This Month)</h2>
        {modelBreakdown.length === 0 ? (
          <p className="mt-3 text-sm text-gray-700">No AI operations recorded this month yet.</p>
        ) : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b bg-gray-50 text-xs uppercase text-gray-700">
                <tr>
                  <th className="px-3 py-2">Provider</th>
                  <th className="px-3 py-2">Model</th>
                  <th className="px-3 py-2">Operations</th>
                  <th className="px-3 py-2">Success Rate</th>
                  <th className="px-3 py-2">Pages</th>
                  <th className="px-3 py-2 text-right">Est. Cost (USD)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {modelBreakdown.map((m) => (
                  <tr key={`${m.provider}:${m.model}`}>
                    <td className="px-3 py-2 font-medium capitalize">{m.provider}</td>
                    <td className="px-3 py-2 font-mono text-xs">{m.model}</td>
                    <td className="px-3 py-2">{m.ops}</td>
                    <td className="px-3 py-2">
                      {Math.round((m.succeeded / Math.max(1, m.ops)) * 100)}%
                    </td>
                    <td className="px-3 py-2">{m.pages}</td>
                    <td className="px-3 py-2 text-right font-mono">${m.costUsd.toFixed(6)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Recent Operations Log */}
      <section className="rounded-xl border border-gray-200 bg-white p-5 shadow-sm">
        <h2 className="text-base font-semibold text-gray-950">Recent Processing Operations</h2>
        <p className="mt-1 text-xs text-gray-600">
          Multi-page jobs checkpoint each completed batch so retries never re-bill already extracted pages.
        </p>
        {operations.length === 0 ? (
          <p className="mt-3 text-sm text-gray-700">No recent operations to display.</p>
        ) : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-xs sm:text-sm">
              <thead className="border-b bg-gray-50 text-xs uppercase text-gray-700">
                <tr>
                  <th className="px-3 py-2">Timestamp (UTC)</th>
                  <th className="px-3 py-2">Model</th>
                  <th className="px-3 py-2">Pages</th>
                  <th className="px-3 py-2">Tokens</th>
                  <th className="px-3 py-2">Duration</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="px-3 py-2 text-right">Est. Cost</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {operations.slice(0, 25).map((op) => (
                  <tr key={op.id}>
                    <td className="whitespace-nowrap px-3 py-2 font-mono text-xs text-gray-700">
                      {new Date(op.created_at).toISOString().replace(/\.\d{3}Z$/, 'Z')}
                    </td>
                    <td className="px-3 py-2 font-mono text-xs">{op.model}</td>
                    <td className="px-3 py-2">{op.page_count}</td>
                    <td className="px-3 py-2">
                      {(Number(op.input_tokens ?? 0) + Number(op.output_tokens ?? 0)).toLocaleString()}
                    </td>
                    <td className="px-3 py-2">{(Number(op.duration_ms ?? 0) / 1000).toFixed(1)}s</td>
                    <td className="px-3 py-2">
                      <span
                        className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                          op.status === 'succeeded'
                            ? 'bg-green-100 text-green-800'
                            : 'bg-red-100 text-red-800'
                        }`}
                      >
                        {op.status === 'succeeded' ? 'Succeeded' : op.error_category || 'Failed'}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-right font-mono text-xs">
                      ${Number(op.estimated_cost_usd ?? 0).toFixed(6)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Workspace Role & Plan Infrastructure Status (No Billing Activated) */}
      <section className="rounded-xl border border-gray-200 bg-gray-50 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-gray-950">Workspace &amp; Quota Tier Readiness</h2>
            <p className="mt-0.5 text-xs text-gray-700">
              Active account: <span className="font-semibold">{user.email}</span> · Role:{' '}
              <span className="font-semibold">Owner</span> · Billing:{' '}
              <span className="font-semibold">Not activated</span>
            </p>
          </div>
        </div>
        <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">
          {Object.values(PLAN_CAPABILITY_TIERS).map((tier) => (
            <div key={tier.code} className="rounded-lg border border-gray-200 bg-white p-3.5 text-xs">
              <p className="font-semibold text-gray-950">{tier.name}</p>
              <p className="mt-1 text-gray-700">{tier.description}</p>
              <ul className="mt-2 space-y-0.5 text-gray-600">
                <li>Up to {tier.maxPagesPerDocument} pages/document</li>
                <li>{tier.defaultQuotaPolicy.monthlyMaxOperations.toLocaleString()} monthly AI ops</li>
                <li>
                  {tier.organizationRolesSupported
                    ? 'Organization roles: Owner, Admin, Editor, Viewer'
                    : 'Personal workspace (1 member)'}
                </li>
              </ul>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
