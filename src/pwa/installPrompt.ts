import { useSyncExternalStore } from 'react';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

export interface InstallState {
  canInstall: boolean;
  isInstalled: boolean;
  isIos: boolean;
}

function isStandalone(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  const media = window.matchMedia('(display-mode: standalone)');
  const minimalUi = window.matchMedia('(display-mode: minimal-ui)');
  const iosStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return media.matches || minimalUi.matches || iosStandalone;
}

function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const userAgent = navigator.userAgent || '';
  const iosName = /iPad|iPhone|iPod/.test(userAgent);
  const ipadDesktopMode = navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
  return iosName || ipadDesktopMode;
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
let initialized = false;
let installedEventObserved = false;
let installedRelatedApp = false;
let snapshot: InstallState = {
  canInstall: false,
  isInstalled: isStandalone(),
  isIos: isIosDevice(),
};
const listeners = new Set<() => void>();

function updateSnapshot(): void {
  snapshot = {
    canInstall: deferredPrompt !== null,
    isInstalled: isStandalone() || installedEventObserved || installedRelatedApp,
    isIos: isIosDevice(),
  };
  listeners.forEach((listener) => listener());
}

export function initPwaInstallCapture(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    updateSnapshot();
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    installedEventObserved = true;
    updateSnapshot();
  });

  ['(display-mode: standalone)', '(display-mode: minimal-ui)'].forEach((query) => {
    const displayMode = window.matchMedia(query);
    if (typeof displayMode.addEventListener === 'function') {
      displayMode.addEventListener('change', updateSnapshot);
    }
  });

  const maybeNavigator = navigator as unknown as {
    getInstalledRelatedApps?: () => Promise<unknown[]>;
  };
  if (typeof maybeNavigator.getInstalledRelatedApps === 'function') {
    void maybeNavigator
      .getInstalledRelatedApps()
      .then((apps) => {
        if (apps.length > 0) {
          installedRelatedApp = true;
          updateSnapshot();
        }
      })
      .catch(() => {});
  }
}

export async function promptPwaInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  const promptEvent = deferredPrompt;
  if (!promptEvent) return 'unavailable';

  deferredPrompt = null;
  updateSnapshot();

  try {
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    return choice.outcome;
  } catch {
    return 'unavailable';
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): InstallState {
  return snapshot;
}

export function useInstallState(): InstallState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
