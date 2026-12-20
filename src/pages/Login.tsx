import React from 'react';
import { Activity, KeyRound, Lightbulb, Lock, Mail, ShieldCheck } from 'lucide-react';
import { clearMfaChallenge, login, verifyMfaCode } from '../services/authService';
import { Alert, Button, NexaLogo } from '../components/ui';

const highlights = [
  { icon: Lightbulb, title: 'Lighting, refined', copy: 'Control every room from one calm surface.' },
  { icon: Activity, title: 'Live awareness', copy: 'Motion and sensor states update in real time.' },
  { icon: ShieldCheck, title: 'Private by design', copy: 'Protected by secure admin authentication.' },
];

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
    <div className="relative min-h-[100dvh] overflow-hidden bg-nexa-black text-white">
      <div className="login-grid pointer-events-none absolute inset-0 opacity-70" aria-hidden="true" />
      <div
        className="pointer-events-none absolute -left-40 top-1/4 h-[34rem] w-[34rem] rounded-full bg-nexa-gold/10 blur-[130px]"
        aria-hidden="true"
      />
      <div
        className="pointer-events-none absolute -right-32 bottom-0 h-[28rem] w-[28rem] rounded-full bg-white/[0.04] blur-[120px]"
        aria-hidden="true"
      />

      <div className="relative mx-auto grid min-h-[100dvh] w-full max-w-[1440px] lg:grid-cols-[1.05fr_0.95fr]">
        <section className="relative hidden flex-col justify-between overflow-hidden px-10 py-10 lg:flex xl:px-16 xl:py-12">
          <NexaLogo />

          <div className="relative z-10 max-w-xl py-10">
            <p className="eyebrow">Private residence intelligence</p>
            <h1 className="mt-5 font-display text-[3.35rem] font-semibold leading-[1.04] tracking-[-0.05em] text-white xl:text-[4rem]">
              Your home, in
              <span className="block text-nexa-gold">perfect command.</span>
            </h1>
            <p className="mt-6 max-w-md text-[15px] leading-relaxed text-white/55">
              A considered smart-home experience for lighting, sensors, automations and energy — engineered to feel effortless.
            </p>

            <div className="mt-10 grid gap-3 sm:grid-cols-3">
              {highlights.map((item) => {
                const Icon = item.icon;
                return (
                  <div
                    key={item.title}
                    className="rounded-2xl border border-white/[0.08] bg-white/[0.035] p-4 backdrop-blur-sm"
                  >
                    <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-nexa-gold">
                      <Icon className="h-4 w-4" strokeWidth={1.8} aria-hidden="true" />
                    </span>
                    <p className="mt-3 font-display text-xs font-semibold text-white">{item.title}</p>
                    <p className="mt-1 text-[11px] leading-relaxed text-white/45">{item.copy}</p>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="relative z-10 flex items-center gap-3 text-[11px] text-white/35">
            <span className="h-px w-10 bg-nexa-gold/50" aria-hidden="true" />
            NEXA Smart Home · Private administrator access
          </div>

          <div
            className="pointer-events-none absolute -right-36 top-1/2 h-[30rem] w-[30rem] -translate-y-1/2 rounded-full border border-nexa-gold/10"
            aria-hidden="true"
          >
            <div className="absolute inset-10 rounded-full border border-nexa-gold/[0.08]" />
            <div className="absolute inset-24 rounded-full border border-white/[0.05]" />
            <div className="absolute left-1/2 top-1/2 h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-nexa-gold/60 shadow-[0_0_28px_rgba(212,175,55,0.6)]" />
          </div>
        </section>

        <section
          className="flex min-h-[100dvh] flex-col items-center justify-center px-4 py-7 sm:px-8 lg:px-10"
          style={{
            paddingTop: 'calc(1.75rem + env(safe-area-inset-top, 0px))',
            paddingBottom: 'calc(1.75rem + env(safe-area-inset-bottom, 0px))',
          }}
        >
          <div className="w-full max-w-[26.5rem]">
            <div className="mb-8 flex flex-col items-center text-center lg:hidden">
              <NexaLogo />
              <p className="eyebrow mt-7">Smart home access</p>
              <h1 className="mt-3 font-display text-[1.85rem] font-semibold leading-tight tracking-[-0.04em] text-white">
                {step === 'mfa' ? 'Verify it’s you.' : 'Welcome home.'}
              </h1>
              <p className="mt-2 text-sm text-white/50">
                {step === 'mfa'
                  ? 'One more step to protect your home.'
                  : 'Sign in to your private NEXA command centre.'}
              </p>
            </div>

            <div className="hidden lg:block">
              <p className="eyebrow">Administrator access</p>
              <h2 className="mt-3 font-display text-[2.15rem] font-semibold leading-tight tracking-[-0.04em] text-white">
                {step === 'mfa' ? 'Verify it’s you.' : 'Welcome back.'}
              </h2>
              <p className="mt-2 text-sm text-white/50">
                {step === 'mfa'
                  ? 'Enter your verification code to continue securely.'
                  : 'Sign in to your private NEXA command centre.'}
              </p>
            </div>

            {step === 'password' ? (
              <form
                onSubmit={handleSubmit}
                className="mt-6 space-y-5 rounded-[2rem] border border-white/10 bg-white/[0.05] p-5 text-white shadow-[0_40px_100px_-36px_rgba(0,0,0,0.85)] sm:p-8"
              >
                <div>
                  <label htmlFor="login-email" className="label">
                    Email
                  </label>
                  <div className="relative">
                    <Mail
                      className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-white/42"
                      aria-hidden="true"
                    />
                    <input
                      id="login-email"
                      type="email"
                      autoComplete="username"
                      value={email}
                      onChange={(event) => setEmail(event.target.value)}
                      placeholder="admin@nexa.local"
                      className="input min-h-[3rem] pl-10"
                      disabled={submitting}
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor="login-password" className="label">
                    Password
                  </label>
                  <div className="relative">
                    <Lock
                      className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-white/42"
                      aria-hidden="true"
                    />
                    <input
                      id="login-password"
                      type="password"
                      autoComplete="current-password"
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      placeholder="Enter your password"
                      className="input min-h-[3rem] pl-10"
                      disabled={submitting}
                    />
                  </div>
                </div>

                {error && (
                  <Alert role="alert">
                    {error}
                  </Alert>
                )}

                <Button type="submit" size="lg" loading={submitting} className="w-full">
                  {!submitting && <ShieldCheck className="h-4 w-4" aria-hidden="true" />}
                  {submitting ? 'Signing in…' : 'Sign in securely'}
                </Button>

                <p className="text-center text-xs leading-relaxed text-white/42">
                  Access is limited to the NEXA administrator account.
                </p>
              </form>
            ) : (
              <form
                onSubmit={handleMfaSubmit}
                className="mt-6 space-y-5 rounded-[2rem] border border-white/10 bg-white/[0.05] p-5 text-white shadow-[0_40px_100px_-36px_rgba(0,0,0,0.85)] sm:p-8"
              >
                <div className="surface-muted flex items-start gap-3 p-3.5">
                  <span
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/30 bg-nexa-gold/10 text-gold-light"
                    aria-hidden="true"
                  >
                    <ShieldCheck className="h-4 w-4" />
                  </span>
                  <p className="text-xs leading-relaxed text-white/65">
                    {useRecoveryCode
                      ? 'Enter one of your saved recovery codes. Each code works only once.'
                      : 'Enter the 6-digit code from your authenticator app.'}
                  </p>
                </div>

                <div>
                  <label htmlFor="login-mfa-code" className="label">
                    {useRecoveryCode ? 'Recovery code' : 'Authentication code'}
                  </label>
                  <div className="relative">
                    <KeyRound
                      className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-white/42"
                      aria-hidden="true"
                    />
                    <input
                      id="login-mfa-code"
                      type="text"
                      inputMode={useRecoveryCode ? 'text' : 'numeric'}
                      autoComplete="one-time-code"
                      value={mfaCode}
                      onChange={(event) => setMfaCode(event.target.value)}
                      placeholder={useRecoveryCode ? 'XXXX-XXXX-XXXX' : '000000'}
                      maxLength={useRecoveryCode ? 32 : 6}
                      className="input min-h-[3rem] pl-10 tracking-[0.18em]"
                      disabled={submitting}
                      autoFocus
                    />
                  </div>
                </div>

                {error && (
                  <Alert role="alert">
                    {error}
                  </Alert>
                )}

                <Button type="submit" size="lg" loading={submitting} className="w-full">
                  {!submitting && <ShieldCheck className="h-4 w-4" aria-hidden="true" />}
                  {submitting ? 'Verifying…' : 'Verify and sign in'}
                </Button>

                <div className="flex flex-col gap-2 text-xs min-[380px]:flex-row min-[380px]:items-center min-[380px]:justify-between">
                  <button
                    type="button"
                    onClick={() => {
                      setUseRecoveryCode((value) => !value);
                      setMfaCode('');
                      setError(null);
                    }}
                    disabled={submitting}
                    className="min-h-10 rounded-full px-2 font-semibold text-white/75 underline decoration-nexa-gold decoration-2 underline-offset-4 transition-colors hover:text-white disabled:opacity-60"
                  >
                    {useRecoveryCode ? 'Use an authenticator code' : 'Use a recovery code'}
                  </button>
                  <button
                    type="button"
                    onClick={handleBackToPassword}
                    disabled={submitting}
                    className="min-h-10 rounded-full px-2 font-medium text-white/42 transition-colors hover:text-white disabled:opacity-60"
                  >
                    Back to sign in
                  </button>
                </div>
              </form>
            )}

            <p className="mt-6 text-center text-[11px] leading-relaxed text-white/35">
              Protected by session security, rate limiting and audit logging.
            </p>
          </div>
        </section>
      </div>
    </div>
  );
};
