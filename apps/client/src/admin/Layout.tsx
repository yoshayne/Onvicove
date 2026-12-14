import { useState } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { UserButton } from '@clerk/clerk-react';
import { useQuery } from '@tanstack/react-query';
import { useApi } from '../lib/api';
import { LayoutDashboard, Building2, Receipt, ScrollText, Menu, X, Settings as SettingsIcon, Tag, Globe, Filter, PartyPopper, Megaphone, DatabaseBackup, ShieldAlert } from 'lucide-react';

const navItems = [
  { to: '/admin', label: 'Overview', icon: LayoutDashboard, end: true },
  { to: '/admin/tenants', label: 'Tenants', icon: Building2 },
  { to: '/admin/domain-requests', label: 'Domain Requests', icon: Globe },
  { to: '/admin/transactions', label: 'Transactions', icon: Receipt },
  { to: '/admin/disputes', label: 'Disputes', icon: ShieldAlert },
  { to: '/admin/funnel', label: 'Setup funnel', icon: Filter },
  { to: '/admin/audit-log', label: 'Audit Log', icon: ScrollText },
  { to: '/admin/coupons', label: 'Coupons', icon: Tag },
  { to: '/admin/announcements', label: 'Announcements', icon: Megaphone },
  { to: '/admin/backups', label: 'Backups', icon: DatabaseBackup },
  { to: '/admin/milestone-preview', label: 'Flyer preview', icon: PartyPopper },
  { to: '/admin/settings', label: 'Settings', icon: SettingsIcon },
];

export default function AdminLayout() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const api = useApi();
  // Open disputes show as a red count on the menu so a new one is hard to miss
  const disputes = useQuery({
    queryKey: ['admin', 'disputes'],
    queryFn: () => api.get<{ disputes: { status: string }[] }>('/admin/disputes'),
    refetchInterval: 60_000,
    retry: false,
  });
  const openDisputes = (disputes.data?.disputes ?? []).filter((d) => !['won', 'lost', 'warning_closed'].includes(d.status)).length;

  return (
    <div className="flex min-h-screen bg-slate-50">
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/40 lg:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      <aside
        className={`fixed inset-y-0 left-0 z-40 w-64 transform overflow-y-auto bg-slate-950 text-slate-100 transition-transform lg:static lg:translate-x-0 ${
          sidebarOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="flex items-center justify-between px-4 py-5">
          <span className="text-lg font-bold tracking-tight">Shop Suite Direct Admin</span>
          <button
            className="rounded p-1 hover:bg-slate-800 lg:hidden"
            onClick={() => setSidebarOpen(false)}
            aria-label="Close sidebar"
          >
            <X size={20} />
          </button>
        </div>
        <nav className="flex flex-col gap-1 px-2 pb-6">
          {navItems.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              onClick={() => setSidebarOpen(false)}
              className={({ isActive }) =>
                `flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                  isActive
                    ? 'bg-slate-800 text-white'
                    : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                }`
              }
            >
              <item.icon size={18} />
              {item.label}
              {item.to === '/admin/disputes' && openDisputes > 0 && (
                <span className="ml-auto rounded-full bg-red-500 px-2 py-0.5 text-[11px] font-bold text-white">{openDisputes}</span>
              )}
            </NavLink>
          ))}
        </nav>
      </aside>

      <div className="flex min-h-screen flex-1 flex-col">
        <header className="sticky top-0 z-20 flex items-center justify-between border-b border-slate-200 bg-white px-4 py-3">
          <div className="flex items-center gap-3">
            <button
              className="rounded p-1 text-slate-700 hover:bg-slate-100 lg:hidden"
              onClick={() => setSidebarOpen(true)}
              aria-label="Open sidebar"
            >
              <Menu size={22} />
            </button>
            <div className="text-sm font-semibold text-slate-900">Platform Admin</div>
          </div>
          <UserButton afterSignOutUrl="/" />
        </header>
        <main className="flex-1 p-4 lg:p-6">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
