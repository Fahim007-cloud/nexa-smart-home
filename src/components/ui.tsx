import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';

export function cn(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

export type ButtonVariant =
  | 'gold'
  | 'dark'
  | 'outline'
  | 'ghost'
  | 'quiet'
  | 'danger'
  | 'darkOutline';

export type ButtonSize = 'sm' | 'md' | 'lg' | 'icon';

const baseButton =
  'inline-flex items-center justify-center gap-2 rounded-full font-semibold tracking-[-0.01em] transition-all duration-300 disabled:cursor-not-allowed disabled:opacity-45 active:scale-[0.98] whitespace-nowrap';

const buttonSizes: Record<ButtonSize, string> = {
  sm: 'min-h-[2.65rem] px-3.5 text-xs',
  md: 'min-h-11 px-5 text-sm',
  lg: 'min-h-12 px-6 text-sm',
  icon: 'h-11 w-11 p-0',
};

const buttonVariants: Record<ButtonVariant, string> = {
  gold: 'bg-nexa-gold text-nexa-black shadow-gold-glow hover:bg-gold-light',
  dark: 'border border-white/10 bg-nexa-black text-white hover:bg-ink-800',
  outline:
    'border border-white/15 bg-white/5 text-white hover:border-nexa-gold/60 hover:bg-nexa-gold/10',
  ghost: 'text-white/65 hover:bg-white/[0.06] hover:text-white',
  quiet: 'bg-white/[0.06] text-white/85 hover:bg-white/10 hover:text-white',
  danger:
    'border border-nexa-gold/50 bg-nexa-gold/10 text-white hover:bg-nexa-gold/15',
  darkOutline:
    'border border-white/15 bg-white/5 text-white hover:border-nexa-gold/60 hover:bg-nexa-gold/10',
};

export function buttonStyles(
  variant: ButtonVariant = 'gold',
  size: ButtonSize = 'md',
  extra = '',
): string {
  return cn(baseButton, buttonSizes[size], buttonVariants[variant], extra);
}

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
}

