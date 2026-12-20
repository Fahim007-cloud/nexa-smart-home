import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { ArrowRight, RefreshCw, ShieldCheck, WifiOff, X } from 'lucide-react';
import { NexaLogo, buttonStyles } from '../components/ui';
import { PwaContext } from './pwaContext';

const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

export function PwaProvider({ children }: { children: ReactNode }) {
  const [online, setOnline] = useState(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine,
  );
  const [offlineDismissed, setOfflineDismissed] = useState(false);
  const [updateReady, setUpdateReady] = useState(false);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const registrationRef = useRef<ServiceWorkerRegistration | null>(null);
  const waitingWorkerRef = useRef<ServiceWorker | null>(null);
  const updateReloadingRef = useRef(false);

  useEffect(() => {
    const handleOnline = () => {
      setOnline(true);
      setOfflineDismissed(false);
      if (registrationRef.current) {
        void registrationRef.current.update().catch(() => {});
      }
    };
    const handleOffline = () => {
      setOnline(false);
      setOfflineDismissed(false);
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  useEffect(() => {
    if (
      typeof navigator === 'undefined' ||
      !('serviceWorker' in navigator) ||
      !import.meta.env.PROD
    ) {
      return;
    }

    let disposed = false;
    let updateInterval: number | undefined;

    const handleControllerChange = () => {
      if (!updateReloadingRef.current) return;
      updateReloadingRef.current = false;
      window.location.reload();
    };

    const markWaitingWorker = (worker: ServiceWorker | null) => {
      if (!worker || !navigator.serviceWorker.controller) return;
      waitingWorkerRef.current = worker;
      setUpdateDismissed(false);
      setUpdateReady(true);
    };

    const register = async () => {
      try {
        const registration = await navigator.serviceWorker.register('/sw.js', {
          scope: '/',
          updateViaCache: 'none',
        });
        if (disposed) return;

        registrationRef.current = registration;
        if (registration.waiting) markWaitingWorker(registration.waiting);

        registration.addEventListener('updatefound', () => {
          const worker = registration.installing;
          if (!worker) return;

          worker.addEventListener('statechange', () => {
            if (worker.state === 'installed' && navigator.serviceWorker.controller) {
              markWaitingWorker(registration.waiting ?? worker);
            }
          });
        });

        updateInterval = window.setInterval(() => {
          if (navigator.onLine) {
            void registration.update().catch(() => {});
          }
        }, UPDATE_CHECK_INTERVAL_MS);
      } catch {
        // PWA installation is progressive; the core app remains usable without it.
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) {
        void registrationRef.current?.update().catch(() => {});
      }
    };

    navigator.serviceWorker.addEventListener('controllerchange', handleControllerChange);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    void register();

    return () => {
      disposed = true;
      if (updateInterval) window.clearInterval(updateInterval);
      navigator.serviceWorker.removeEventListener('controllerchange', handleControllerChange);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  const applyUpdate = useCallback(() => {
    const worker = waitingWorkerRef.current ?? registrationRef.current?.waiting;
    if (!worker) {
      window.location.reload();
      return;
    }
    updateReloadingRef.current = true;
    setUpdateReady(false);
    worker.postMessage({ type: 'NEXA_SKIP_WAITING' });
  }, []);

  const showOfflineScreen = !online && !offlineDismissed;
  const showOfflineBar = !online && offlineDismissed;

  useEffect(() => {
    if (!showOfflineScreen) return;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const focusTimer = window.setTimeout(() => {
      document.getElementById('pwa-offline-continue')?.focus();
    }, 80);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOfflineDismissed(true);
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        document.getElementById('pwa-offline-continue')?.focus();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [showOfflineScreen]);

  const contextValue = useMemo(
    () => ({ online, updateReady, applyUpdate }),
    [online, updateReady, applyUpdate],
  );

  return (
    <PwaContext.Provider value={contextValue}>
      {children}
      {showOfflineScreen && (
        <OfflineScreen onContinue={() => setOfflineDismissed(true)} />
      )}
      {showOfflineBar && (
        <OfflineBar onDetails={() => setOfflineDismissed(false)} />
      )}
      {updateReady && online && !updateDismissed && (
        <UpdateToast onRefresh={applyUpdate} onDismiss={() => setUpdateDismissed(true)} />
      )}
    </PwaContext.Provider>
  );
}

function OfflineScreen({ onContinue }: { onContinue: () => void }) {
  return (
    <div
      className="fixed inset-0 z-[100] overflow-y-auto bg-nexa-black text-white"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="pwa-offline-title"
      aria-describedby="pwa-offline-description"
    >
      <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
        <div className="login-grid absolute inset-0 opacity-60" />
        <div className="absolute left-1/2 top-1/2 h-[26rem] w-[26rem] -translate-x-1/2 -translate-y-1/2 rounded-full bg-nexa-gold/[0.07] blur-[120px]" />
      </div>

      <div className="safe-top relative mx-auto flex min-h-[100dvh] w-full max-w-5xl flex-col px-4 pb-[calc(1.75rem+env(safe-area-inset-bottom))] sm:px-6">
        <header className="flex items-center justify-between gap-4 py-5">
          <NexaLogo />
          <span className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-3 py-1.5 text-[10px] font-semibold uppercase tracking-[0.16em] text-white/55">
            <WifiOff className="h-3.5 w-3.5 text-nexa-gold" aria-hidden="true" />
            Offline
          </span>
        </header>

        <main className="flex flex-1 items-center justify-center py-6 sm:py-10">
          <section className="w-full max-w-[34rem] rounded-[2rem] border border-white/10 bg-white/[0.035] p-5 shadow-[0_40px_100px_-40px_rgba(0,0,0,0.9)] backdrop-blur-xl sm:p-9">
            <div className="flex items-start gap-4">
              <span
                className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl border border-nexa-gold/30 bg-nexa-gold/10 text-nexa-gold shadow-[0_0_32px_-10px_rgba(212,175,55,0.5)]"
                aria-hidden="true"
              >
                <WifiOff className="h-6 w-6" strokeWidth={1.7} />
              </span>
              <div className="min-w-0">
                <p className="eyebrow">Connection paused</p>
                <h1
                  id="pwa-offline-title"
                  className="mt-3 font-display text-[1.9rem] font-semibold leading-tight tracking-[-0.04em] text-white sm:text-4xl"
                >
                  You’re offline.
                </h1>
              </div>
            </div>

            <p
              id="pwa-offline-description"
              className="mt-5 text-sm leading-relaxed text-white/60 sm:text-[15px]"
            >
              NEXA can’t reach your home right now. Live lights, sensors and automations will become
              available again as soon as your connection returns.
            </p>

            <div className="mt-6 rounded-2xl border border-nexa-gold/20 bg-nexa-gold/[0.06] p-4">
              <div className="flex items-start gap-3">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-nexa-gold" aria-hidden="true" />
                <div>
                  <p className="text-xs font-semibold text-white">Cached interface only</p>
                  <p className="mt-1 text-xs leading-relaxed text-white/50">
                    No live device state is shown while offline. You can still open the cached
                    interface, and NEXA will reconnect automatically.
                  </p>
                </div>
              </div>
            </div>

            <button
              id="pwa-offline-continue"
              type="button"
              onClick={onContinue}
              className={buttonStyles('gold', 'lg', 'mt-6 w-full')}
            >
              Continue to cached interface
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </button>

            <p
              className="mt-4 flex items-center justify-center gap-2 text-center text-[11px] text-white/40"
              role="status"
              aria-live="polite"
            >
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-nexa-gold" aria-hidden="true" />
              Watching for a connection…
            </p>
          </section>
        </main>

        <footer className="flex flex-wrap items-center justify-between gap-2 text-[10px] uppercase tracking-[0.2em] text-white/25">
          <span>NEXA Smart Home</span>
          <span>Cached offline shell</span>
        </footer>
      </div>
    </div>
  );
}

function OfflineBar({ onDetails }: { onDetails: () => void }) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed inset-x-4 bottom-[calc(5.4rem+env(safe-area-inset-bottom))] z-[80] mx-auto flex max-w-md items-center gap-3 rounded-2xl border border-nexa-gold/35 bg-[#151515]/95 p-3 pl-4 text-white shadow-[0_24px_70px_-20px_rgba(0,0,0,0.9)] backdrop-blur-xl sm:bottom-[calc(1.25rem+env(safe-area-inset-bottom))]"
    >
      <WifiOff className="h-4 w-4 shrink-0 text-nexa-gold" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="text-xs font-semibold">Offline — cached interface</p>
        <p className="mt-0.5 text-[11px] leading-snug text-white/50">
          Live controls resume automatically.
        </p>
      </div>
      <button
        type="button"
        onClick={onDetails}
        className="min-h-11 shrink-0 rounded-full px-3 text-xs font-semibold text-nexa-gold transition-colors hover:bg-white/5"
      >
        Details
      </button>
    </div>
  );
}

function UpdateToast({
  onRefresh,
  onDismiss,
}: {
  onRefresh: () => void;
  onDismiss: () => void;
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed inset-x-4 bottom-[calc(5.4rem+env(safe-area-inset-bottom))] z-[90] mx-auto max-w-sm rounded-2xl border border-nexa-gold/35 bg-[#151515] p-4 text-white shadow-[0_24px_70px_-20px_rgba(0,0,0,0.9)] sm:inset-x-auto sm:bottom-[calc(1.25rem+env(safe-area-inset-bottom))] sm:right-6 sm:w-[22rem]"
    >
      <div className="flex items-start gap-3">
        <span
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/30 bg-nexa-gold/10 text-nexa-gold"
          aria-hidden="true"
        >
          <RefreshCw className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="font-display text-sm font-semibold text-white">Update ready</p>
          <p className="mt-1 text-xs leading-relaxed text-white/50">
            A new version of NEXA is available.
          </p>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss update"
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-white/50 transition-colors hover:bg-white/5 hover:text-white"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div className="mt-3 flex gap-2">
        <button
          type="button"
          onClick={onRefresh}
          className={buttonStyles('gold', 'md', 'flex-1')}
        >
          Refresh NEXA
        </button>
        <button
          type="button"
          onClick={onDismiss}
          className={buttonStyles('darkOutline', 'md', 'flex-1')}
        >
          Later
        </button>
      </div>
    </div>
  );
}
