import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import {
  BookOpen, Boxes, Building2, ChevronLeft, ChevronRight, ExternalLink, KeyRound,
  LayoutDashboard, LogOut, Menu, Plus, Settings as SettingsIcon, Users, X,
} from 'lucide-react';
import { useAuth } from '../auth/AuthContext.jsx';

const NAV = [
  { to: '/', label: 'Overview', icon: LayoutDashboard, end: true },
  { to: '/organization', label: 'Organization', icon: Building2 },
  { to: '/team', label: 'Team', icon: Users },
  { to: '/projects/new', label: 'New project', icon: Plus },
  { to: '/vault', label: 'Vault', icon: KeyRound },
  { to: '/settings', label: 'AI settings', icon: SettingsIcon },
];

function sectionFor(pathname: string) {
  if (pathname.startsWith('/vault')) return 'Vault';
  if (pathname.startsWith('/settings')) return 'AI settings';
  if (pathname.startsWith('/projects/new')) return 'New project';
  if (pathname.startsWith('/projects/')) return 'Project workspace';
  return 'Overview';
}

/** Authenticated SaaS shell with a collapsible desktop sidebar and a mobile slide-over. */
export default function AppShell({ children }: { children: ReactNode }) {
  const { user, logout } = useAuth();
  const location = useLocation();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [desktopCollapsed, setDesktopCollapsed] = useState(false);
  const [userOpen, setUserOpen] = useState(false);
  const userRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => { setMobileOpen(false); }, [location.pathname]);
  useEffect(() => {
    const close = (e: MouseEvent) => { if (userRef.current && !userRef.current.contains(e.target as Node)) setUserOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  const initials = (user?.name || '?').split(/\s+/).map((part: string) => part[0]).slice(0, 2).join('').toUpperCase();
  const section = sectionFor(location.pathname);

  const navClass = ({ isActive }: { isActive: boolean }) => `group flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition ${isActive ? 'bg-white/15 text-white shadow-[inset_0_1px_0_rgba(255,255,255,.12)]' : 'text-platinum-200 hover:bg-white/10 hover:text-white'} ${desktopCollapsed ? 'lg:justify-center lg:px-0' : ''}`;

  const sidebar = (
    <>
      <div className="flex items-center justify-between gap-2 px-5 py-5">
        <Link to="/" className="flex min-w-0 items-center gap-2.5">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-white/15 text-white ring-1 ring-inset ring-white/20"><Boxes size={19} /></span>
          <span className={`min-w-0 ${desktopCollapsed ? 'lg:hidden' : ''}`}>
            <span className="block truncate text-base font-semibold tracking-tight text-white">KubeForge</span>
            <span className="block text-[10px] uppercase tracking-[0.18em] text-platinum-300">Infrastructure studio</span>
          </span>
        </Link>
        <button onClick={() => setMobileOpen(false)} aria-label="Close navigation" className="rounded-lg p-1.5 text-platinum-200 hover:bg-white/10 lg:hidden"><X size={18} /></button>
        <button onClick={() => setDesktopCollapsed((v) => !v)} aria-label={desktopCollapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={desktopCollapsed ? 'Expand sidebar' : 'Collapse sidebar'} className="hidden rounded-lg p-1.5 text-platinum-200 hover:bg-white/10 lg:inline-flex">
          {desktopCollapsed ? <ChevronRight size={17} /> : <ChevronLeft size={17} />}
        </button>
      </div>

      <nav className="mt-2 space-y-1 px-3" aria-label="Main">
        <p className={`px-3 pb-1.5 text-[10px] font-semibold uppercase tracking-[0.16em] text-platinum-400 ${desktopCollapsed ? 'lg:hidden' : ''}`}>Workspace</p>
        {NAV.map(({ to, label, icon: Icon, end }) => (
          <NavLink key={to} to={to} end={Boolean(end)} className={navClass} title={desktopCollapsed ? label : undefined}>
            <Icon size={17} className="shrink-0 opacity-90" />
            <span className={`flex-1 ${desktopCollapsed ? 'lg:hidden' : ''}`}>{label}</span>
            {!desktopCollapsed && <ChevronRight size={14} className="opacity-0 transition group-hover:opacity-60" />}
          </NavLink>
        ))}
      </nav>

      <div className="mt-auto px-5 pb-5">
        <p className={`text-[11px] leading-relaxed text-platinum-400 ${desktopCollapsed ? 'lg:hidden' : ''}`}>Infrastructure provisioning, repair and verification in one workspace.</p>
      </div>
    </>
  );

  return (
    <div className="min-h-screen bg-platinum-50 lg:flex">
      {mobileOpen && <button aria-label="Close navigation" onClick={() => setMobileOpen(false)} className="fixed inset-0 z-30 bg-mocha-900/50 lg:hidden" />}

      <aside className={`fixed inset-y-0 left-0 z-40 flex w-64 flex-col bg-gradient-to-b from-mocha-700 via-mocha-800 to-mocha-900 transition-[transform,width] duration-200 lg:sticky lg:top-0 lg:h-screen lg:translate-x-0 ${desktopCollapsed ? 'lg:w-20' : 'lg:w-64'} ${mobileOpen ? 'translate-x-0' : '-translate-x-full'}`}>
        {sidebar}
      </aside>

      <div className="min-w-0 flex-1">
        <header className="sticky top-0 z-20 border-b border-platinum-200 bg-white/85 backdrop-blur-xl">
          <div className="flex h-14 items-center gap-3 px-4 sm:px-6 lg:px-8">
            <button onClick={() => setMobileOpen(true)} aria-label="Open navigation" className="rounded-lg p-1.5 text-platinum-600 hover:bg-platinum-100 lg:hidden"><Menu size={19} /></button>
            <div className="min-w-0 flex-1">
              <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-platinum-400">KubeForge</p>
              <p className="truncate text-sm font-semibold text-mocha-900">{section}</p>
            </div>
            <Link to="/docs" target="_blank" rel="noreferrer" title="Open documentation in a new tab" className="kf-btn-ghost hidden sm:inline-flex"><BookOpen size={14} /> Help &amp; docs <ExternalLink size={12} className="opacity-60" /></Link>
            <Link to="/docs" target="_blank" rel="noreferrer" aria-label="Open documentation in a new tab" title="Open documentation in a new tab" className="rounded-lg p-2 text-platinum-600 hover:bg-platinum-100 sm:hidden"><BookOpen size={16} /></Link>
            <Link to="/projects/new" className="kf-btn-primary hidden sm:inline-flex"><Plus size={15} /> New project</Link>
            <div className="relative" ref={userRef}>
              <button onClick={() => setUserOpen((v) => !v)} aria-haspopup="menu" aria-expanded={userOpen} className="flex items-center gap-2 rounded-full py-1 pl-1 pr-2 hover:bg-platinum-100">
                <span className="flex h-7 w-7 items-center justify-center rounded-full bg-lavender-200 text-xs font-semibold text-mocha-800">{initials}</span>
                <span className="hidden text-sm font-medium text-mocha-800 xl:block">{user?.name?.split(' ')[0]}</span>
              </button>
              {userOpen && (
                <div role="menu" className="absolute right-0 mt-2 w-56 rounded-xl border border-platinum-200 bg-white p-1.5 shadow-soft">
                  <div className="px-3 py-2"><p className="truncate text-sm font-medium text-mocha-900">{user?.name}</p><p className="truncate text-xs text-platinum-500">{user?.email}</p></div>
                  <Link role="menuitem" to="/docs" target="_blank" rel="noreferrer" className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-platinum-800 hover:bg-platinum-100"><BookOpen size={14} /> Documentation <ExternalLink size={12} className="ml-auto opacity-60" /></Link>
                  <button role="menuitem" onClick={logout} className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-platinum-800 hover:bg-platinum-100"><LogOut size={14} /> Sign out</button>
                </div>
              )}
            </div>
          </div>
        </header>

        <main className="min-w-0">{children}</main>
      </div>
    </div>
  );
}
