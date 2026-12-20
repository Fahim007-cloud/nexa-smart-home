import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  Activity,
  Battery,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  History,
  LayoutDashboard,
  Lightbulb,
  LogOut,
  MoreHorizontal,
  Settings,
  ShieldCheck,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import { logout } from '../services/authService';
import { haClient } from '../services/homeAssistantService';
import { useAuth } from '../hooks/useAuth';
import { useSystemStatus } from '../hooks/useSystemStatus';
import { usePwa } from '../pwa/pwaContext';
import { PwaInstallButton } from './PwaInstallButton';
import { NexaLogo, cn } from './ui';

interface NavigationItem {
  key: string;
  path: string;
  label: string;
  icon: typeof LayoutDashboard;
}

const navGroups: { label: string; items: NavigationItem[] }[] = [
  {
    label: 'Home',
    items: [{ key: 'overview', path: '/overview', label: 'Overview', icon: LayoutDashboard }],
  },
  {
    label: 'Control',
    items: [
      { key: 'devices', path: '/devices', label: 'Smart Lights', icon: Lightbulb },
      { key: 'sensors', path: '/sensors', label: 'Sensors', icon: Activity },
      { key: 'batteries', path: '/batteries', label: 'Battery Monitor', icon: Battery },
      { key: 'automations', path: '/automations', label: 'Automations', icon: Zap },
    ],
  },
  {
    label: 'Intelligence',
    items: [
      { key: 'assistant', path: '/assistant', label: 'AI Assistant', icon: Sparkles },
      { key: 'activity', path: '/activity', label: 'Activity History', icon: History },
    ],
  },
  {
    label: 'System',
    items: [{ key: 'settings', path: '/settings', label: 'Settings', icon: Settings }],
  },
];

const allItems = navGroups.flatMap((group) => group.items);
const mobilePrimaryKeys = ['overview', 'devices', 'sensors', 'automations'];
const mobilePrimary = allItems.filter((item) => mobilePrimaryKeys.includes(item.key));
const mobileSecondary = allItems.filter((item) => !mobilePrimaryKeys.includes(item.key));

function isItemActive(item: NavigationItem, pathname: string): boolean {
  if (item.key === 'overview') return pathname === '/' || pathname === '/overview';
  if (item.key === 'automations') {
    return pathname === '/automations' || pathname.startsWith('/automations/');
  }
  return pathname === item.path;
}

function getPageMeta(pathname: string): { title: string; subtitle: string } {
  if (pathname === '/' || pathname === '/overview') {
    return { title: 'Dashboard', subtitle: 'Your home at a glance' };
  }
  if (pathname === '/automations/new') {
    return { title: 'New automation', subtitle: 'Build a rule for your home' };
  }
  if (pathname.startsWith('/automations/') && pathname.endsWith('/edit')) {
    return { title: 'Edit automation', subtitle: 'Fine-tune your rule' };
  }
  switch (pathname) {
    case '/devices':
      return { title: 'Smart Lights', subtitle: 'Lighting control' };
    case '/sensors':
      return { title: 'Sensors', subtitle: 'Live sensor & device discovery' };
    case '/batteries':
      return { title: 'Battery Monitor', subtitle: 'Live battery health & alerts' };
    case '/automations':
      return { title: 'Automations', subtitle: 'Rules, schedules & history' };
    case '/assistant':
      return { title: 'AI Assistant', subtitle: 'Conversational home intelligence' };
    case '/activity':
      return { title: 'Activity History', subtitle: 'Every event, accounted for' };
    case '/settings':
      return { title: 'Settings', subtitle: 'Profile, security & connections' };
    default:
      return { title: 'Dashboard', subtitle: 'Your home at a glance' };
  }
}

function readCollapsed(): boolean {
  try {
    return localStorage.getItem('nexa-sidebar-collapsed') === 'true';
  } catch {
    return false;
  }
}

