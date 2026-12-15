import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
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

const inputClass =
  'w-full px-3 py-2 bg-white border border-gray-200 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:border-transparent';
const labelClass = 'block text-xs font-medium text-gray-500 mb-1';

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

  return (
    <div className="min-h-screen bg-gray-50">
      <main className="pt-24 pb-12">
        <div className="max-w-7xl mx-auto px-6 space-y-6">
          <div className="bg-white/80 backdrop-blur-sm rounded-2xl p-6 border border-gray-100 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
            <div>
              <h2 className="text-2xl font-bold text-gray-900">Automations</h2>
              <p className="text-gray-500 text-sm mt-1">
                Custom rules, schedules and execution history created inside NEXA.
                {timezone ? ` Server timezone: ${timezone}.` : ''}
              </p>
            </div>
            <Link
              to="/automations/new"
              className="px-5 py-3 bg-indigo-600 text-white rounded-lg font-medium hover:bg-indigo-500 transition-colors text-center"
            >
              + New automation
            </Link>
          </div>

          {error && (
            <div className="rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm px-4 py-3">
              {error}
            </div>
          )}

          {overrides.length > 0 && (
            <div className="rounded-2xl bg-amber-50 border border-amber-200 p-5">
              <h3 className="text-sm font-semibold text-amber-800">Manual override active</h3>
              <p className="text-xs text-amber-700 mt-1">
                Manual changes pause conflicting automations temporarily. Automations stay enabled.
              </p>
              <div className="mt-3 space-y-2">
                {overrides.map((override) => (
                  <div
                    key={override.id}
                    className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 bg-white/70 rounded-lg px-3 py-2"
                  >
                    <span className="text-sm text-gray-700">
                      {override.entityName} — until {formatDateTime(override.until)}
                    </span>
                    <button
                      onClick={() => handleCancelOverride(override)}
                      className="text-xs font-medium text-amber-800 hover:text-amber-900 underline"
                    >
                      Cancel override
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Custom automations */}
          <div className="bg-white/80 backdrop-blur-sm rounded-2xl p-6 border border-gray-100">
            <h3 className="text-lg font-medium text-gray-900 mb-4">My automations</h3>

            {loading ? (
              <div className="space-y-3 animate-pulse">
                <div className="h-24 bg-gray-100 rounded-xl" />
                <div className="h-24 bg-gray-100 rounded-xl" />
              </div>
            ) : rules.length === 0 ? (
              <div className="text-center py-10">
                <p className="text-gray-500">No automations yet</p>
                <p className="text-sm text-gray-400 mt-1">Create your first automation.</p>
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {rules.map((rule) => {
                  const override = overrideForRule(rule);
                  return (
                    <div
                      key={rule.id}
                      className={`rounded-2xl p-5 border-2 transition-colors ${
                        rule.enabled ? 'border-indigo-200 bg-white' : 'border-gray-200 bg-gray-50'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <h4 className="text-base font-semibold text-gray-900">{rule.name}</h4>
                          {rule.description && (
                            <p className="text-xs text-gray-500 mt-0.5">{rule.description}</p>
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          {override && (
                            <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-amber-100 text-amber-700">
                              Override
                            </span>
                          )}
                          <span
                            className={`text-[10px] font-semibold px-2 py-0.5 rounded ${
                              rule.enabled
                                ? 'bg-green-100 text-green-700'
                                : 'bg-gray-200 text-gray-600'
                            }`}
                          >
                            {rule.enabled ? 'Enabled' : 'Disabled'}
                          </span>
                        </div>
                      </div>

                      <div className="mt-3 space-y-1 text-xs text-gray-600">
                        <p>
                          <span className="font-medium">Trigger:</span> {triggerLabel(rule)}
                        </p>
                        <p>
                          <span className="font-medium">Action:</span> {actionLabel(rule)}
                        </p>
                        {rule.conditions?.length > 0 && (
                          <p>
                            <span className="font-medium">Conditions:</span>{' '}
                            {rule.conditions.map(conditionSummary).join(' • ')}
                          </p>
                        )}
                        <p>
                          <span className="font-medium">Last run:</span>{' '}
                          {formatDateTime(rule.lastExecuted)}
                          {rule.lastResult ? ` (${rule.lastResult})` : ''}
                        </p>
                        {rule.nextRun && (
                          <p>
                            <span className="font-medium">Next run:</span> {formatDateTime(rule.nextRun)}
                          </p>
                        )}
                        <p>
                          <span className="font-medium">Cooldown:</span> {rule.cooldownSeconds}s
                        </p>
                      </div>

                      <div className="mt-4 flex flex-wrap gap-2">
                        <button
                          onClick={() => handleToggle(rule)}
                          className={`px-3 py-1.5 rounded-lg text-xs font-medium ${
                            rule.enabled
                              ? 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                              : 'bg-green-100 text-green-700 hover:bg-green-200'
                          }`}
                        >
                          {rule.enabled ? 'Disable' : 'Enable'}
                        </button>
                        <button
                          onClick={() => handleRun(rule)}
                          className="px-3 py-1.5 rounded-lg text-xs font-medium bg-indigo-50 text-indigo-700 hover:bg-indigo-100"
                        >
                          Run now
                        </button>
                        <Link
                          to={`/automations/${rule.id}/edit`}
                          className="px-3 py-1.5 rounded-lg text-xs font-medium bg-gray-100 text-gray-700 hover:bg-gray-200"
                        >
                          Edit
                        </Link>
                        <button
                          onClick={() => handleDelete(rule)}
                          className="px-3 py-1.5 rounded-lg text-xs font-medium text-red-600 hover:bg-red-50"
                        >
                          Delete
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Schedules */}
          <div className="bg-white/80 backdrop-blur-sm rounded-2xl p-6 border border-gray-100">
            <h3 className="text-lg font-medium text-gray-900">Schedules</h3>
            <p className="text-sm text-gray-500 mb-4">
              Turn lights on or off at a time, on selected days. Uses the server timezone.
            </p>

            <div className="grid grid-cols-1 md:grid-cols-6 gap-3 items-end mb-4">
              <div className="md:col-span-2">
                <label className={labelClass}>Name</label>
                <input
                  className={inputClass}
                  value={scheduleForm.name}
                  onChange={(event) => setScheduleForm({ ...scheduleForm, name: event.target.value })}
                  placeholder="Goodnight lights"
                />
              </div>
              <div className="md:col-span-2">
                <label className={labelClass}>Light</label>
                <select
                  className={inputClass}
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
              <div>
                <label className={labelClass}>Action</label>
                <select
                  className={inputClass}
                  value={scheduleForm.action}
                  onChange={(event) =>
                    setScheduleForm({ ...scheduleForm, action: event.target.value as 'on' | 'off' })
                  }
                >
                  <option value="on">ON</option>
                  <option value="off">OFF</option>
                </select>
              </div>
              <div>
                <label className={labelClass}>Time</label>
                <input
                  type="time"
                  className={inputClass}
                  value={scheduleForm.time}
                  onChange={(event) => setScheduleForm({ ...scheduleForm, time: event.target.value })}
                />
              </div>
            </div>

            <div className="flex flex-wrap gap-2 mb-3">
              {DAYS.map((day, index) => {
                const selected = scheduleForm.days.includes(index);
                return (
                  <button
                    key={day}
                    type="button"
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium border ${
                      selected
                        ? 'bg-indigo-600 text-white border-indigo-600'
                        : 'bg-white text-gray-600 border-gray-200'
                    }`}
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

            {scheduleError && <p className="text-xs text-red-600 mb-2">{scheduleError}</p>}

            <div className="flex flex-wrap gap-2 mb-5">
              <button
                onClick={saveSchedule}
                className="px-4 py-2 bg-indigo-600 text-white rounded-lg text-sm font-medium hover:bg-indigo-500"
              >
                {scheduleForm.id ? 'Save schedule' : 'Add schedule'}
              </button>
              {scheduleForm.id && (
                <button
                  onClick={() => setScheduleForm(emptyScheduleForm)}
                  className="px-4 py-2 bg-gray-100 text-gray-700 rounded-lg text-sm"
                >
                  Cancel edit
                </button>
              )}
            </div>

            {schedules.length === 0 ? (
              <p className="text-sm text-gray-400">No schedules yet.</p>
            ) : (
              <div className="space-y-2">
                {schedules.map((schedule) => (
                  <div
                    key={schedule.id}
                    className="flex flex-col md:flex-row md:items-center md:justify-between gap-3 rounded-xl border border-gray-200 bg-white px-4 py-3"
                  >
                    <div>
                      <p className="text-sm font-medium text-gray-900">
                        {schedule.name}{' '}
                        <span className={schedule.enabled ? 'text-green-600' : 'text-gray-400'}>
                          ({schedule.enabled ? 'active' : 'paused'})
                        </span>
                      </p>
                      <p className="text-xs text-gray-500 mt-0.5">
                        {schedule.lightName} → {schedule.action.toUpperCase()} at {schedule.time} •{' '}
                        {daysLabel(schedule.days)}
                      </p>
                      <p className="text-xs text-gray-400 mt-0.5">
                        Next: {formatDateTime(schedule.nextRun)} • Last: {formatDateTime(schedule.lastRunAt)}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <button
                        onClick={() => handleToggleSchedule(schedule)}
                        className="px-3 py-1.5 rounded-lg text-xs font-medium bg-gray-100 text-gray-700 hover:bg-gray-200"
                      >
                        {schedule.enabled ? 'Pause' : 'Resume'}
                      </button>
                      <button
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
                        className="px-3 py-1.5 rounded-lg text-xs font-medium bg-gray-100 text-gray-700 hover:bg-gray-200"
                      >
                        Edit
                      </button>
                      <button
                        onClick={() => handleDeleteSchedule(schedule)}
                        className="px-3 py-1.5 rounded-lg text-xs font-medium text-red-600 hover:bg-red-50"
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Execution history */}
          <div className="bg-white/80 backdrop-blur-sm rounded-2xl p-6 border border-gray-100">
            <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3 mb-4">
              <div>
                <h3 className="text-lg font-medium text-gray-900">Execution history</h3>
                <p className="text-xs text-gray-500">
                  Every trigger, condition check, action and manual run.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <input
                  className="px-3 py-2 bg-white border border-gray-200 rounded-lg text-sm"
                  placeholder="Search…"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
                <select
                  className="px-3 py-2 bg-white border border-gray-200 rounded-lg text-sm"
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
                <select
                  className="px-3 py-2 bg-white border border-gray-200 rounded-lg text-sm"
                  value={resultFilter}
                  onChange={(event) => setResultFilter(event.target.value)}
                >
                  <option value="">All results</option>
                  <option value="success">Success</option>
                  <option value="failed">Failed</option>
                  <option value="skipped">Skipped</option>
                </select>
                <button
                  onClick={handleClearHistory}
                  className="px-3 py-2 rounded-lg text-sm text-red-600 hover:bg-red-50"
                >
                  Clear
                </button>
              </div>
            </div>

            {filteredHistory.length === 0 ? (
              <p className="text-sm text-gray-400 py-6 text-center">No execution records match.</p>
            ) : (
              <div className="space-y-2 max-h-[26rem] overflow-y-auto pr-1">
                {filteredHistory.slice(0, 200).map((entry) => (
                  <div
                    key={entry.id}
                    className="flex flex-col md:flex-row md:items-center md:justify-between gap-2 rounded-xl border border-gray-200 bg-white px-4 py-2.5"
                  >
                    <div>
                      <p className="text-sm text-gray-900">
                        <span className="font-medium">{entry.automationName}</span> —{' '}
                        {EVENT_LABELS[entry.event] || entry.event}
                      </p>
                      <p className="text-xs text-gray-500">{entry.message}</p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs text-gray-400">{formatDateTime(entry.timestamp)}</span>
                      <span
                        className={`text-[10px] font-semibold px-2 py-0.5 rounded ${
                          entry.result === 'success'
                            ? 'bg-green-100 text-green-700'
                            : entry.result === 'failed'
                              ? 'bg-red-100 text-red-700'
                              : 'bg-amber-100 text-amber-700'
                        }`}
                      >
                        {entry.result}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Home Assistant automations (monitoring only) */}
          <div className="bg-white/80 backdrop-blur-sm rounded-2xl p-6 border border-gray-100">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-medium text-gray-900">Home Assistant Automations</h3>
              <span className="text-xs text-gray-400">Monitoring only</span>
            </div>
            <p className="text-sm text-gray-500 mb-4">
              Read-only view. NEXA never changes existing Home Assistant automations.
            </p>

            {haLoading ? (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 animate-pulse">
                <div className="h-24 bg-gray-100 rounded-xl" />
                <div className="h-24 bg-gray-100 rounded-xl" />
              </div>
            ) : haAutomations.length === 0 ? (
              <div className="text-center py-8">
                <p className="text-gray-500">No automations found in Home Assistant</p>
                <p className="text-sm text-gray-400 mt-1">Check the Home Assistant connection</p>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {haAutomations.map((automation) => (
                  <div
                    key={automation.id}
                    className={`rounded-xl p-4 border ${
                      automation.enabled
                        ? 'border-green-200 bg-green-50/60'
                        : 'border-gray-200 bg-gray-50'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <h4 className="text-sm font-medium text-gray-900">{automation.name}</h4>
                      <span
                        className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${
                          automation.enabled
                            ? 'bg-green-100 text-green-700'
                            : 'bg-gray-200 text-gray-600'
                        }`}
                      >
                        {automation.state === 'unavailable'
                          ? 'Unavailable'
                          : automation.enabled
                            ? 'Enabled'
                            : 'Disabled'}
                      </span>
                    </div>
                    <p className="text-xs text-gray-500 mt-1">State: {automation.state}</p>
                    <p className="text-xs text-gray-500">
                      Last triggered: {formatDateTime(automation.lastTriggered)}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </main>
    </div>
  );
};
