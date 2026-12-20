import React, { useEffect, useState } from 'react';
import { QrCode, ShieldAlert, ShieldCheck } from 'lucide-react';
import {
  confirmMfaEnrollment,
  disableMfa,
  getMfaStatus,
  startMfaEnrollment,
  type MfaEnrollmentStart,
  type MfaStatus,
} from '../services/authService';
import { Alert, Badge, Button, Card, Skeleton } from './ui';

export const MfaSecurityCard: React.FC = () => {
  const [status, setStatus] = useState<MfaStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [enrollment, setEnrollment] = useState<MfaEnrollmentStart | null>(null);
  const [enrollmentCode, setEnrollmentCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [showDisable, setShowDisable] = useState(false);
  const [disablePassword, setDisablePassword] = useState('');
  const [disableCode, setDisableCode] = useState('');

  useEffect(() => {
    let active = true;
    getMfaStatus()
      .then((next) => {
        if (!active) return;
        setStatus(next);
        setError(null);
      })
      .catch((err: any) => {
        if (!active) return;
        setError(err?.message || 'Unable to load MFA status');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleStartEnrollment = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setRecoveryCodes(null);
    try {
      const started = await startMfaEnrollment();
      setEnrollment(started);
      setEnrollmentCode('');
    } catch (err: any) {
      setError(err?.message || 'Unable to start MFA setup');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmEnrollment = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!/^\d{6}$/.test(enrollmentCode.trim())) {
      setError('Enter the 6-digit code from your authenticator app.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await confirmMfaEnrollment(enrollmentCode);
      setRecoveryCodes(result.recoveryCodes);
      setEnrollment(null);
      setEnrollmentCode('');
      setStatus((current) => ({
        enabled: true,
        recoveryCodesRemaining: result.recoveryCodes.length,
        mfaConfigured: current?.mfaConfigured ?? true,
      }));
    } catch (err: any) {
      setError(err?.message || 'Unable to confirm MFA setup');
      setEnrollmentCode('');
    } finally {
      setBusy(false);
    }
  };

  const handleDisableMfa = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!disablePassword || !disableCode.trim()) {
      setError('Enter your password and a verification or recovery code.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await disableMfa(disablePassword, disableCode);
      setShowDisable(false);
      setDisablePassword('');
      setDisableCode('');
      setRecoveryCodes(null);
      setStatus((current) => ({
        enabled: false,
        recoveryCodesRemaining: 0,
        mfaConfigured: current?.mfaConfigured ?? true,
      }));
    } catch (err: any) {
      setError(err?.message || 'Unable to disable MFA');
      setDisableCode('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 items-start gap-3">
          <span
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-nexa-gold/30 bg-nexa-gold/10 text-gold-light"
            aria-hidden="true"
          >
            <ShieldCheck className="h-5 w-5" strokeWidth={1.8} />
          </span>
          <div className="min-w-0">
            <h3 className="font-display text-lg font-semibold text-white sm:text-xl">
              Two-factor authentication
            </h3>
            <p className="mt-1 max-w-2xl text-sm leading-relaxed text-white/55">
              Protect admin sign-in with an authenticator app and single-use recovery codes.
            </p>
          </div>
        </div>
        {status && (
          <Badge tone={status.enabled ? 'gold' : 'neutral'}>
            <span
              className={`h-1.5 w-1.5 rounded-full ${status.enabled ? 'bg-nexa-gold' : 'bg-white/20'}`}
              aria-hidden="true"
            />
            {status.enabled ? 'Enabled' : 'Not enabled'}
          </Badge>
        )}
      </div>

      {loading && (
        <div className="mt-5 space-y-2.5">
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-11 w-40 rounded-full" />
        </div>
      )}

      {error && (
        <Alert role="alert" className="mt-4">
          {error}
        </Alert>
      )}

      {!loading && recoveryCodes && (
        <div className="surface-gold mt-5 p-4 sm:p-5">
          <div className="flex items-start gap-3">
            <span
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/40 bg-white/[0.07] text-gold-light"
              aria-hidden="true"
            >
              <ShieldAlert className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <h4 className="font-display text-sm font-semibold text-white">
                Save your recovery codes now
              </h4>
              <p className="mt-1 text-xs leading-relaxed text-white/75">
                These codes are shown only once. Each code works once if you lose your authenticator app.
              </p>
            </div>
          </div>
          <div className="mt-3 grid grid-cols-1 gap-2 min-[380px]:grid-cols-2 sm:grid-cols-3">
            {recoveryCodes.map((code) => (
              <code
                key={code}
                className="break-all rounded-xl border border-nexa-gold/35 bg-white/[0.05] px-3 py-2 text-center font-mono text-xs font-semibold tracking-wider text-white"
              >
                {code}
              </code>
            ))}
          </div>
          <Button
            type="button"
            onClick={() => setRecoveryCodes(null)}
            className="mt-4 w-full sm:w-auto"
          >
            I have saved these codes
          </Button>
        </div>
      )}

      {!loading && !recoveryCodes && enrollment && (
        <div className="surface-muted mt-5 p-4 sm:p-5">
          <div className="flex items-start gap-3">
            <span
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/30 bg-white/[0.05] text-gold-light"
              aria-hidden="true"
            >
              <QrCode className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <h4 className="font-display text-sm font-semibold text-white">Scan this QR code</h4>
              <p className="mt-1 text-xs leading-relaxed text-white/55">
                Scan the QR code with your authenticator app, then enter the 6-digit code to confirm.
              </p>
            </div>
          </div>
          <div className="mt-4 flex justify-center">
            <img
              src={enrollment.qrCodeDataUrl}
              alt="MFA setup QR code"
              className="h-44 w-44 rounded-2xl border border-nexa-gold/30 bg-white p-2.5 shadow-premium sm:h-48 sm:w-48"
            />
          </div>
          <form onSubmit={handleConfirmEnrollment} className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end">
            <div className="min-w-0 flex-1">
              <label htmlFor="mfa-enroll-code" className="label">
                Authenticator code
              </label>
              <input
                id="mfa-enroll-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={enrollmentCode}
                onChange={(event) => setEnrollmentCode(event.target.value)}
                placeholder="6-digit code"
                maxLength={6}
                disabled={busy}
                className="input tracking-[0.2em]"
              />
            </div>
            <div className="flex flex-col gap-2 min-[420px]:flex-row">
              <Button type="submit" loading={busy}>
                {busy ? 'Confirming…' : 'Confirm and enable MFA'}
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setEnrollment(null);
                  setEnrollmentCode('');
                  setError(null);
                }}
                disabled={busy}
              >
                Cancel
              </Button>
            </div>
          </form>
        </div>
      )}

      {!loading && !recoveryCodes && !enrollment && status && !status.enabled && (
        <div className="mt-5">
          {!status.mfaConfigured && (
            <Alert className="mb-3">
              MFA is not configured on the server yet. Add MFA_ENCRYPTION_KEY to enable setup.
            </Alert>
          )}
          <Button
            type="button"
            onClick={handleStartEnrollment}
            disabled={busy || !status.mfaConfigured}
            loading={busy}
          >
            {!busy && <ShieldCheck className="h-4 w-4" aria-hidden="true" />}
            {busy ? 'Starting…' : 'Set up MFA'}
          </Button>
        </div>
      )}

      {!loading && !recoveryCodes && !enrollment && status?.enabled && (
        <div className="mt-5">
          <div className="surface-muted flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <p className="text-sm font-medium text-white">MFA is active for admin sign-in.</p>
              <p className="mt-1 text-xs text-white/55">
                Recovery codes remaining:{' '}
                <span className="font-semibold text-white">{status.recoveryCodesRemaining}</span>
              </p>
            </div>
            <span
              className="inline-flex w-fit items-center gap-1.5 rounded-full border border-nexa-gold/35 bg-nexa-gold/10 px-3 py-1 text-[11px] font-semibold text-white/75"
            >
              <ShieldCheck className="h-3.5 w-3.5 text-gold-light" aria-hidden="true" />
              Protected
            </span>
          </div>

          {!showDisable ? (
            <Button
              type="button"
              variant="danger"
              size="sm"
              className="mt-3"
              onClick={() => {
                setShowDisable(true);
                setError(null);
              }}
            >
              <ShieldAlert className="h-4 w-4" aria-hidden="true" />
              Disable MFA
            </Button>
          ) : (
            <form onSubmit={handleDisableMfa} className="surface-gold mt-4 space-y-3 p-4">
              <p className="text-xs leading-relaxed text-white/75">
                Confirm with your password and a current 6-digit authenticator code or one unused recovery code.
              </p>
              <div>
                <label htmlFor="mfa-disable-password" className="label">
                  Password
                </label>
                <input
                  id="mfa-disable-password"
                  type="password"
                  autoComplete="current-password"
                  value={disablePassword}
                  onChange={(event) => setDisablePassword(event.target.value)}
                  disabled={busy}
                  className="input"
                />
              </div>
              <div>
                <label htmlFor="mfa-disable-code" className="label">
                  Authenticator or recovery code
                </label>
                <input
                  id="mfa-disable-code"
                  type="text"
                  inputMode="text"
                  autoComplete="one-time-code"
                  value={disableCode}
                  onChange={(event) => setDisableCode(event.target.value)}
                  placeholder="000000 or XXXX-XXXX-XXXX"
                  disabled={busy}
                  className="input"
                />
              </div>
              <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
                <Button type="submit" variant="danger" loading={busy}>
                  {busy ? 'Disabling…' : 'Confirm disable MFA'}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setShowDisable(false);
                    setDisablePassword('');
                    setDisableCode('');
                    setError(null);
                  }}
                  disabled={busy}
                >
                  Cancel
                </Button>
              </div>
            </form>
          )}
        </div>
      )}
    </Card>
  );
};