export const Navigation: React.FC<{ children: ReactNode }> = ({ children }) => {
  const { email } = useAuth();
  const location = useLocation();
  const { status } = useSystemStatus(15000);
  const { online } = usePwa();
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [moreOpen, setMoreOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const profileRef = useRef<HTMLDivElement>(null);

  const pageMeta = getPageMeta(location.pathname);

  const backendOnline = Boolean(online && status?.backend?.status === 'connected');
  const ha = status?.ha;
  const homeOnline = Boolean(online && ha?.configured && ha.rest === 'connected' && ha.ws === 'connected');
  const connectionLabel = !online
    ? 'Offline'
    : !status
      ? 'Connecting'
      : !backendOnline
        ? 'Offline'
        : homeOnline
          ? 'Home online'
          : ha?.configured
            ? 'Home limited'
            : 'Backend online';
  const connectionOk = Boolean(online && status && backendOnline);

  useEffect(() => {
    setMoreOpen(false);
    setProfileOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!profileOpen) return;
    const handlePointer = (event: MouseEvent | TouchEvent) => {
      if (profileRef.current && !profileRef.current.contains(event.target as Node)) {
        setProfileOpen(false);
      }
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setProfileOpen(false);
    };
    document.addEventListener('mousedown', handlePointer);
    document.addEventListener('touchstart', handlePointer);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handlePointer);
      document.removeEventListener('touchstart', handlePointer);
      document.removeEventListener('keydown', handleKey);
    };
  }, [profileOpen]);

  useEffect(() => {
    if (!moreOpen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMoreOpen(false);
    };
    window.addEventListener('keydown', handleKey);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', handleKey);
    };
  }, [moreOpen]);

  const toggleCollapsed = () => {
    setCollapsed((current) => {
      const next = !current;
      try {
        localStorage.setItem('nexa-sidebar-collapsed', String(next));
      } catch {
        // preference is best-effort
      }
      return next;
    });
  };

  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    setProfileOpen(false);
    setMoreOpen(false);
    try {
      await logout();
      haClient.disconnectWebSocket();
    } finally {
      setLoggingOut(false);
    }
  };

  const initial = (email?.trim().charAt(0) || 'A').toUpperCase();
  const moreActive = mobileSecondary.some((item) => isItemActive(item, location.pathname));

  return (
    <div className="min-h-[100dvh] bg-nexa-black text-white">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-full focus:bg-nexa-gold focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-nexa-black"
      >
        Skip to content
      </a>

      <aside
        aria-label="Primary navigation"
        className={cn(
          'fixed inset-y-0 left-0 z-40 hidden flex-col border-r border-white/[0.08] bg-[#0c0c0c] px-3 pb-5 pt-[calc(1.25rem+env(safe-area-inset-top))] transition-[width] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] md:flex',
          collapsed ? 'md:w-[84px]' : 'md:w-[84px] lg:w-[272px]',
        )}
      >
        <Link
          to="/overview"
          className={cn(
            'flex min-h-11 items-center justify-center gap-3 rounded-xl px-2 py-1',
            !collapsed && 'lg:justify-start',
          )}
          aria-label="NEXA Smart Home overview"
        >
          <NexaLogo wordmark={false} />
          <span className={cn('hidden min-w-0 leading-none lg:block', collapsed && 'lg:hidden')}>
            <span className="block font-display text-[1.05rem] font-semibold tracking-[0.24em] text-white">
              NEXA
            </span>
            <span className="mt-1.5 block text-[0.54rem] font-semibold uppercase tracking-[0.34em] text-nexa-gold">
              Smart Home
            </span>
          </span>
        </Link>

        <button
          type="button"
          onClick={toggleCollapsed}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          className="absolute -right-3 top-7 z-10 hidden h-7 w-7 items-center justify-center rounded-full border border-white/15 bg-ink-900 text-white/65 shadow-lg transition-colors hover:border-nexa-gold/60 hover:text-nexa-gold lg:flex"
        >
          {collapsed ? (
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
          )}
        </button>

        <nav className="no-scrollbar mt-5 flex-1 overflow-y-auto" aria-label="Main sections">
          {navGroups.map((group) => (
            <div key={group.label} className="mb-1">
              <p
                className={cn(
                  'hidden px-3 pb-2 pt-4 text-[9px] font-semibold uppercase tracking-[0.26em] text-white/25 lg:block',
                  collapsed && 'lg:hidden',
                )}
              >
                {group.label}
              </p>
              <div className="space-y-1">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const active = isItemActive(item, location.pathname);
                  return (
                    <Link
                      key={item.key}
                      to={item.path}
                      title={item.label}
                      aria-current={active ? 'page' : undefined}
                      className={cn(
                        'sidebar-link justify-center',
                        !collapsed && 'lg:justify-start',
                        active && 'sidebar-link-active',
                      )}
                    >
                      <Icon
                        className={cn(
                          'h-[1.15rem] w-[1.15rem] shrink-0 transition-colors',
                          active ? 'text-nexa-gold' : 'text-white/45',
                        )}
                        strokeWidth={1.8}
                        aria-hidden="true"
                      />
                      <span
                        className={cn(
                          'hidden truncate lg:inline',
                          collapsed && 'lg:hidden',
                        )}
                      >
                        {item.label}
                      </span>
                    </Link>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        <div className="mt-4 border-t border-white/[0.07] pt-4">
          <div
            className={cn(
              'surface-dark hidden items-start gap-3 rounded-2xl p-3.5 lg:flex',
              collapsed && 'lg:hidden',
            )}
          >
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-nexa-gold">
              <ShieldCheck className="h-4 w-4" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <p className="text-xs font-semibold text-white">Admin protected</p>
              <p className="mt-1 text-[11px] leading-relaxed text-white/45">
                MFA, secured sessions and audit logging.
              </p>
            </div>
          </div>
          <div
            className={cn(
              'hidden items-center justify-center pt-1 text-[10px] uppercase tracking-[0.22em] text-white/25 lg:flex',
              collapsed && 'lg:hidden',
            )}
          >
            NEXA v1.0
          </div>
        </div>
      </aside>

      <div
        className={cn(
          'min-h-[100dvh] min-w-0 bg-nexa-black transition-[padding] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] md:pl-[84px]',
          !collapsed && 'lg:pl-[272px]',
        )}
      >
        <header className="safe-top sticky top-0 z-30 border-b border-white/[0.08] bg-nexa-black/85 backdrop-blur-xl">
          <div className="flex h-[4.25rem] items-center justify-between gap-3 px-4 sm:px-6 lg:px-8">
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <Link
                to="/overview"
                className="flex h-9 w-9 shrink-0 items-center justify-center md:hidden"
                aria-label="NEXA Smart Home overview"
              >
                <NexaLogo wordmark={false} />
              </Link>
              <div className="min-w-0">
                <h1 className="truncate font-display text-base font-semibold tracking-[-0.02em] text-white sm:text-lg">
                  {pageMeta.title}
                </h1>
                <p className="hidden truncate text-[11px] text-white/40 sm:block">
                  {pageMeta.subtitle}
                </p>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2 sm:gap-3">
              <span
                className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-white/70 sm:px-3"
                title={connectionLabel}
                aria-label={`Connection status: ${connectionLabel}`}
                aria-live="polite"
              >
                <span
                  className={cn(
                    'h-1.5 w-1.5 rounded-full',
                    connectionOk ? 'bg-nexa-gold shadow-[0_0_8px_rgba(212,175,55,0.8)]' : 'bg-white/35',
                  )}
                  aria-hidden="true"
                />
                <span className="hidden sm:inline">{connectionLabel}</span>
              </span>

              <PwaInstallButton />

              <div className="relative" ref={profileRef}>
                <button
                  type="button"
                  onClick={() => setProfileOpen((open) => !open)}
                  aria-haspopup="menu"
                  aria-expanded={profileOpen}
                  aria-label="Open profile menu"
                  className="flex min-h-11 items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] p-1 pr-1 text-white/75 transition-colors hover:border-nexa-gold/50 hover:text-white sm:pr-3"
                >
                  <span className="flex h-9 w-9 items-center justify-center rounded-full bg-nexa-gold font-display text-sm font-semibold text-nexa-black">
                    {initial}
                  </span>
                  <span className="hidden max-w-[11rem] truncate text-xs font-medium lg:inline">
                    {email || 'Administrator'}
                  </span>
                  <ChevronDown
                    className={cn(
                      'hidden h-3.5 w-3.5 transition-transform sm:block',
                      profileOpen && 'rotate-180',
                    )}
                    aria-hidden="true"
                  />
                </button>

                {profileOpen && (
                  <div
                    role="menu"
                    aria-label="Profile menu"
                    className="absolute right-0 top-[calc(100%+0.65rem)] z-50 w-64 origin-top-right animate-scale-in overflow-hidden rounded-2xl border border-white/10 bg-white/[0.05] text-white shadow-[0_30px_80px_-24px_rgba(0,0,0,0.7)]"
                  >
                    <div className="flex items-center gap-3 border-b border-white/10 bg-white/[0.045] px-4 py-3.5">
                      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-nexa-black font-display text-sm font-semibold text-nexa-gold">
                        {initial}
                      </span>
                      <div className="min-w-0">
                        <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/42">
                          Signed in as
                        </p>
                        <p className="truncate text-sm font-semibold text-white">
                          {email || 'Administrator'}
                        </p>
                      </div>
                    </div>
                    <div className="p-1.5">
                      <Link
                        to="/settings"
                        role="menuitem"
                        className="flex min-h-11 items-center gap-2.5 rounded-xl px-3 text-sm font-medium text-white/75 transition-colors hover:bg-nexa-gold/10 hover:text-white"
                      >
                        <ShieldCheck className="h-4 w-4 text-gold-light" aria-hidden="true" />
                        Profile &amp; security
                      </Link>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => void handleLogout()}
                        disabled={loggingOut}
                        className="flex min-h-11 w-full items-center gap-2.5 rounded-xl px-3 text-left text-sm font-medium text-white/75 transition-colors hover:bg-nexa-gold/10 hover:text-white disabled:opacity-50"
                      >
                        <LogOut className="h-4 w-4 text-gold-light" aria-hidden="true" />
                        {loggingOut ? 'Signing out…' : 'Sign out'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </header>

        <main
          id="main-content"
          key={location.pathname}
          className="page-enter mx-auto w-full max-w-[1600px] px-4 pb-[calc(6.75rem+env(safe-area-inset-bottom))] pt-6 sm:px-6 sm:pt-8 md:pb-12 lg:px-8"
        >
          {children}
        </main>
      </div>

      <nav
        aria-label="Mobile navigation"
        className="safe-bottom fixed inset-x-0 bottom-0 z-40 border-t border-white/10 bg-[#0c0c0c]/95 backdrop-blur-xl md:hidden"
      >
        <div className="mx-auto flex max-w-lg items-stretch gap-1 px-2 py-2">
          {mobilePrimary.map((item) => {
            const Icon = item.icon;
            const active = isItemActive(item, location.pathname);
            return (
              <Link
                key={item.key}
                to={item.path}
                aria-current={active ? 'page' : undefined}
                className={cn('bottom-nav-item', active && 'bottom-nav-item-active')}
              >
                <Icon className="h-5 w-5" strokeWidth={1.8} aria-hidden="true" />
                <span className="max-w-full truncate">{item.label === 'Smart Lights' ? 'Lights' : item.label}</span>
              </Link>
            );
          })}
          <button
            type="button"
            onClick={() => setMoreOpen(true)}
            aria-haspopup="dialog"
            aria-expanded={moreOpen}
            className={cn('bottom-nav-item', (moreActive || moreOpen) && 'bottom-nav-item-active')}
          >
            <MoreHorizontal className="h-5 w-5" strokeWidth={1.8} aria-hidden="true" />
            <span>More</span>
          </button>
        </div>
      </nav>

      {moreOpen && (
        <div
          className="fixed inset-0 z-50 md:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="More navigation"
        >
          <button
            type="button"
            aria-label="Close menu"
            onClick={() => setMoreOpen(false)}
            className="absolute inset-0 h-full w-full animate-fade-in cursor-default bg-black/75 backdrop-blur-sm"
          />
          <div className="safe-bottom absolute inset-x-0 bottom-0 mx-auto max-h-[88dvh] w-full max-w-lg animate-fade-up overflow-y-auto rounded-t-[2rem] border-t border-white/10 bg-ink-950 px-5 pb-5 pt-3 shadow-[0_-24px_80px_rgba(0,0,0,0.75)]">
            <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-white/20" aria-hidden="true" />
            <div className="mb-4 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="eyebrow">Navigate</p>
                <p className="mt-2 truncate font-display text-lg font-semibold text-white">
                  {pageMeta.title}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setMoreOpen(false)}
                aria-label="Close menu"
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-white/10 bg-white/5 text-white/70 transition-colors hover:border-nexa-gold/50 hover:text-nexa-gold"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>

            <div className="space-y-1.5">
              {mobileSecondary.map((item) => {
                const Icon = item.icon;
                const active = isItemActive(item, location.pathname);
                return (
                  <Link
                    key={item.key}
                    to={item.path}
                    onClick={() => setMoreOpen(false)}
                    aria-current={active ? 'page' : undefined}
                    className={cn(
                      'flex min-h-[3.25rem] items-center gap-3 rounded-2xl border px-4 text-sm font-medium transition-colors',
                      active
                        ? 'border-nexa-gold/40 bg-nexa-gold/10 text-white'
                        : 'border-white/[0.07] bg-white/[0.03] text-white/70 hover:border-white/15 hover:text-white',
                    )}
                  >
                    <Icon
                      className={cn('h-[1.15rem] w-[1.15rem]', active ? 'text-nexa-gold' : 'text-white/45')}
                      strokeWidth={1.8}
                      aria-hidden="true"
                    />
                    {item.label}
                    <ChevronRight className="ml-auto h-4 w-4 text-white/25" aria-hidden="true" />
                  </Link>
                );
              })}
            </div>

            <div className="mt-5 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-4">
              <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-white/35">
                Signed in as
              </p>
              <p className="mt-1 truncate text-sm font-medium text-white">
                {email || 'Administrator'}
              </p>
              <button
                type="button"
                onClick={() => void handleLogout()}
                disabled={loggingOut}
                className="mt-3 inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-full border border-nexa-gold/40 bg-nexa-gold/10 px-4 text-sm font-semibold text-nexa-gold transition-colors hover:bg-nexa-gold hover:text-nexa-black disabled:opacity-50"
              >
                <LogOut className="h-4 w-4" aria-hidden="true" />
                {loggingOut ? 'Signing out…' : 'Sign out'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
