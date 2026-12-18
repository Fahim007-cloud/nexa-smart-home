import React, { useEffect, useState } from 'react';
import {
  confirmMfaEnrollment,
  disableMfa,
  getMfaStatus,
  startMfaEnrollment,
  type MfaEnrollmentStart,
  type MfaStatus,
} from '../services/authService';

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
    <div className="bg-white/80 backdrop-blur-sm rounded-2xl p-6 mb-8 border border-gray-100">
      <div className="flex flex-wrap items-start justify-between gap-3 mb-2">
        <div>
          <h3 className="text-lg font-medium text-gray-900">Two-Factor Authentication (MFA)</h3>
          <p className="text-sm text-gray-500">
            Protect admin sign-in with an authenticator app and single-use recovery codes.
          </p>
        </div>
        {status && (
          <span
            className={`inline-flex items-center rounded-full px-3 py-1 text-xs font-medium ${
              status.enabled ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-600'
            }`}
          >
            {status.enabled ? 'Enabled' : 'Not enabled'}
          </span>
        )}
      </div>

      {loading && <p className="text-sm text-gray-500 mt-4">Loading MFA status...</p>}

      {error && (
        <div role="alert" className="mt-4 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700">
          {error}
        </div>
      )}

      {!loading && recoveryCodes && (
        <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-4">
          <h4 className="text-sm font-semibold text-amber-900">Save your recovery codes now</h4>
          <p className="text-xs text-amber-800 mt-1">
            These codes are shown only once. Each code works once if you lose your authenticator app.
          </p>
          <div className="mt-3 grid grid-cols-2 sm:grid-cols-3 gap-2">
            {recoveryCodes.map((code) => (
              <code key={code} className="rounded-lg bg-white/80 px-2 py-1.5 text-xs font-mono text-gray-800 border border-amber-200">
                {code}
              </code>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setRecoveryCodes(null)}
            className="mt-4 rounded-lg bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-500"
          >
            I have saved these codes
          </button>
        </div>
      )}

      {!loading && !recoveryCodes && enrollment && (
        <div className="mt-4 rounded-xl border border-indigo-100 bg-indigo-50/50 p-4">
          <h4 className="text-sm font-semibold text-gray-900">Scan this QR code</h4>
          <p className="text-xs text-gray-600 mt-1">
            Scan the QR code with your authenticator app, then enter the 6-digit code to confirm.
          </p>
          <div className="mt-3 flex justify-center">
            <img
              src={enrollment.qrCodeDataUrl}
              alt="MFA setup QR code"
              className="h-48 w-48 rounded-xl border border-indigo-100 bg-white p-2"
            />
          </div>
          <form onSubmit={handleConfirmEnrollment} className="mt-4 flex flex-col sm:flex-row gap-3">
            <label htmlFor="mfa-enroll-code" className="sr-only">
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
              className="flex-1 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100"
            />
            <button
              type="submit"
              disabled={busy}
              className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-60"
            >
              {busy ? 'Confirming...' : 'Confirm and enable MFA'}
            </button>
            <button
              type="button"
              onClick={() => {
                setEnrollment(null);
                setEnrollmentCode('');
                setError(null);
              }}
              disabled={busy}
              className="rounded-lg border border-gray-200 bg-white px-4 py-2 text-sm font-medium text-gray-600 hover:text-gray-800 disabled:opacity-60"
            >
              Cancel
            </button>
          </form>
        </div>
      )}

      {!loading && !recoveryCodes && !enrollment && status && !status.enabled && (
        <div className="mt-4">
          {!status.mfaConfigured && (
            <p className="text-sm text-amber-700 mb-3">
              MFA is not configured on the server yet. Add MFA_ENCRYPTION_KEY to enable setup.
            </p>
          )}
          <button
            type="button"
            onClick={handleStartEnrollment}
            disabled={busy || !status.mfaConfigured}
            className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-60"
          >
            {busy ? 'Starting...' : 'Set up MFA'}
          </button>
        </div>
      )}

      {!loading && !recoveryCodes && !enrollment && status?.enabled && (
        <div className="mt-4">
          <p className="text-sm text-gray-600">
            MFA is active for admin sign-in. Recovery codes remaining:{' '}
            <span className="font-medium text-gray-900">{status.recoveryCodesRemaining}</span>
          </p>

          {!showDisable ? (
            <button
              type="button"
              onClick={() => {
                setShowDisable(true);
                setError(null);
              }}
              className="mt-3 rounded-lg border border-red-200 bg-white px-4 py-2 text-sm font-medium text-red-600 hover:bg-red-50"
            >
              Disable MFA
            </button>
          ) : (
            <form onSubmit={handleDisableMfa} className="mt-4 space-y-3 rounded-xl border border-red-100 bg-red-50/40 p-4">
              <p className="text-xs text-gray-600">
                Confirm with your password and a current 6-digit authenticator code or one unused recovery code.
              </p>
              <div>
                <label htmlFor="mfa-disable-password" className="block text-xs font-medium text-gray-600 mb-1">
                  Password
                </label>
                <input
                  id="mfa-disable-password"
                  type="password"
                  autoComplete="current-password"
                  value={disablePassword}
                  onChange={(event) => setDisablePassword(event.target.value)}
                  disabled={busy}
                  className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100"
                />
              </div>
              <div>
                <label htmlFor="mfa-disable-code" className="block text-xs font-medium text-gray-600 mb-1">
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
                  className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100"
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="submit"
                  disabled={busy}
                  className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-500 disabled:opacity-60"
                >
                  {busy ? 'Disabling...' : 'Confirm disable MFA'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowDisable(false);
                    setDisablePassword('');
                    setDisableCode('');
                    setError(null);
                  }}
                  disabled={busy}
                  className="rounded-lg border border-gray-200 bg-white px-4 py-2 text-sm font-medium text-gray-600 hover:text-gray-800 disabled:opacity-60"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
};
