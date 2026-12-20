import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CheckCircle2,
  Download,
  MoreVertical,
  Plus,
  Share,
  Smartphone,
  X,
} from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  cn,
} from './ui';
import { promptPwaInstall, useInstallState } from '../pwa/installPrompt';

interface InstallStep {
  icon: typeof Share;
  title: string;
  body: string;
}

const iosSteps: InstallStep[] = [
  {
    icon: Smartphone,
    title: 'Open this page in Safari',
    body: 'Home screen installation on iPhone and iPad is handled by Safari.',
  },
  {
    icon: Share,
    title: 'Tap the Share button',
    body: 'It’s in the browser toolbar, or in the menu if you’re using a compact layout.',
  },
  {
    icon: Plus,
    title: 'Choose Add to Home Screen',
    body: 'Scroll the share sheet if needed, select Add to Home Screen, then tap Add.',
  },
];

const browserSteps: InstallStep[] = [
  {
    icon: MoreVertical,
    title: 'Open your browser menu',
    body: 'Look for the three-dot or menu button in the browser toolbar.',
  },
  {
    icon: Download,
    title: 'Choose Install app',
    body: 'Some browsers label this Add to Home screen or Install NEXA.',
  },
  {
    icon: Smartphone,
    title: 'Confirm the install',
    body: 'NEXA will appear on your home screen, dock or app launcher.',
  },
];

function InstallGuideDialog({
  open,
  onClose,
  isIos,
}: {
  open: boolean;
  onClose: () => void;
  isIos: boolean;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const focusTimer = window.setTimeout(() => closeRef.current?.focus(), 60);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;

      const focusable = panelRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
      );
      if (!focusable || focusable.length === 0) return;

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  const steps = isIos ? iosSteps : browserSteps;

  return createPortal(
    <div className="fixed inset-0 z-[120] flex items-end justify-center sm:items-center sm:px-6">
      <button
        type="button"
        tabIndex={-1}
        aria-hidden="true"
        onClick={onClose}
        className="absolute inset-0 h-full w-full animate-fade-in cursor-default bg-black/75 backdrop-blur-sm"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="pwa-install-guide-title"
        aria-describedby="pwa-install-guide-description"
        className="relative z-10 max-h-[88dvh] w-full max-w-md animate-fade-up overflow-y-auto rounded-t-[2rem] border border-white/10 bg-[#111111] px-5 pb-[calc(1.4rem+env(safe-area-inset-bottom))] pt-3 text-white shadow-[0_-24px_80px_rgba(0,0,0,0.75)] sm:animate-scale-in sm:rounded-[1.75rem] sm:pb-6 sm:pt-5"
      >
        <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-white/20 sm:hidden" aria-hidden="true" />

        <div className="flex items-start justify-between gap-4">
          <div className="flex min-w-0 items-start gap-3">
            <span
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/30 bg-nexa-gold/10 text-nexa-gold"
              aria-hidden="true"
            >
              <Download className="h-[1.15rem] w-[1.15rem]" />
            </span>
            <div className="min-w-0">
              <p className="eyebrow">Install app</p>
              <h2
                id="pwa-install-guide-title"
                className="mt-2 font-display text-xl font-semibold leading-tight tracking-[-0.03em] text-white sm:text-2xl"
              >
                Add NEXA to your device
              </h2>
            </div>
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="Close install instructions"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-white/10 bg-white/[0.04] text-white/70 transition-colors hover:border-nexa-gold/50 hover:text-nexa-gold"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <p
          id="pwa-install-guide-description"
          className="mt-4 text-sm leading-relaxed text-white/55"
        >
          Keep NEXA one tap away. Installation adds an app icon and a full-screen window; live home
          controls still need an internet connection.
        </p>

        <ol className="mt-5 space-y-2.5">
          {steps.map((step, index) => {
            const Icon = step.icon;
            return (
              <li
                key={step.title}
                className="flex items-start gap-3 rounded-2xl border border-white/[0.07] bg-white/[0.03] p-3.5"
              >
                <span
                  className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-nexa-gold/10 text-nexa-gold"
                  aria-hidden="true"
                >
                  <Icon className="h-[1.1rem] w-[1.1rem]" />
                  <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-nexa-gold px-1 text-[9px] font-bold leading-none text-nexa-black">
                    {index + 1}
                  </span>
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-white">{step.title}</p>
                  <p className="mt-1 text-xs leading-relaxed text-white/50">{step.body}</p>
                </div>
              </li>
            );
          })}
        </ol>

        <p className="mt-4 rounded-xl border border-nexa-gold/20 bg-nexa-gold/[0.06] px-3.5 py-3 text-[11px] leading-relaxed text-white/55">
          NEXA never interrupts with install pop-ups. You can reopen these instructions from
          Settings at any time.
        </p>

        <Button type="button" onClick={onClose} className="mt-4 w-full">
          Got it
        </Button>
      </div>
    </div>,
    document.body,
  );
}

