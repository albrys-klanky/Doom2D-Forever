// PWA service worker registration, automatic full-site cache refresh on new deploys,
// in-app install prompt (Chromium + iOS Safari guide), and offline connectivity indicator.
import { registerSW } from 'virtual:pwa-register';
import { clearCachedAssets } from '../wasi/idb';
import {
  checkAndRefreshForSiteUpdate,
  purgeAllSiteCaches,
  syncLocalBuildVersion,
} from './siteUpdater';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

export interface PwaUiRefs {
  installBtn: HTMLButtonElement;
  offlineBanner: HTMLElement;
  iosModal: HTMLElement;
  iosModalClose: HTMLButtonElement;
  onNotify: (msg: string) => void;
}

export class PwaController {
  private refs: PwaUiRefs;
  private deferredPrompt: BeforeInstallPromptEvent | null = null;
  private isInstalled = false;
  private isIOS = false;
  private updateCheckInFlight = false;
  private refreshingFromSw = false;

  constructor(refs: PwaUiRefs) {
    this.refs = refs;
    this.detectEnvironment();
    this.bindEvents();
    void this.initUpdates();
    this.registerServiceWorker();
    this.syncInstallButton();
    this.syncOnlineBanner();
  }

  private detectEnvironment(): void {
    const standaloneMedia =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(display-mode: standalone)').matches;
    const iosStandalone =
      (window.navigator as unknown as { standalone?: boolean }).standalone === true;
    this.isInstalled = standaloneMedia || iosStandalone;
    const ua = window.navigator.userAgent.toLowerCase();
    const isIpadOs =
      window.navigator.platform === 'MacIntel' && window.navigator.maxTouchPoints > 1;
    this.isIOS = /iphone|ipad|ipod/.test(ua) || isIpadOs;
  }

  private async initUpdates(): Promise<void> {
    await syncLocalBuildVersion({ clearAssetsCache: clearCachedAssets });
    await this.checkForSiteUpdate();
  }

  private async checkForSiteUpdate(): Promise<void> {
    if (this.updateCheckInFlight) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    this.updateCheckInFlight = true;
    try {
      await checkAndRefreshForSiteUpdate({
        clearAssetsCache: clearCachedAssets,
        onBeforeReload: () => {
          this.refs.onNotify('New version deployed — reloading fresh site...');
        },
      });
    } finally {
      this.updateCheckInFlight = false;
    }
  }

  private async forceReloadFromSw(): Promise<void> {
    if (this.refreshingFromSw) return;
    this.refreshingFromSw = true;
    this.refs.onNotify('New version ready — reloading fresh site...');
    await purgeAllSiteCaches({ clearAssetsCache: clearCachedAssets });
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  }

  private registerServiceWorker(): void {
    if (!('serviceWorker' in navigator)) return;
    const hadController = Boolean(navigator.serviceWorker.controller);
    try {
      registerSW({
        immediate: true,
        onOfflineReady: () => {
          this.refs.onNotify('App is ready for offline use');
        },
        onNeedRefresh: () => {
          if (hadController) {
            void this.forceReloadFromSw();
          }
        },
      });
      if (hadController) {
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          void this.checkForSiteUpdate();
        });
      }
    } catch {
      // Ignore registration failures in unsupported sandboxed contexts
    }
  }

  private bindEvents(): void {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.deferredPrompt = e as BeforeInstallPromptEvent;
      this.syncInstallButton();
    });

    window.addEventListener('appinstalled', () => {
      this.isInstalled = true;
      this.deferredPrompt = null;
      this.syncInstallButton();
      this.refs.onNotify('Doom 2D Forever installed as an app');
    });

    window.addEventListener('online', () => {
      this.syncOnlineBanner();
      this.refs.onNotify('Connection restored');
      void this.checkForSiteUpdate();
    });

    window.addEventListener('offline', () => {
      this.syncOnlineBanner();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        void this.checkForSiteUpdate();
      }
    });

    this.refs.installBtn.addEventListener('click', () => {
      void this.handleInstallClick();
    });

    this.refs.iosModalClose.addEventListener('click', () => {
      this.refs.iosModal.classList.add('hidden');
    });

    this.refs.iosModal.addEventListener('click', (e) => {
      if (e.target === this.refs.iosModal) {
        this.refs.iosModal.classList.add('hidden');
      }
    });
  }

  private async handleInstallClick(): Promise<void> {
    if (this.deferredPrompt) {
      const promptEvent = this.deferredPrompt;
      this.deferredPrompt = null;
      this.syncInstallButton();
      try {
        await promptEvent.prompt();
        const { outcome } = await promptEvent.userChoice;
        if (outcome === 'accepted') {
          this.isInstalled = true;
          this.syncInstallButton();
        }
      } catch {
        // Ignore prompt errors if the browser invalidated the event
      }
      return;
    }

    if (this.isIOS) {
      this.refs.iosModal.classList.remove('hidden');
    }
  }

  private syncInstallButton(): void {
    if (this.isInstalled) {
      this.refs.installBtn.classList.add('hidden');
      return;
    }
    if (this.deferredPrompt || this.isIOS) {
      this.refs.installBtn.classList.remove('hidden');
    } else {
      this.refs.installBtn.classList.add('hidden');
    }
  }

  private syncOnlineBanner(): void {
    const online = typeof navigator !== 'undefined' ? navigator.onLine : true;
    this.refs.offlineBanner.classList.toggle('hidden', online);
  }
}
