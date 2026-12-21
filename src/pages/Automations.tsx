import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  CalendarDays,
  Clock,
  History,
  Home,
  Pencil,
  Play,
  Plus,
  Trash2,
  Zap,
} from 'lucide-react';
import {
  haClient,
  getHaAutomations,
  type AutomationCondition,
  type AutomationHistoryEntry,
  type AutomationRule,
  type HaAutomation,
  type HaEntity,
  type ManualOverride,
  type Schedule,
} from '../services/homeAssistantService';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  PageIntro,
  Skeleton,
  Toggle,
  buttonStyles,
  cn,
} from '../components/ui';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const TRIGGER_LABELS: Record<string, string> = {
  motion_detected: 'Motion detected',
  motion_cleared: 'Motion cleared',
  light_on: 'Light turned ON',
  light_off: 'Light turned OFF',
  device_available: 'Device available',
  device_unavailable: 'Device unavailable',
  time: 'At a specific time',
  sunrise: 'Sunrise',
  sunset: 'Sunset',
};

const EVENT_LABELS: Record<string, string> = {
  started: 'Automation started',
  trigger_detected: 'Trigger detected',
  conditions_passed: 'Conditions passed',
  conditions_failed: 'Conditions failed',
  action_executed: 'Action executed',
  action_failed: 'Action failed',
  automation_enabled: 'Automation enabled',
  automation_disabled: 'Automation disabled',
  manual_execution: 'Manually executed',
  duplicate_suppressed: 'Duplicate suppressed',
  loop_blocked: 'Loop blocked',
  override_active: 'Override active',
};

const EVENT_OPTIONS = Object.keys(EVENT_LABELS);

