import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { currentSubscription } from '../lib/notifications';
import { isInstalled, isIosSafari, platform, pushSupported, useInstallOffer } from '../lib/pwa';

const KEY = 'hub.prompt.dismissed';
const AGAIN_AFTER = 21 * 86_400_000;
const dismissedAt = (what: string) => {
  try {
    return Number(JSON.parse(localStorage.getItem(KEY) ?? '{}')[what] ?? 0);
  } catch {
    return 0;
  }
};
const dismiss = (what: string) => {
  try {
    const all = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    localStorage.setItem(KEY, JSON.stringify({ ...all, [what]: Date.now() }));
  } catch {
    // Not remembered in a private window; it just shows again.
  }
};

/**
 * A slim banner that invites people to install Hub on their phone, then to turn on notifications.
 * Dismissed banners come back after three weeks. Full instructions are in Settings → App & notifications.
 */
export function InstallBanner() {
  const offer = useInstallOffer();
  const [step, setStep] = useState<'install' | 'notify' | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      const recent = (w: string) => Date.now() - dismissedAt(w) < AGAIN_AFTER;
      const phone = platform() !== 'desktop';
      if (!isInstalled() && (phone || offer.canPrompt) && !recent('install')) return alive && setStep('install');
      // Installed (or on a computer): invite them to turn on notifications if they haven't.
      if (pushSupported() && Notification.permission === 'default' && (isInstalled() || platform() !== 'ios') && !recent('notify')) {
        const sub = await currentSubscription().catch(() => null);
        if (alive && !sub) setStep('notify');
        return;
      }
      if (alive) setStep(null);
    })();
    return () => {
      alive = false;
    };
  }, [offer.canPrompt]);

  if (!step) return null;
  const close = () => {
    dismiss(step);
    setStep(null);
  };

  return (
    <div className="install-banner" role="region" aria-label={step === 'install' ? 'Install Hub' : 'Notifications'}>
      <img src="/icon-192.png" alt="" width="36" height="36" />
      <div className="ib-text">
        {step === 'install' ? (
          <>
            <strong>Install Hub on this {platform() === 'desktop' ? 'computer' : 'phone'}</strong>
            <span>
              {offer.canPrompt
                ? 'It opens like an app, from your home screen, and can send you your daily summary.'
                : platform() === 'ios'
                  ? isIosSafari()
                    ? 'Tap the Share button, then “Add to Home Screen”. Then open Hub from your home screen.'
                    : 'Open Hub in Safari to install it: Share, then “Add to Home Screen”.'
                  : 'In your browser’s menu (⋮), choose “Install app” or “Add to Home screen”.'}
            </span>
          </>
        ) : (
          <>
            <strong>Get your daily summary as a notification</strong>
            <span>“How you did today” each evening and a weekly summary. You choose which ones.</span>
          </>
        )}
      </div>
      <div className="ib-actions">
        {step === 'install' && offer.canPrompt ? (
          <button type="button" className="btn small primary" onClick={() => offer.prompt().then((ok) => ok && setStep(null))}>
            Install
          </button>
        ) : (
          <Link to="/settings#notifications" className="btn small primary" onClick={() => setStep(null)}>
            {step === 'install' ? 'How' : 'Turn on'}
          </Link>
        )}
        <button type="button" className="icon-btn" aria-label="Not now" onClick={close}>
          ×
        </button>
      </div>
    </div>
  );
}
