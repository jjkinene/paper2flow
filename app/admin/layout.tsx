import { redirect } from 'next/navigation';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import SignOutButton from '@/components/admin/SignOutButton';
import Link from 'next/link';

export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const supabase = createSupabaseServerClient();
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  if (error || !user) {
    redirect('/login');
  }

  return (
    <div className="min-h-screen bg-gray-50 text-gray-900">
      <nav className="bg-indigo-600 shadow-sm">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
          <div className="flex min-h-14 flex-wrap items-center justify-between gap-2 py-2">
            <Link
              href="/admin"
              className="text-lg font-semibold text-white transition-colors hover:text-indigo-100"
            >
              Paper2Flow
            </Link>
            <div className="flex flex-wrap items-center gap-2 sm:gap-3">
              <Link
                href="/admin"
                className="rounded-md bg-white/15 px-2.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-white/25 focus:outline-none focus-visible:ring-2 focus-visible:ring-white sm:px-3 sm:text-sm"
              >
                Dashboard
              </Link>
              <Link
                href="/admin/usage"
                className="rounded-md bg-white/15 px-2.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-white/25 focus:outline-none focus-visible:ring-2 focus-visible:ring-white sm:px-3 sm:text-sm"
              >
                Usage &amp; Costs
              </Link>
              <Link
                href="/admin/upload"
                className="rounded-md bg-white px-2.5 py-1.5 text-xs font-semibold text-indigo-700 transition-colors hover:bg-indigo-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-white sm:px-3 sm:text-sm"
              >
                + Upload
              </Link>
              <span className="hidden max-w-[180px] truncate text-sm font-medium text-white md:block">
                {user.email}
              </span>
              <SignOutButton />
            </div>
          </div>
        </div>
      </nav>

      <main className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
        {children}
      </main>
    </div>
  );
}