function formatDateTime(value: string | null): string {
  if (!value) return 'Never';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function triggerLabel(rule: AutomationRule): string {
  const base = TRIGGER_LABELS[rule.trigger.type] || rule.trigger.type;
  if (rule.trigger.type === 'time') return `${base} (${rule.trigger.time})`;
  if (rule.trigger.entityName) return `${base}: ${rule.trigger.entityName}`;
  return base;
}

function actionLabel(rule: AutomationRule): string {
  if (!rule.actions?.length) return 'No action';
  return rule.actions
    .map((action) => {
      const target = action.entityName || action.entityId;
      switch (action.type) {
        case 'turn_on':
          return `Turn ON ${target}`;
        case 'turn_off':
          return `Turn OFF ${target}`;
        case 'toggle':
          return `Toggle ${target}`;
        case 'set_brightness':
          return `Set ${target} to ${action.brightness ?? 100}%`;
        case 'activate_scene':
          return `Activate ${target}`;
        default:
          return `${action.type} ${target}`;
      }
    })
    .join(', ');
}

function conditionSummary(condition: AutomationCondition): string {
  switch (condition.type) {
    case 'time_range':
      return `Time ${condition.start}–${condition.end}`;
    case 'day_of_week':
      return `Days: ${(condition.days || []).map((day) => DAYS[day]).join(', ') || 'none'}`;
    case 'light_state':
    case 'motion_state':
      return `${condition.entityName || condition.entityId} is ${condition.state}`;
    case 'availability':
      return `${condition.entityName || condition.entityId} is ${condition.state}`;
    case 'sun':
      return `Sun is ${condition.state === 'below_horizon' ? 'below the horizon' : 'above the horizon'}`;
    default:
      return condition.type;
  }
}

function daysLabel(days: number[]): string {
  if (days.length === 7) return 'Every day';
  return days.map((day) => DAYS[day]).join(', ');
}

const emptyScheduleForm = {
  id: '',
  name: '',
  lightId: '',
  action: 'on' as 'on' | 'off',
  time: '18:00',
  days: [0, 1, 2, 3, 4, 5, 6] as number[],
};

export const Automations: React.FC = () => {
  const [rules, setRules] = useState<AutomationRule[]>([]);
  const [overrides, setOverrides] = useState<ManualOverride[]>([]);
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [history, setHistory] = useState<AutomationHistoryEntry[]>([]);
  const [entities, setEntities] = useState<HaEntity[]>([]);
  const [timezone, setTimezone] = useState('');
  const [haAutomations, setHaAutomations] = useState<HaAutomation[]>([]);
  const [haLoading, setHaLoading] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [search, setSearch] = useState('');
  const [eventFilter, setEventFilter] = useState('');
  const [resultFilter, setResultFilter] = useState('');

  const [scheduleForm, setScheduleForm] = useState(emptyScheduleForm);
  const [scheduleError, setScheduleError] = useState('');

  const lightEntities = useMemo(
    () => entities.filter((entity) => entity.entity_id.startsWith('light.')),
    [entities],
  );

  const loadAutomations = async () => {
    const data = await haClient.getAutomationData();
    setRules(data.rules);
    setOverrides(data.overrides);
    setTimezone(data.timezone);
  };

  const loadHistory = async () => {
    try {
      setHistory(await haClient.getAutomationHistory({ limit: 500 }));
    } catch (err) {
      console.error('Failed to load automation history:', err);
    }
  };

  const loadAll = async () => {
    try {
      const [data, scheduleList, historyList, entityList, haList] = await Promise.all([
        haClient.getAutomationData(),
        haClient.getSchedules(),
        haClient.getAutomationHistory({ limit: 500 }),
        haClient.getEntities(),
        getHaAutomations(),
      ]);
      setRules(data.rules);
      setOverrides(data.overrides);
      setTimezone(data.timezone);
      setSchedules(scheduleList);
      setHistory(historyList);
      setEntities(entityList);
      setHaAutomations(haList);
    } catch (err) {
      console.error('Failed to load automation data:', err);
    } finally {
      setLoading(false);
      setHaLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  useEffect(() => {
    const unsubscribeUpdates = haClient.onAutomationUpdate(() => {
      void loadAutomations();
      void loadHistory();
    });
    const unsubscribeHistory = haClient.onAutomationHistory((entry) => {
      setHistory((prev) => [entry, ...prev].slice(0, 500));
    });
    const unsubscribeOverrides = haClient.onOverridesChange((list) => {
      setOverrides(list);
    });
    const unsubscribeSchedules = haClient.onSchedulesChange((list) => {
      setSchedules(list);
    });

    return () => {
      unsubscribeUpdates();
      unsubscribeHistory();
      unsubscribeOverrides();
      unsubscribeSchedules();
    };
  }, []);

  const handleToggle = async (rule: AutomationRule) => {
    setError('');
    try {
      await haClient.setAutomationEnabled(rule.id, !rule.enabled);
      await loadAutomations();
    } catch (err: any) {
      setError(err.message || 'Could not update the automation');
    }
  };

  const handleRun = async (rule: AutomationRule) => {
    setError('');
    try {
      const result = await haClient.runAutomation(rule.id);
      await loadAutomations();
      await loadHistory();
      if (result.result === 'skipped') {
        setError(`"${rule.name}" ran but was skipped. See the execution history for the reason.`);
      }
    } catch (err: any) {
      setError(err.message || 'Could not run the automation');
    }
  };

  const handleDelete = async (rule: AutomationRule) => {
    if (!confirm(`Delete "${rule.name}"? This cannot be undone.`)) return;
    setError('');
    try {
      await haClient.deleteAutomation(rule.id);
      await loadAutomations();
    } catch (err: any) {
      setError(err.message || 'Could not delete the automation');
    }
  };

  const handleCancelOverride = async (override: ManualOverride) => {
    try {
      await haClient.deleteOverride(override.id);
      await loadAutomations();
    } catch (err: any) {
      setError(err.message || 'Could not cancel the override');
    }
  };

  const saveSchedule = async () => {
    setScheduleError('');
    if (!scheduleForm.name.trim()) return setScheduleError('Enter a schedule name');
    if (!scheduleForm.lightId) return setScheduleError('Select a light');
    if (scheduleForm.days.length === 0) return setScheduleError('Select at least one day');
    const light = entities.find((entity) => entity.entity_id === scheduleForm.lightId);
    try {
      await haClient.saveSchedule({
        id: scheduleForm.id || undefined,
        name: scheduleForm.name.trim(),
        lightId: scheduleForm.lightId,
        lightName: light?.attributes?.friendly_name || scheduleForm.lightId,
        action: scheduleForm.action,
        time: scheduleForm.time,
        days: scheduleForm.days,
        enabled: true,
      });
      setScheduleForm(emptyScheduleForm);
      setSchedules(await haClient.getSchedules());
    } catch (err: any) {
      setScheduleError(err.message || 'Could not save the schedule');
    }
  };

  const handleToggleSchedule = async (schedule: Schedule) => {
    try {
      await haClient.setScheduleEnabled(schedule.id, !schedule.enabled);
      setSchedules(await haClient.getSchedules());
    } catch (err: any) {
      setError(err.message || 'Could not update the schedule');
    }
  };

  const handleDeleteSchedule = async (schedule: Schedule) => {
    if (!confirm(`Delete the schedule "${schedule.name}"?`)) return;
    try {
      await haClient.deleteSchedule(schedule.id);
      setSchedules(await haClient.getSchedules());
    } catch (err: any) {
      setError(err.message || 'Could not delete the schedule');
    }
  };

  const handleClearHistory = async () => {
    if (!confirm('Clear the whole automation execution history?')) return;
    try {
      await haClient.clearAutomationHistory();
      setHistory([]);
    } catch (err: any) {
      setError(err.message || 'Could not clear the history');
    }
  };

  const filteredHistory = history.filter((entry) => {
    if (eventFilter && entry.event !== eventFilter) return false;
    if (resultFilter && entry.result !== resultFilter) return false;
    if (search) {
      const text = `${entry.automationName} ${entry.message}`.toLowerCase();
      if (!text.includes(search.toLowerCase())) return false;
    }
    return true;
  });

  const overrideForRule = (rule: AutomationRule) =>
    overrides.find(
      (override) =>
        rule.actions.some((action) => action.entityId === override.entityId) &&
        (override.automationIds.length === 0 || override.automationIds.includes(rule.id)),
    );

  const enabledRules = rules.filter((rule) => rule.enabled).length;

  return (
    <div className="space-y-6 sm:space-y-7">
      <PageIntro
        eyebrow="Home logic"
        title="Automations"
        description={`Custom rules, schedules and execution history created inside NEXA.${
          timezone ? ` Server timezone: ${timezone}.` : ''
        }`}
        actions={
          <Link to="/automations/new" className={buttonStyles('gold', 'md')}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            New automation
          </Link>
        }
      />

      {error && (
        <Alert role="alert">
          {error}
        </Alert>
      )}

      {overrides.length > 0 && (
        <section className="surface-gold p-5 sm:p-6" aria-label="Manual overrides">
          <div className="flex items-start gap-3">
            <span
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/40 bg-white/[0.07] text-gold-light"
              aria-hidden="true"
            >
              <Clock className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <h3 className="font-display text-base font-semibold text-white">
                Manual override active
              </h3>
              <p className="mt-1 text-xs leading-relaxed text-white/75">
                Manual changes pause conflicting automations temporarily. Automations stay enabled.
              </p>
            </div>
          </div>
          <div className="mt-4 space-y-2">
            {overrides.map((override) => (
              <div
                key={override.id}
                className="flex flex-col gap-2 rounded-2xl border border-nexa-gold/25 bg-white/[0.06] px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <span className="min-w-0 break-words text-sm text-white/85">
                  <span className="font-semibold text-white">{override.entityName}</span> — until{' '}
                  {formatDateTime(override.until)}
                </span>
                <button
                  type="button"
                  onClick={() => void handleCancelOverride(override)}
                  className="inline-flex min-h-10 w-fit shrink-0 items-center justify-center rounded-full border border-nexa-gold/50 bg-white/[0.05] px-4 text-xs font-semibold text-white transition-colors hover:bg-nexa-black hover:text-nexa-gold"
                >
                  Cancel override
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Custom automations */}
      <Card className="min-w-0 p-4 sm:p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            <span
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
              aria-hidden="true"
            >
              <Zap className="h-[1.15rem] w-[1.15rem]" />
            </span>
            <div className="min-w-0">
              <h3 className="font-display text-base font-semibold text-white sm:text-lg">
                My automations
              </h3>
              <p className="mt-0.5 text-xs text-white/55">
                {rules.length === 0
                  ? 'Create a rule to automate your home.'
                  : `${enabledRules} of ${rules.length} enabled`}
              </p>
            </div>
          </div>
          {rules.length > 0 && (
            <Badge tone="gold" className="w-fit shrink-0">
              {enabledRules} active
            </Badge>
          )}
        </div>

        <div className="mt-5">
          {loading ? (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <Skeleton className="h-[19rem] w-full rounded-2xl" />
              <Skeleton className="h-[19rem] w-full rounded-2xl" />
            </div>
          ) : rules.length === 0 ? (
            <EmptyState
              icon={<Zap className="h-5 w-5" aria-hidden="true" />}
              title="No automations yet"
              description="Create your first automation to connect triggers, conditions and actions."
              action={
                <Link to="/automations/new" className={buttonStyles('gold', 'md')}>
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  Create automation
                </Link>
              }
            />
          ) : (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {rules.map((rule) => {
                const override = overrideForRule(rule);
                return (
                  <article
                    key={rule.id}
                    className={cn(
                      'relative overflow-hidden rounded-2xl border p-4 transition-all duration-300 sm:p-5',
                      rule.enabled
                        ? 'border-nexa-gold/35 bg-gradient-to-br from-nexa-gold/15 via-[#17150f] to-[#101010]'
                        : 'border-white/[0.08] bg-white/[0.045]',
                    )}
                  >
                    <span
                      className={cn(
                        'pointer-events-none absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r from-nexa-gold to-transparent transition-opacity',
                        rule.enabled ? 'opacity-100' : 'opacity-0',
                      )}
                      aria-hidden="true"
                    />

                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <h4 className="break-words font-display text-base font-semibold leading-snug text-white">
                          {rule.name}
                        </h4>
                        {rule.description && (
                          <p className="mt-1 break-words text-xs leading-relaxed text-white/55">
                            {rule.description}
                          </p>
                        )}
                      </div>
                      <Toggle
                        checked={rule.enabled}
                        onChange={() => handleToggle(rule)}
                        label={rule.enabled ? `Disable ${rule.name}` : `Enable ${rule.name}`}
                      />
                    </div>

                    <div className="mt-2.5 flex flex-wrap items-center gap-2">
                      <Badge tone={rule.enabled ? 'gold' : 'neutral'}>
                        <span
                          className={cn(
                            'h-1.5 w-1.5 rounded-full',
                            rule.enabled ? 'bg-nexa-gold' : 'bg-white/20',
                          )}
                          aria-hidden="true"
                        />
                        {rule.enabled ? 'Enabled' : 'Disabled'}
                      </Badge>
                      {override && <Badge tone="gold">Override active</Badge>}
                      <span className="text-[11px] text-white/42">Cooldown {rule.cooldownSeconds}s</span>
                    </div>

                    <dl className="mt-4 space-y-2 rounded-2xl border border-white/[0.07] bg-white/[0.06] p-3.5 text-xs">
                      <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-2 sm:grid-cols-[5.5rem_minmax(0,1fr)]">
                        <dt className="font-semibold uppercase tracking-[0.06em] text-white/42">Trigger</dt>
                        <dd className="min-w-0 break-words leading-relaxed text-white/85">{triggerLabel(rule)}</dd>
                      </div>
                      <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-2 sm:grid-cols-[5.5rem_minmax(0,1fr)]">
                        <dt className="font-semibold uppercase tracking-[0.06em] text-white/42">Action</dt>
                        <dd className="min-w-0 break-words leading-relaxed text-white/85">{actionLabel(rule)}</dd>
                      </div>
                      {rule.conditions?.length > 0 && (
                        <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-2 sm:grid-cols-[5.5rem_minmax(0,1fr)]">
                          <dt className="font-semibold uppercase tracking-[0.06em] text-white/42">Conditions</dt>
                          <dd className="min-w-0 break-words leading-relaxed text-white/85">
                            {rule.conditions.map(conditionSummary).join(' • ')}
                          </dd>
                        </div>
                      )}
                      <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-2 sm:grid-cols-[5.5rem_minmax(0,1fr)]">
                        <dt className="font-semibold uppercase tracking-[0.06em] text-white/42">Last run</dt>
                        <dd className="min-w-0 break-words leading-relaxed text-white/85">
                          {formatDateTime(rule.lastExecuted)}
                          {rule.lastResult ? ` (${rule.lastResult})` : ''}
                        </dd>
                      </div>
                      {rule.nextRun && (
                        <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-2 sm:grid-cols-[5.5rem_minmax(0,1fr)]">
                          <dt className="font-semibold uppercase tracking-[0.06em] text-white/42">Next run</dt>
                          <dd className="min-w-0 break-words leading-relaxed text-white/85">
                            {formatDateTime(rule.nextRun)}
                          </dd>
                        </div>
                      )}
                    </dl>

                    <div className="mt-4 flex flex-wrap items-center gap-2">
                      <Button variant="dark" size="sm" onClick={() => void handleRun(rule)}>
                        <Play className="h-3.5 w-3.5" aria-hidden="true" />
                        Run now
                      </Button>
                      <Link to={`/automations/${rule.id}/edit`} className={buttonStyles('outline', 'sm')}>
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        Edit
                      </Link>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void handleDelete(rule)}
                        className="text-white/55 hover:bg-nexa-gold/10 hover:text-white"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        Delete
                      </Button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </Card>

      {/* Schedules */}
      <Card className="min-w-0 p-4 sm:p-6">
        <div className="flex items-center gap-3">
          <span
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
            aria-hidden="true"
          >
            <CalendarDays className="h-[1.15rem] w-[1.15rem]" />
          </span>
          <div className="min-w-0">
            <h3 className="font-display text-base font-semibold text-white sm:text-lg">Schedules</h3>
            <p className="mt-0.5 text-xs leading-relaxed text-white/55">
              Turn lights on or off at a time, on selected days. Uses the server timezone.
            </p>
          </div>
        </div>

        <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-6 xl:items-end">
          <div className="min-w-0 xl:col-span-2">
            <label htmlFor="schedule-name" className="label">
              Name
            </label>
            <input
              id="schedule-name"
              className="input"
              value={scheduleForm.name}
              onChange={(event) => setScheduleForm({ ...scheduleForm, name: event.target.value })}
              placeholder="Goodnight lights"
            />
          </div>
          <div className="min-w-0 xl:col-span-2">
            <label htmlFor="schedule-light" className="label">
              Light
            </label>
            <select
              id="schedule-light"
              className="input"
              value={scheduleForm.lightId}
              onChange={(event) => setScheduleForm({ ...scheduleForm, lightId: event.target.value })}
            >
              <option value="">Select a light</option>
              {lightEntities.map((entity) => (
                <option key={entity.entity_id} value={entity.entity_id}>
                  {entity.attributes?.friendly_name || entity.entity_id}
                </option>
              ))}
            </select>
          </div>
          <div className="min-w-0">
            <label htmlFor="schedule-action" className="label">
              Action
            </label>
            <select
              id="schedule-action"
              className="input"
              value={scheduleForm.action}
              onChange={(event) =>
                setScheduleForm({ ...scheduleForm, action: event.target.value as 'on' | 'off' })
              }
            >
              <option value="on">ON</option>
              <option value="off">OFF</option>
            </select>
          </div>
          <div className="min-w-0">
            <label htmlFor="schedule-time" className="label">
              Time
            </label>
            <input
              id="schedule-time"
              type="time"
              className="input"
              value={scheduleForm.time}
              onChange={(event) => setScheduleForm({ ...scheduleForm, time: event.target.value })}
            />
          </div>
        </div>

        <div className="mt-4">
          <p className="label">Repeat on</p>
          <div className="flex flex-wrap gap-2">
            {DAYS.map((day, index) => {
              const selected = scheduleForm.days.includes(index);
              return (
                <button
                  key={day}
                  type="button"
                  aria-pressed={selected}
                  className={cn(
                    'inline-flex min-h-10 min-w-[2.9rem] items-center justify-center rounded-full border px-3 text-xs font-semibold transition-colors',
                    selected
                      ? 'border-nexa-gold bg-nexa-gold text-nexa-black'
                      : 'border-white/15 bg-white/[0.05] text-white/65 hover:border-nexa-gold hover:text-white',
                  )}
                  onClick={() =>
                    setScheduleForm({
                      ...scheduleForm,
                      days: selected
                        ? scheduleForm.days.filter((value) => value !== index)
                        : [...scheduleForm.days, index],
                    })
                  }
                >
                  {day}
                </button>
              );
            })}
          </div>
        </div>

        {scheduleError && (
          <Alert className="mt-3" role="alert">
            {scheduleError}
          </Alert>
        )}

        <div className="mt-4 flex flex-col gap-2 min-[420px]:flex-row min-[420px]:flex-wrap">
          <Button onClick={() => void saveSchedule()} className="w-full min-[420px]:w-auto">
            <Plus className="h-4 w-4" aria-hidden="true" />
            {scheduleForm.id ? 'Save schedule' : 'Add schedule'}
          </Button>
          {scheduleForm.id && (
            <Button
              variant="outline"
              onClick={() => setScheduleForm(emptyScheduleForm)}
              className="w-full min-[420px]:w-auto"
            >
              Cancel edit
            </Button>
          )}
        </div>

        <div className="mt-5 border-t border-white/10 pt-5">
          {schedules.length === 0 ? (
            <EmptyState
              icon={<CalendarDays className="h-5 w-5" aria-hidden="true" />}
              title="No schedules yet"
              description="Add a schedule to switch a light on or off automatically."
              className="py-7"
            />
          ) : (
            <ul className="space-y-2.5">
              {schedules.map((schedule) => (
                <li
                  key={schedule.id}
                  className="flex flex-col gap-3 rounded-2xl border border-white/[0.08] bg-white/[0.045] p-4 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="break-words text-sm font-semibold text-white">{schedule.name}</p>
                      <Badge tone={schedule.enabled ? 'gold' : 'neutral'}>
                        {schedule.enabled ? 'Active' : 'Paused'}
                      </Badge>
                    </div>
                    <p className="mt-1.5 break-words text-xs leading-relaxed text-white/65">
                      {schedule.lightName} → {schedule.action.toUpperCase()} at {schedule.time} •{' '}
                      {daysLabel(schedule.days)}
                    </p>
                    <p className="mt-1 break-words text-[11px] leading-relaxed text-white/42">
                      Next: {formatDateTime(schedule.nextRun)} • Last: {formatDateTime(schedule.lastRunAt)}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <Toggle
                      checked={schedule.enabled}
                      onChange={() => handleToggleSchedule(schedule)}
                      label={schedule.enabled ? `Pause ${schedule.name}` : `Resume ${schedule.name}`}
                    />
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        setScheduleForm({
                          id: schedule.id,
                          name: schedule.name,
                          lightId: schedule.lightId,
                          action: schedule.action,
                          time: schedule.time,
                          days: schedule.days,
                        })
                      }
                    >
                      <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      Edit
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void handleDeleteSchedule(schedule)}
                      className="text-white/55 hover:bg-nexa-gold/10 hover:text-white"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      Delete
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Card>

      {/* Execution history */}
      <Card className="min-w-0 p-4 sm:p-6">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            <span
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
              aria-hidden="true"
            >
              <History className="h-[1.15rem] w-[1.15rem]" />
            </span>
            <div className="min-w-0">
              <h3 className="font-display text-base font-semibold text-white sm:text-lg">
                Execution history
              </h3>
              <p className="mt-0.5 text-xs text-white/55">
                Every trigger, condition check, action and manual run.
              </p>
            </div>
          </div>
          <Badge tone="neutral" className="w-fit shrink-0">
            {filteredHistory.length} record{filteredHistory.length === 1 ? '' : 's'}
          </Badge>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_12rem_10rem_auto] xl:items-center">
          <div className="min-w-0 sm:col-span-2 xl:col-span-1">
            <label htmlFor="history-search" className="sr-only">
              Search execution history
            </label>
            <input
              id="history-search"
              className="input"
              placeholder="Search automation or message…"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          <div className="min-w-0">
            <label htmlFor="history-event" className="sr-only">
              Filter by event
            </label>
            <select
              id="history-event"
              className="input"
              value={eventFilter}
              onChange={(event) => setEventFilter(event.target.value)}
            >
              <option value="">All events</option>
              {EVENT_OPTIONS.map((event) => (
                <option key={event} value={event}>
                  {EVENT_LABELS[event]}
                </option>
              ))}
            </select>
          </div>
          <div className="min-w-0">
            <label htmlFor="history-result" className="sr-only">
              Filter by result
            </label>
            <select
              id="history-result"
              className="input"
              value={resultFilter}
              onChange={(event) => setResultFilter(event.target.value)}
            >
              <option value="">All results</option>
              <option value="success">Success</option>
              <option value="failed">Failed</option>
              <option value="skipped">Skipped</option>
            </select>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void handleClearHistory()}
            className="w-full sm:col-span-2 sm:w-auto xl:col-span-1"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            Clear history
          </Button>
        </div>

        <div className="mt-4">
          {filteredHistory.length === 0 ? (
            <EmptyState
              icon={<History className="h-5 w-5" aria-hidden="true" />}
              title="No execution records match"
              description="Run an automation or adjust the filters to see history."
              className="py-8"
            />
          ) : (
            <div className="max-h-[26rem] space-y-2 overflow-y-auto pr-1">
              {filteredHistory.slice(0, 200).map((entry) => (
                <div
                  key={entry.id}
                  className="flex flex-col gap-2 rounded-2xl border border-white/[0.08] bg-white/[0.045] px-4 py-3 md:flex-row md:items-center md:justify-between"
                >
                  <div className="min-w-0">
                    <p className="break-words text-sm leading-snug text-white">
                      <span className="font-semibold">{entry.automationName}</span> —{' '}
                      {EVENT_LABELS[entry.event] || entry.event}
                    </p>
                    <p className="mt-0.5 break-words text-xs leading-relaxed text-white/55">
                      {entry.message}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <span className="text-[11px] tabular-nums text-white/42">
                      {formatDateTime(entry.timestamp)}
                    </span>
                    <Badge
                      tone={
                        entry.result === 'success'
                          ? 'gold'
                          : entry.result === 'failed'
                            ? 'dark'
                            : 'neutral'
                      }
                    >
                      {entry.result}
                    </Badge>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </Card>

      {/* Home Assistant automations (monitoring only) */}
      <Card className="min-w-0 p-4 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <span
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
              aria-hidden="true"
            >
              <Home className="h-[1.15rem] w-[1.15rem]" />
            </span>
            <div className="min-w-0">
              <h3 className="font-display text-base font-semibold text-white sm:text-lg">
                Home Assistant automations
              </h3>
              <p className="mt-0.5 text-xs leading-relaxed text-white/55">
                Read-only view. NEXA never changes existing Home Assistant automations.
              </p>
            </div>
          </div>
          <Badge tone="neutral">Monitoring only</Badge>
        </div>

        <div className="mt-5">
          {haLoading ? (
            <div className="grid grid-cols-1 gap-2.5 min-[360px]:grid-cols-2 sm:gap-3">
              {[0, 1, 2, 3].map((item) => (
                <Skeleton key={item} className="h-[8rem] w-full rounded-2xl" />
              ))}
            </div>
          ) : haAutomations.length === 0 ? (
            <EmptyState
              icon={<Home className="h-5 w-5" aria-hidden="true" />}
              title="No automations found in Home Assistant"
              description="Check the Home Assistant connection in Settings."
              className="py-8"
            />
          ) : (
            <div className="grid grid-cols-1 gap-2.5 min-[360px]:grid-cols-2 sm:gap-3">
              {haAutomations.map((automation) => (
                <div
                  key={automation.id}
                  className={cn(
                    'flex min-w-0 flex-col rounded-2xl border p-3 transition-colors sm:p-4',
                    automation.enabled
                      ? 'border-nexa-gold/30 bg-nexa-gold/10'
                      : 'border-white/[0.08] bg-white/[0.045]',
                  )}
                >
                  <div className="flex items-center justify-end gap-2">
                    <Badge tone={automation.enabled ? 'gold' : 'neutral'}>
                      {automation.state === 'unavailable'
                        ? 'Unavailable'
                        : automation.enabled
                          ? 'Enabled'
                          : 'Disabled'}
                    </Badge>
                  </div>
                  <h4
                    className="mt-2 line-clamp-3 break-words text-xs font-semibold leading-snug text-white sm:text-sm"
                    title={automation.name}
                  >
                    {automation.name}
                  </h4>
                  <div className="mt-2 space-y-0.5 text-[10px] leading-snug text-white/55 sm:text-xs">
                    <p className="break-words">State: {automation.state}</p>
                    <p className="break-words">
                      Last triggered: {formatDateTime(automation.lastTriggered)}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </Card>
    </div>
  );
};
