import React, { useState, useEffect } from 'react';
import { Clock, Plus, ShieldCheck, Trash2, User } from 'lucide-react';
import { ConnectionStatusIndicator } from '../components/ConnectionStatusIndicator';
import { MfaSecurityCard } from '../components/MfaSecurityCard';
import { PwaInstallCard } from '../components/PwaInstallButton';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  NexaLogo,
  PageIntro,
  Skeleton,
  Toggle,
  cn,
} from '../components/ui';
import { useAuth } from '../hooks/useAuth';
import { getTimers, saveTimer, deleteTimer, type LightTimer } from '../services/homeAssistantService';

export const Settings: React.FC = () => {
  const { email } = useAuth();
  const [timers, setTimers] = useState<LightTimer[]>([]);
  const [loading, setLoading] = useState(true);
  const [newTimer, setNewTimer] = useState({
    lightId: '',
    lightName: '',
    room: '',
    delayMinutes: 5,
    isEnabled: true,
  });

  const loadTimers = async () => {
    try {
      const fetchedTimers = await getTimers();
      setTimers(fetchedTimers);
    } catch (err) {
      console.error('Failed to load timers:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadTimers();
  }, []);

  const handleSaveTimer = async () => {
    if (!newTimer.lightId || !newTimer.lightName) return;

    try {
      await saveTimer(newTimer);
      setNewTimer({
        lightId: '',
        lightName: '',
        room: '',
        delayMinutes: 5,
        isEnabled: true,
      });
      await loadTimers();
    } catch (err) {
      console.error('Failed to save timer:', err);
    }
  };

  const handleToggleTimer = async (timer: LightTimer) => {
    try {
      await saveTimer({ ...timer, isEnabled: !timer.isEnabled });
      await loadTimers();
    } catch (err) {
      console.error('Failed to toggle timer:', err);
    }
  };

  const handleDeleteTimer = async (id: string) => {
    if (!confirm('Delete this timer?')) return;
    try {
      await deleteTimer(id);
      await loadTimers();
    } catch (err) {
      console.error('Failed to delete timer:', err);
    }
  };

  const initial = (email?.trim().charAt(0) || 'A').toUpperCase();

  return (
    <div className="space-y-6 sm:space-y-7">
      <PageIntro
        eyebrow="Preferences & protection"
        title="Settings"
        description="Manage your administrator profile, security, Home Assistant connection and automatic light timers."
        actions={
          <span className="inline-flex min-h-11 items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-4 text-xs text-white/60">
            <ShieldCheck className="h-3.5 w-3.5 text-nexa-gold" aria-hidden="true" />
            Admin session
          </span>
        }
      />

      <div className="grid gap-4 lg:gap-5 xl:grid-cols-12">
        <Card className="flex flex-col p-5 sm:p-6 xl:col-span-5">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3">
              <span
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
                aria-hidden="true"
              >
                <User className="h-[1.15rem] w-[1.15rem]" />
              </span>
              <div className="min-w-0">
                <h3 className="font-display text-base font-semibold text-white">Profile &amp; session</h3>
                <p className="mt-0.5 text-[11px] text-white/55">Your administrator identity</p>
              </div>
            </div>
            <Badge tone="gold">Administrator</Badge>
          </div>

          <div className="mt-5 flex min-w-0 items-center gap-4">
            <span
              className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-nexa-black font-display text-xl font-semibold text-nexa-gold shadow-premium"
              aria-hidden="true"
            >
              {initial}
            </span>
            <div className="min-w-0">
              <p className="break-all font-display text-base font-semibold leading-snug text-white sm:text-lg">
                {email || 'Administrator'}
              </p>
              <p className="mt-1 text-xs text-white/55">NEXA administrator account</p>
            </div>
          </div>

          <dl className="mt-5 grid grid-cols-1 gap-2.5 min-[400px]:grid-cols-2">
            <div className="surface-muted p-3.5">
              <dt className="text-[10px] font-semibold uppercase tracking-[0.12em] text-white/42">
                Session
              </dt>
              <dd className="mt-1 text-sm font-medium text-white">Browser session</dd>
            </div>
            <div className="surface-muted p-3.5">
              <dt className="text-[10px] font-semibold uppercase tracking-[0.12em] text-white/42">
                Access level
              </dt>
              <dd className="mt-1 text-sm font-medium text-white">Full home control</dd>
            </div>
          </dl>

          <p className="mt-4 text-[11px] leading-relaxed text-white/42">
            Your session is protected with secure access and refresh tokens. Use the profile menu in the
            header to sign out of this browser.
          </p>
        </Card>

        <div className="min-w-0 xl:col-span-7">
          <ConnectionStatusIndicator />
        </div>
      </div>

      <MfaSecurityCard />

      <PwaInstallCard />

      <div className="grid gap-4 lg:gap-5 xl:grid-cols-12">
        <Card className="min-w-0 p-5 sm:p-6 xl:col-span-7">
          <div className="flex items-center gap-3">
            <span
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
              aria-hidden="true"
            >
              <Clock className="h-[1.15rem] w-[1.15rem]" />
            </span>
            <div className="min-w-0">
              <h3 className="font-display text-base font-semibold text-white sm:text-lg">
                Automatic light timers
              </h3>
              <p className="mt-0.5 text-xs text-white/55">
                Set lights to turn off automatically after a delay.
              </p>
            </div>
          </div>

          <div className="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="min-w-0">
              <label htmlFor="timer-light-id" className="label">
                Light entity ID
              </label>
              <input
                id="timer-light-id"
                type="text"
                value={newTimer.lightId}
                onChange={(e) => setNewTimer({ ...newTimer, lightId: e.target.value })}
                placeholder="light.living_room"
                className="input"
              />
            </div>
            <div className="min-w-0">
              <label htmlFor="timer-light-name" className="label">
                Light name
              </label>
              <input
                id="timer-light-name"
                type="text"
                value={newTimer.lightName}
                onChange={(e) => setNewTimer({ ...newTimer, lightName: e.target.value })}
                placeholder="Living Room Light"
                className="input"
              />
            </div>
            <div className="min-w-0">
              <label htmlFor="timer-delay" className="label">
                Delay (minutes)
              </label>
              <input
                id="timer-delay"
                type="number"
                value={newTimer.delayMinutes}
                onChange={(e) => setNewTimer({ ...newTimer, delayMinutes: parseInt(e.target.value) || 5 })}
                min="1"
                className="input"
              />
            </div>
          </div>

          <div className="mt-4 flex items-center justify-between gap-3 rounded-2xl border border-white/[0.07] bg-white/[0.05] px-4 py-3">
            <span className="text-xs font-medium text-white/75 sm:text-sm">
              Enable timer when created
            </span>
            <Toggle
              checked={newTimer.isEnabled}
              onChange={() => setNewTimer({ ...newTimer, isEnabled: !newTimer.isEnabled })}
              label="Enable timer when created"
            />
          </div>

          <Button
            onClick={() => void handleSaveTimer()}
            className="mt-4 w-full"
            disabled={!newTimer.lightId || !newTimer.lightName}
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            Add timer
          </Button>
        </Card>

        <Card className="min-w-0 p-5 sm:p-6 xl:col-span-5">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <h3 className="font-display text-base font-semibold text-white sm:text-lg">
                Active timers
              </h3>
              <p className="mt-0.5 text-xs text-white/55">Auto-off schedules for your lights</p>
            </div>
            <Badge tone={timers.length > 0 ? 'gold' : 'neutral'}>
              {timers.length} timer{timers.length === 1 ? '' : 's'}
            </Badge>
          </div>

          <div className="mt-4">
            {loading ? (
              <div className="space-y-2.5">
                <Skeleton className="h-[7.5rem] w-full rounded-2xl" />
                <Skeleton className="h-[7.5rem] w-full rounded-2xl" />
              </div>
            ) : timers.length === 0 ? (
              <EmptyState
                icon={<Clock className="h-5 w-5" aria-hidden="true" />}
                title="No timers configured"
                description="Add a timer to switch a light off automatically after a set delay."
                className="py-8"
              />
            ) : (
              <ul className="space-y-2.5">
                {timers.map((timer) => (
                  <li
                    key={timer.id}
                    className="rounded-2xl border border-white/[0.08] bg-white/[0.045] p-4"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 flex-1 items-start gap-3">
                        <span
                          className={cn(
                            'flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border',
                            timer.isEnabled
                              ? 'border-nexa-gold/35 bg-nexa-gold/10 text-gold-light'
                              : 'border-white/[0.07] bg-white/[0.05] text-white/42',
                          )}
                          aria-hidden="true"
                        >
                          <Clock className="h-4 w-4" />
                        </span>
                        <div className="min-w-0">
                          <p className="break-words text-sm font-semibold text-white">
                            {timer.lightName}
                          </p>
                          <p className="mt-0.5 break-all text-[11px] text-white/55">
                            {timer.lightId}
                            {timer.room ? ` · ${timer.room}` : ''}
                          </p>
                          <p className="mt-1.5 text-xs text-white/65">
                            Auto-off after{' '}
                            <span className="font-semibold text-white">
                              {timer.delayMinutes} minute{s(timer.delayMinutes)}
                            </span>
                          </p>
                        </div>
                      </div>
                      <Toggle
                        checked={timer.isEnabled}
                        onChange={() => handleToggleTimer(timer)}
                        label={
                          timer.isEnabled
                            ? `Disable timer for ${timer.lightName}`
                            : `Enable timer for ${timer.lightName}`
                        }
                      />
                    </div>

                    <div className="mt-3 flex items-center justify-between gap-3 border-t border-white/[0.07] pt-3">
                      <Badge tone={timer.isEnabled ? 'gold' : 'neutral'}>
                        <span
                          className={cn(
                            'h-1.5 w-1.5 rounded-full',
                            timer.isEnabled ? 'bg-nexa-gold' : 'bg-white/20',
                          )}
                          aria-hidden="true"
                        />
                        {timer.isEnabled ? 'Enabled' : 'Paused'}
                      </Badge>
                      <button
                        type="button"
                        onClick={() => void handleDeleteTimer(timer.id)}
                        className="inline-flex min-h-10 items-center gap-1.5 rounded-full px-3 text-xs font-semibold text-white/55 transition-colors hover:bg-nexa-gold/10 hover:text-white"
                        aria-label={`Delete timer for ${timer.lightName}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        Delete
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Card>
      </div>

      <Card variant="dark" className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
        <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:gap-5">
          <div className="w-fit rounded-2xl border border-white/10 bg-white/[0.03] px-4 py-3">
            <NexaLogo />
          </div>
          <div className="min-w-0">
            <p className="font-display text-sm font-semibold text-white">NEXA Smart Home v1.0.0</p>
            <p className="mt-1 text-xs leading-relaxed text-white/45">
              A premium smart-home interface for lighting, sensors, automations and energy.
            </p>
          </div>
        </div>
        <Badge tone="outline" className="w-fit shrink-0">
          <ShieldCheck className="h-3 w-3 text-nexa-gold" aria-hidden="true" />
          Private by design
        </Badge>
      </Card>
    </div>
  );
};

function s(n: number): string {
  return n === 1 ? '' : 's';
}
