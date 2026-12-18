import React from 'react';
import { Lock, Mail, ShieldCheck, Loader2, KeyRound } from 'lucide-react';
import { clearMfaChallenge, login, verifyMfaCode } from '../services/authService';

export const Login: React.FC = () => {
  const [step, setStep] = React.useState<'password' | 'mfa'>('password');
  const [email, setEmail] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [mfaCode, setMfaCode] = React.useState('');
  const [useRecoveryCode, setUseRecoveryCode] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [submitting, setSubmitting] = React.useState(false);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    setError(null);

    if (!email.trim() || !password) {
      setError('Enter your email and password.');
      return;
    }

    setSubmitting(true);
    try {
      const result = await login(email, password);
      if (result.mfaRequired) {
        setMfaCode('');
        setUseRecoveryCode(false);
        setStep('mfa');
      }
    } catch (err: any) {
      setError(err?.message || 'Login failed');
      setPassword('');
    } finally {
      setSubmitting(false);
    }
  };

  const handleMfaSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    setError(null);

    if (!mfaCode.trim()) {
      setError(useRecoveryCode ? 'Enter a recovery code.' : 'Enter the 6-digit code from your authenticator app.');
      return;
    }

    setSubmitting(true);
    try {
      await verifyMfaCode(mfaCode);
    } catch (err: any) {
      const message = err?.message || 'Verification failed';
      setError(message);
      setMfaCode('');
      if (/sign in again/i.test(String(message))) {
        setStep('password');
        setPassword('');
        setUseRecoveryCode(false);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleBackToPassword = () => {
    clearMfaChallenge();
    setStep('password');
    setMfaCode('');
    setUseRecoveryCode(false);
    setError(null);
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-indigo-50 via-white to-purple-50 px-4">
      <div className="w-full max-w-md">
        <div className="flex flex-col items-center mb-6">
          <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-indigo-600 to-purple-600 flex items-center justify-center shadow-lg shadow-indigo-200 mb-3">
            <svg className="w-7 h-7 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" />
            </svg>
          </div>
          <h1 className="text-2xl font-bold text-gray-900">NEXA Smart Home</h1>
          <p className="text-sm text-gray-500 mt-1">{step === 'mfa' ? 'Two-factor verification' : 'Admin sign in'}</p>
        </div>

        {step === 'password' ? (
          <form
            onSubmit={handleSubmit}
            className="bg-white/80 backdrop-blur-xl rounded-3xl border border-white/70 shadow-xl shadow-indigo-100/60 p-6 sm:p-8 space-y-5"
          >
            <div>
              <label htmlFor="login-email" className="block text-sm font-medium text-gray-700 mb-1.5">
                Email
              </label>
              <div className="relative">
                <Mail className="w-4 h-4 text-gray-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  id="login-email"
                  type="email"
                  autoComplete="username"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  placeholder="admin@nexa.local"
                  className="w-full rounded-xl border border-gray-200 bg-white/90 pl-10 pr-3.5 py-2.5 text-sm text-gray-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 transition"
                  disabled={submitting}
                />
              </div>
            </div>

            <div>
              <label htmlFor="login-password" className="block text-sm font-medium text-gray-700 mb-1.5">
                Password
              </label>
              <div className="relative">
                <Lock className="w-4 h-4 text-gray-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  id="login-password"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder="Enter your password"
                  className="w-full rounded-xl border border-gray-200 bg-white/90 pl-10 pr-3.5 py-2.5 text-sm text-gray-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 transition"
                  disabled={submitting}
                />
              </div>
            </div>

            {error && (
              <div
                role="alert"
                className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700"
              >
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-indigo-600 to-purple-600 px-4 py-2.5 text-sm font-semibold text-white shadow-md shadow-indigo-200 hover:from-indigo-700 hover:to-purple-700 disabled:opacity-60 disabled:cursor-not-allowed transition"
            >
              {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShieldCheck className="w-4 h-4" />}
              {submitting ? 'Signing in...' : 'Sign in'}
            </button>

            <p className="text-xs text-gray-400 text-center">
              Access is limited to the NEXA administrator account.
            </p>
          </form>
        ) : (
          <form
            onSubmit={handleMfaSubmit}
            className="bg-white/80 backdrop-blur-xl rounded-3xl border border-white/70 shadow-xl shadow-indigo-100/60 p-6 sm:p-8 space-y-5"
          >
            <div className="text-sm text-gray-600">
              {useRecoveryCode
                ? 'Enter one of your saved recovery codes. Each code works only once.'
                : 'Enter the 6-digit code from your authenticator app.'}
            </div>

            <div>
              <label htmlFor="login-mfa-code" className="block text-sm font-medium text-gray-700 mb-1.5">
                {useRecoveryCode ? 'Recovery code' : 'Authentication code'}
              </label>
              <div className="relative">
                <KeyRound className="w-4 h-4 text-gray-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  id="login-mfa-code"
                  type="text"
                  inputMode={useRecoveryCode ? 'text' : 'numeric'}
                  autoComplete="one-time-code"
                  value={mfaCode}
                  onChange={(event) => setMfaCode(event.target.value)}
                  placeholder={useRecoveryCode ? 'XXXX-XXXX-XXXX' : '000000'}
                  maxLength={useRecoveryCode ? 32 : 6}
                  className="w-full rounded-xl border border-gray-200 bg-white/90 pl-10 pr-3.5 py-2.5 text-sm text-gray-900 tracking-widest outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 transition"
                  disabled={submitting}
                  autoFocus
                />
              </div>
            </div>

            {error && (
              <div
                role="alert"
                className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700"
              >
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-indigo-600 to-purple-600 px-4 py-2.5 text-sm font-semibold text-white shadow-md shadow-indigo-200 hover:from-indigo-700 hover:to-purple-700 disabled:opacity-60 disabled:cursor-not-allowed transition"
            >
              {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShieldCheck className="w-4 h-4" />}
              {submitting ? 'Verifying...' : 'Verify and sign in'}
            </button>

            <div className="flex items-center justify-between gap-3 text-xs">
              <button
                type="button"
                onClick={() => {
                  setUseRecoveryCode((value) => !value);
                  setMfaCode('');
                  setError(null);
                }}
                disabled={submitting}
                className="font-medium text-indigo-600 hover:text-indigo-700 disabled:opacity-60"
              >
                {useRecoveryCode ? 'Use an authenticator code' : 'Use a recovery code'}
              </button>
              <button
                type="button"
                onClick={handleBackToPassword}
                disabled={submitting}
                className="font-medium text-gray-500 hover:text-gray-700 disabled:opacity-60"
              >
                Back to sign in
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