export function PwaInstallButton({ className = '' }: { className?: string }) {
  const install = useInstallState();
  const [guideOpen, setGuideOpen] = useState(false);
  const [promptPending, setPromptPending] = useState(false);
  const closeGuide = useCallback(() => setGuideOpen(false), []);

  const handleInstall = async () => {
    if (!install.canInstall) {
      setGuideOpen(true);
      return;
    }
    setPromptPending(true);
    try {
      const outcome = await promptPwaInstall();
      if (outcome === 'unavailable') setGuideOpen(true);
    } finally {
      setPromptPending(false);
    }
  };

  if (install.isInstalled) return null;
  const showButton = install.canInstall || install.isIos || promptPending;

  return (
    <>
      {showButton && (
        <button
          type="button"
          onClick={() => void handleInstall()}
          disabled={promptPending}
          aria-busy={promptPending || undefined}
          aria-label="Install NEXA app"
          title="Install NEXA app"
          className={cn(
            'flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-white/10 bg-white/[0.04] text-white/75 transition-colors hover:border-nexa-gold/50 hover:text-nexa-gold disabled:opacity-60',
            className,
          )}
        >
          <Download className="h-4 w-4" strokeWidth={1.8} aria-hidden="true" />
        </button>
      )}
      <InstallGuideDialog open={guideOpen} onClose={closeGuide} isIos={install.isIos} />
    </>
  );
}

export function PwaInstallCard() {
  const install = useInstallState();
  const [guideOpen, setGuideOpen] = useState(false);
  const [promptPending, setPromptPending] = useState(false);
  const closeGuide = useCallback(() => setGuideOpen(false), []);

  const handleInstall = async () => {
    if (!install.canInstall) {
      setGuideOpen(true);
      return;
    }
    setPromptPending(true);
    try {
      const outcome = await promptPwaInstall();
      if (outcome === 'unavailable') setGuideOpen(true);
    } finally {
      setPromptPending(false);
    }
  };

  const installed = install.isInstalled;

  return (
    <>
      <Card className="min-w-0 p-5 sm:p-6">
        <div className="flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-start gap-4">
            <span
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
              aria-hidden="true"
            >
              {installed ? (
                <CheckCircle2 className="h-[1.15rem] w-[1.15rem]" />
              ) : (
                <Download className="h-[1.15rem] w-[1.15rem]" />
              )}
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="font-display text-base font-semibold text-white sm:text-lg">
                  NEXA app
                </h3>
                <Badge tone={installed ? 'gold' : 'neutral'}>
                  {installed ? 'Installed' : 'Install app'}
                </Badge>
              </div>
              <p className="mt-1.5 max-w-2xl text-xs leading-relaxed text-white/55 sm:text-[13px]">
                {installed
                  ? 'NEXA is installed on this device. Launch it from your home screen or app launcher for a full-screen experience.'
                  : 'Install NEXA for a full-screen window, home-screen launch and an offline-ready interface. Live home controls still need an internet connection.'}
              </p>
            </div>
          </div>

          {!installed && (
            <Button
              type="button"
              onClick={() => void handleInstall()}
              disabled={promptPending}
              aria-busy={promptPending || undefined}
              className="w-full shrink-0 sm:w-auto"
            >
              <Download className="h-4 w-4" aria-hidden="true" />
              Install NEXA
            </Button>
          )}
        </div>
      </Card>
      <InstallGuideDialog open={guideOpen} onClose={closeGuide} isIos={install.isIos} />
    </>
  );
}