export function Button({
  variant = 'gold',
  size = 'md',
  loading = false,
  className = '',
  disabled,
  children,
  type = 'button',
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={buttonStyles(variant, size, className)}
      disabled={disabled || loading}
      {...rest}
    >
      {loading && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
      {children}
    </button>
  );
}

export type CardVariant = 'light' | 'muted' | 'dark' | 'gold';

interface CardProps {
  children: ReactNode;
  variant?: CardVariant;
  className?: string;
}

export function Card({ children, variant = 'light', className = '' }: CardProps) {
  const variants: Record<CardVariant, string> = {
    light: 'surface',
    muted: 'surface-muted',
    dark: 'surface-dark',
    gold: 'surface-gold',
  };
  return <section className={cn(variants[variant], className)}>{children}</section>;
}

export type BadgeTone = 'gold' | 'neutral' | 'dark' | 'outline';

export function Badge({
  children,
  tone = 'neutral',
  className = '',
}: {
  children: ReactNode;
  tone?: BadgeTone;
  className?: string;
}) {
  const tones: Record<BadgeTone, string> = {
    gold: 'border-nexa-gold/40 bg-nexa-gold/10 text-gold-light',
    neutral: 'border-white/10 bg-white/[0.05] text-white/65',
    dark: 'border-nexa-black bg-nexa-black text-white',
    outline: 'border-white/15 bg-white/5 text-white/75',
  };
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-semibold uppercase leading-none tracking-[0.08em]',
        tones[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

interface ToggleProps {
  checked: boolean;
  onChange: () => void | Promise<void>;
  label: string;
  disabled?: boolean;
  loading?: boolean;
  tone?: 'light' | 'dark';
  className?: string;
}

export function Toggle({
  checked,
  onChange,
  label,
  disabled = false,
  loading = false,
  tone = 'light',
  className = '',
}: ToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={label}
      disabled={disabled || loading}
      onClick={() => void onChange()}
      className={cn(
        'relative inline-flex h-7 w-[3.25rem] shrink-0 items-center justify-center rounded-full border transition-colors duration-300 disabled:cursor-not-allowed disabled:opacity-50',
        checked
          ? 'border-nexa-gold bg-nexa-gold'
          : tone === 'dark'
            ? 'border-white/20 bg-white/10'
            : 'border-white/20 bg-white/10',
        className,
      )}
    >
      <span
        className={cn(
          'pointer-events-none block h-5 w-5 rounded-full shadow-sm transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]',
          checked
            ? 'translate-x-[0.55rem] bg-nexa-black'
            : tone === 'dark'
              ? '-translate-x-[0.55rem] bg-white'
              : '-translate-x-[0.55rem] bg-white',
        )}
      />
      {loading && (
        <Loader2
          className={cn(
            'absolute h-3.5 w-3.5 animate-spin',
            checked ? 'left-1.5 text-nexa-black' : 'right-1.5 text-white/50',
          )}
          aria-hidden="true"
        />
      )}
    </button>
  );
}

export function Alert({
  children,
  tone = 'gold',
  role,
  className = '',
}: {
  children: ReactNode;
  tone?: 'gold' | 'dark';
  role?: 'alert' | 'status';
  className?: string;
}) {
  return (
    <div className={cn(tone === 'dark' ? 'alert-dark' : 'alert', className)} role={role}>
      <AlertTriangle
        className={cn(
          'mt-0.5 h-4 w-4 shrink-0',
          tone === 'dark' ? 'text-gold-light' : 'text-gold-light',
        )}
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

export function StatCard({
  label,
  value,
  hint,
  icon,
  tone = 'light',
}: {
  label: string;
  value: ReactNode;
  hint?: string;
  icon?: ReactNode;
  tone?: 'light' | 'gold' | 'dark';
}) {
  const tones = {
    light: 'border-white/10 bg-gradient-to-br from-ink-800/80 to-nexa-black text-white',
    gold: 'border-nexa-gold/35 bg-gradient-to-br from-nexa-gold/20 via-[#16140f] to-nexa-black text-white',
    dark: 'border-white/10 bg-gradient-to-br from-ink-800 to-nexa-black text-white',
  };
  const iconTone =
    tone === 'dark'
      ? 'border-white/10 bg-white/5 text-gold-light'
      : 'border-nexa-gold/25 bg-nexa-gold/10 text-gold-light';

  return (
    <div
      className={cn(
        'card-hover relative overflow-hidden rounded-[1.55rem] border p-4 shadow-premium sm:p-5',
        tones[tone],
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <p
          className={cn(
            'text-[11px] font-semibold uppercase leading-tight tracking-[0.12em]',
            tone === 'dark' ? 'text-white/55' : 'text-white/50',
          )}
        >
          {label}
        </p>
        {icon && (
          <span
            className={cn(
              'flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border',
              iconTone,
            )}
            aria-hidden="true"
          >
            {icon}
          </span>
        )}
      </div>
      <p className="mt-3 font-display text-[1.85rem] font-semibold leading-none tracking-[-0.04em]">
        {value}
      </p>
      {hint && (
        <p
          className={cn(
            'mt-2 text-xs leading-snug',
            tone === 'dark' ? 'text-white/45' : 'text-white/45',
          )}
        >
          {hint}
        </p>
      )}
      {tone === 'gold' && (
        <span className="pointer-events-none absolute -right-8 -top-8 h-24 w-24 rounded-full bg-nexa-gold/15 blur-2xl" />
      )}
    </div>
  );
}

export function PageIntro({
  eyebrow,
  title,
  description,
  actions,
  className = '',
}: {
  eyebrow: string;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <header
      className={cn(
        'flex flex-col gap-5 md:flex-row md:items-end md:justify-between',
        className,
      )}
    >
      <div className="min-w-0">
        <p className="eyebrow">{eyebrow}</p>
        <h2 className="mt-3 font-display text-[2rem] font-semibold leading-[1.08] tracking-[-0.04em] text-white sm:text-[2.5rem]">
          {title}
        </h2>
        {description && (
          <p className="mt-3 max-w-2xl text-sm leading-relaxed text-white/55">
            {description}
          </p>
        )}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2.5">{actions}</div>}
    </header>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className = '',
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col items-center justify-center px-4 py-10 text-center', className)}>
      {icon && (
        <span className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light">
          {icon}
        </span>
      )}
      <p className="font-display text-base font-semibold text-white">{title}</p>
      {description && <p className="mt-1.5 max-w-md text-sm text-white/55">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function Skeleton({
  className = '',
  tone = 'light',
}: {
  className?: string;
  tone?: 'light' | 'dark';
}) {
  return (
    <div
      className={cn(
        'animate-pulse rounded-2xl',
        tone === 'dark' ? 'bg-white/10' : 'bg-white/10',
        className,
      )}
      aria-hidden="true"
    />
  );
}

export function NexaLogo({
  wordmark = true,
  className = '',
}: {
  wordmark?: boolean;
  className?: string;
}) {
  return (
    <span className={cn('flex items-center gap-3', className)} aria-label="NEXA Smart Home">
      <span className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-[0.95rem] border border-nexa-gold/45 bg-nexa-gold/10 shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]">
        <svg viewBox="0 0 32 32" className="h-6 w-6" fill="none" aria-hidden="true">
          <path
            d="M16 3.2 27 9.5v13L16 28.8 5 22.5v-13L16 3.2Z"
            stroke="#D4AF37"
            strokeWidth="1.4"
            opacity="0.75"
          />
          <path
            d="M11 21.2V10.8l10 10.4V10.8"
            stroke="#FFFFFF"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
      {wordmark && (
        <span className="min-w-0 leading-none">
          <span className="block font-display text-[1.05rem] font-semibold tracking-[0.24em] text-white">
            NEXA
          </span>
          <span className="mt-1.5 block text-[0.54rem] font-semibold uppercase tracking-[0.34em] text-nexa-gold">
            Smart Home
          </span>
        </span>
      )}
    </span>
  );
}
