import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import {
  BookOpen, Boxes, Building2, ChevronLeft, ChevronRight, ExternalLink, KeyRound,
  LayoutDashboard, LogOut, Menu, Plus, Settings as SettingsIcon, SquareTerminal, Users, X,
} from 'lucide-react';
import { useAuth } from '../auth/AuthContext.jsx';

const NAV = [
  { to: '/', label: 'Overview', icon: LayoutDashboard, end: true },
  { to: '/organization', label: 'Organization', icon: Building2 },
  { to: '/team', label: 'Team', icon: Users },
  { to: '/projects/new', label: 'New project', icon: Plus },
  { to: '/vault', label: 'Vault', icon: KeyRound },
  { to: '/commands', label: 'Commands', icon: SquareTerminal },
  { to: '/settings', label: 'AI settings', icon: SettingsIcon },
];

function sectionFor(pathname: string) {
  if (pathname.startsWith('/vault')) return 'Vault';
  if (pathname.startsWith('/commands')) return 'Commands';
  if (pathname.startsWith('/settings')) return 'AI settings';
  if (pathname.startsWith('/projects/new')) return 'New project';
  if (pathname.startsWith('/projects/')) return 'Project workspace';
  if (pathname.startsWith('/team')) return 'Team';
  if (pathname.startsWith('/organization')) return 'Organization';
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

  const navClass = ({ isActive }: { isActive: boolean }) => `group relative flex h-9 items-center gap-3 rounded-lg px-2.5 text-[13px] font-medium transition-colors ${isActive ? 'bg-white/15 text-white shadow-[inset_0_1px_0_rgba(255,255,255,.12)] before:absolute before:-left-3 before:top-1.5 before:bottom-1.5 before:w-[3px] before:rounded-r-full before:bg-lavender-300' : 'text-platinum-200 hover:bg-white/10 hover:text-white'} ${desktopCollapsed ? 'lg:justify-center lg:px-0' : ''}`;

  const sidebar = (
    <>
      <div className="flex h-14 items-center justify-between gap-2 border-b border-white/10 px-4">
        <Link to="/" className="flex min-w-0 items-center gap-2.5">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/15 text-white ring-1 ring-inset ring-white/20"><Boxes size={17} /></span>
          <span className={`min-w-0 ${desktopCollapsed ? 'lg:hidden' : ''}`}>
            <span className="block truncate text-[15px] font-semibold tracking-tight text-white">KubeForge</span>
            <span className="block truncate text-2xs text-platinum-300">Infrastructure studio</span>
          </span>
        </Link>
        <button onClick={() => setMobileOpen(false)} aria-label="Close navigation" className="rounded-md p-1.5 text-platinum-200 hover:bg-white/10 hover:text-white lg:hidden"><X size={17} /></button>
        <button onClick={() => setDesktopCollapsed((v) => !v)} aria-label={desktopCollapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={desktopCollapsed ? 'Expand sidebar' : 'Collapse sidebar'} className={`hidden rounded-md p-1.5 text-platinum-200 hover:bg-white/10 hover:text-white lg:inline-flex ${desktopCollapsed ? 'lg:hidden' : ''}`}>
          <ChevronLeft size={16} />
        </button>
      </div>

      <nav className="mt-4 space-y-0.5 px-3" aria-label="Main">
        <p className={`px-2.5 pb-2 text-2xs font-semibold uppercase tracking-[0.14em] text-platinum-400 ${desktopCollapsed ? 'lg:hidden' : ''}`}>Workspace</p>
        {NAV.map(({ to, label, icon: Icon, end }) => (
          <NavLink key={to} to={to} end={Boolean(end)} className={navClass} title={desktopCollapsed ? label : undefined}>
            <Icon size={16} strokeWidth={1.9} className="shrink-0" />
            <span className={`flex-1 truncate ${desktopCollapsed ? 'lg:hidden' : ''}`}>{label}</span>
          </NavLink>
        ))}
      </nav>

      <div className="mt-auto space-y-3 px-3 pb-4">
        {desktopCollapsed && (
          <button onClick={() => setDesktopCollapsed(false)} aria-label="Expand sidebar" title="Expand sidebar" className="hidden h-9 w-full items-center justify-center rounded-lg text-platinum-200 hover:bg-white/10 hover:text-white lg:flex"><ChevronRight size={16} /></button>
        )}
        <Link to="/docs" target="_blank" rel="noreferrer" className={`flex items-center gap-3 rounded-lg border border-white/10 bg-white/5 px-3 py-2.5 text-[13px] text-platinum-100 transition hover:border-white/20 hover:bg-white/10 hover:text-white ${desktopCollapsed ? 'lg:hidden' : ''}`}>
          <BookOpen size={15} className="shrink-0 text-platinum-300" />
          <span className="min-w-0 flex-1"><span className="block font-medium">Documentation</span><span className="block text-2xs text-platinum-300">Guides and reference</span></span>
          <ExternalLink size={12} className="text-platinum-400" />
        </Link>
      </div>
    </>
  );

  return (
    <div className="min-h-screen bg-neutral-50 lg:flex">
      {mobileOpen && <button aria-label="Close navigation" onClick={() => setMobileOpen(false)} className="fixed inset-0 z-30 bg-mocha-900/50 backdrop-blur-sm lg:hidden" />}

      <aside className={`fixed inset-y-0 left-0 z-40 flex w-60 flex-col bg-gradient-to-b from-mocha-700 via-mocha-800 to-mocha-900 transition-[transform,width] duration-200 lg:sticky lg:top-0 lg:h-screen lg:translate-x-0 ${desktopCollapsed ? 'lg:w-[4.25rem]' : 'lg:w-60'} ${mobileOpen ? 'translate-x-0' : '-translate-x-full'}`}>
        {sidebar}
      </aside>

      <div className="min-w-0 flex-1">
        <header className="sticky top-0 z-20 border-b border-neutral-200 bg-white/80 backdrop-blur-xl backdrop-saturate-150">
          <div className="flex h-14 items-center gap-3 px-4 sm:px-6 lg:px-8">
            <button onClick={() => setMobileOpen(true)} aria-label="Open navigation" className="rounded-md p-1.5 text-neutral-600 hover:bg-neutral-100 lg:hidden"><Menu size={18} /></button>
            <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center gap-2 text-sm">
              <span className="hidden text-neutral-400 sm:inline">KubeForge</span>
              <span className="hidden text-neutral-300 sm:inline">/</span>
              <span className="truncate font-medium text-neutral-900">{section}</span>
            </nav>
            <Link to="/docs" target="_blank" rel="noreferrer" aria-label="Open documentation in a new tab" title="Open documentation in a new tab" className="rounded-md p-2 text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900"><BookOpen size={16} /></Link>
            <Link to="/projects/new" className="kf-btn-primary hidden h-8 px-3 text-[13px] sm:inline-flex"><Plus size={15} /> New project</Link>
            <div className="relative" ref={userRef}>
              <button onClick={() => setUserOpen((v) => !v)} aria-haspopup="menu" aria-expanded={userOpen} aria-label="Account menu" className="flex items-center gap-2 rounded-full p-0.5 pr-0.5 ring-1 ring-transparent transition hover:ring-neutral-200">
                <span className="flex h-7 w-7 items-center justify-center rounded-full bg-lavender-200 text-2xs font-semibold text-mocha-800">{initials}</span>
              </button>
              {userOpen && (
                <div role="menu" className="absolute right-0 mt-2 w-60 rounded-xl border border-neutral-200 bg-white p-1 shadow-overlay">
                  <div className="border-b border-neutral-100 px-3 py-2.5"><p className="truncate text-sm font-medium text-neutral-900">{user?.name}</p><p className="truncate text-xs text-neutral-500">{user?.email}</p></div>
                  <div className="pt-1">
                    <Link role="menuitem" to="/docs" target="_blank" rel="noreferrer" className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm text-neutral-700 hover:bg-neutral-100"><BookOpen size={14} /> Documentation <ExternalLink size={12} className="ml-auto opacity-50" /></Link>
                    <button role="menuitem" onClick={logout} className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm text-neutral-700 hover:bg-neutral-100"><LogOut size={14} /> Sign out</button>
                  </div>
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
