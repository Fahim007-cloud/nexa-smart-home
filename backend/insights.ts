/**
 * Measured insights and rule-based suggestions.
 * Every number here comes from stored activity, stored execution history
 * or the current Home Assistant states. Nothing is invented or estimated.
 */

interface ActivityLike {
  timestamp: string;
  type: string;
  entityId: string;
  entityName: string;
}

interface HistoryLike {
  timestamp: string;
  automationId: string;
  automationName: string;
  event: string;
  result: string;
}

interface StateLike {
  entity_id: string;
  state: string;
  attributes?: Record<string, any>;
}

export interface AutomationLike {
  id: string;
  name: string;
  enabled: boolean;
  trigger: { type: string; entityId?: string };
}

export interface Suggestion {
  id: string;
  title: string;
  explanation: string;
  supportingData: string;
  suggestedAction: string;
  source: 'measured';
}

export interface Insights {
  periodDays: number;
  generatedAt: string;
  activitiesAnalyzed: number;
  topLights: { entityId: string; entityName: string; count: number }[];
  topMotionSensors: { entityId: string; entityName: string; count: number }[];
  unavailableDevices: { entityId: string; entityName: string; count: number }[];
  frequentlyTriggeredAutomations: {
    automationId: string;
    automationName: string;
    executed: number;
    failed: number;
    lastRun: string | null;
  }[];
  dailySummary: {
    date: string;
    motionEvents: number;
    lightChanges: number;
    unavailableEvents: number;
    automationActions: number;
  };
  unusualActivity: { message: string; hour: number; events: number; averagePerHour: number }[];
}

function isUnavailable(state: StateLike): boolean {
  return state.state === 'unavailable' || state.state === 'unknown';
}

function countBy<T>(items: T[], keyOf: (item: T) => string): Map<string, number> {
  const map = new Map<string, number>();
  for (const item of items) {
    const key = keyOf(item);
    if (!key) continue;
    map.set(key, (map.get(key) || 0) + 1);
  }
  return map;
}

export function computeInsights(
  activities: ActivityLike[],
  history: HistoryLike[],
  states: StateLike[],
  days = 7,
): Insights {
  const now = new Date();
  const since = now.getTime() - days * 24 * 60 * 60 * 1000;
  const recent = activities.filter((event) => new Date(event.timestamp).getTime() >= since);
  const recentHistory = history.filter((entry) => new Date(entry.timestamp).getTime() >= since);
  const todayKey = now.toDateString();

  const lightOns = recent.filter((event) => event.type === 'light_on');
  const motionOns = recent.filter((event) => event.type === 'motion_detected');
  const unavailableEvents = recent.filter((event) => event.type === 'device_unavailable');
  const executed = recentHistory.filter((entry) => entry.event === 'action_executed');
  const failed = recentHistory.filter((entry) => entry.event === 'action_failed');

  const lightCounts = countBy(lightOns, (event) => event.entityId);
  const motionCounts = countBy(motionOns, (event) => event.entityId);
  const unavailableCounts = countBy(unavailableEvents, (event) => event.entityId);

  const names = new Map<string, string>();
  for (const event of recent) {
    if (event.entityId) names.set(event.entityId, event.entityName || event.entityId);
  }

  const topLights = [...lightCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([entityId, count]) => ({
      entityId,
      entityName: names.get(entityId) || entityId,
      count,
    }));

  const topMotionSensors = [...motionCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([entityId, count]) => ({
      entityId,
      entityName: names.get(entityId) || entityId,
      count,
    }));

  // Current availability from Home Assistant, plus how often NEXA saw it drop
  const deviceStates = states.filter((state) => {
    const domain = state.entity_id.split('.')[0] ?? '';
    return ['light', 'switch', 'sensor', 'binary_sensor', 'cover', 'climate', 'fan', 'lock'].includes(
      domain,
    );
  });
  const unavailableDevices = deviceStates
    .filter(isUnavailable)
    .map((state) => ({
      entityId: state.entity_id,
      entityName: state.attributes?.friendly_name || state.entity_id,
      count: unavailableCounts.get(state.entity_id) || 0,
    }));

  const automationStats = new Map<
    string,
    { automationName: string; executed: number; failed: number; lastRun: string | null }
  >();
  for (const entry of recentHistory) {
    if (!entry.automationId) continue;
    const existing = automationStats.get(entry.automationId) || {
      automationName: entry.automationName,
      executed: 0,
      failed: 0,
      lastRun: null,
    };
    if (entry.event === 'action_executed') existing.executed += 1;
    if (entry.event === 'action_failed') existing.failed += 1;
    const entryTime = new Date(entry.timestamp).getTime();
    const lastRunTime = existing.lastRun ? new Date(existing.lastRun).getTime() : 0;
    if (entryTime > lastRunTime) existing.lastRun = entry.timestamp;
    automationStats.set(entry.automationId, existing);
  }

  const frequentlyTriggeredAutomations = [...automationStats.entries()]
    .sort((a, b) => b[1].executed - a[1].executed)
    .slice(0, 5)
    .map(([automationId, stats]) => ({ automationId, ...stats }));

  const todayActivities = recent.filter((event) => new Date(event.timestamp).toDateString() === todayKey);
  const dailySummary = {
    date: now.toISOString().slice(0, 10),
    motionEvents: todayActivities.filter((event) => event.type === 'motion_detected').length,
    lightChanges: todayActivities.filter(
      (event) => event.type === 'light_on' || event.type === 'light_off',
    ).length,
    unavailableEvents: todayActivities.filter((event) => event.type === 'device_unavailable').length,
    automationActions: recentHistory.filter(
      (entry) =>
        entry.event === 'action_executed' &&
        new Date(entry.timestamp).toDateString() === todayKey,
    ).length,
  };

  // Unusual activity: today's busiest hour compared with the 7-day hourly average.
  const hourly = new Array(24).fill(0);
  for (const event of recent) {
    const date = new Date(event.timestamp);
    if (Number.isNaN(date.getTime())) continue;
    hourly[date.getHours()] += 1;
  }
  const averagePerHour = recent.length / (days * 24);
  const unusualActivity: Insights['unusualActivity'] = [];
  const busiestHour = hourly.indexOf(Math.max(...hourly));
  if (hourly[busiestHour] >= 5 && hourly[busiestHour] >= averagePerHour * 6) {
    unusualActivity.push({
      message: `Unusually high activity at ${String(busiestHour).padStart(2, '0')}:00 compared with the ${days}-day average.`,
      hour: busiestHour,
      events: hourly[busiestHour],
      averagePerHour: Math.round(averagePerHour * 10) / 10,
    });
  }

  return {
    periodDays: days,
    generatedAt: now.toISOString(),
    activitiesAnalyzed: recent.length,
    topLights,
    topMotionSensors,
    unavailableDevices,
    frequentlyTriggeredAutomations,
    dailySummary,
    unusualActivity,
  };
}

export function computeSuggestions(
  activities: ActivityLike[],
  history: HistoryLike[],
  states: StateLike[],
  automations: AutomationLike[],
  days = 7,
): Suggestion[] {
  const now = new Date();
  const since = now.getTime() - days * 24 * 60 * 60 * 1000;
  const recent = activities.filter((event) => new Date(event.timestamp).getTime() >= since);
  const recentHistory = history.filter((entry) => new Date(entry.timestamp).getTime() >= since);
  const statesById = new Map(states.map((state) => [state.entity_id, state]));
  const suggestions: Suggestion[] = [];

  const unavailableCounts = countBy(
    recent.filter((event) => event.type === 'device_unavailable'),
    (event) => event.entityId,
  );
  for (const [entityId, count] of [...unavailableCounts.entries()].sort((a, b) => b[1] - a[1])) {
    if (count < 2) continue;
    const name = statesById.get(entityId)?.attributes?.friendly_name || entityId;
    suggestions.push({
      id: `unavailable-${entityId}`,
      title: `${name} keeps becoming unavailable`,
      explanation: `NEXA recorded ${count} unavailable events for this device in the last ${days} days.`,
      supportingData: `${count} device_unavailable events (${days}-day activity history)`,
      suggestedAction: 'Check the device power, network connection and Home Assistant integration.',
      source: 'measured',
    });
    if (suggestions.length >= 4) break;
  }

  const lightOnCounts = countBy(
    recent.filter((event) => event.type === 'light_on'),
    (event) => event.entityId,
  );
  for (const [entityId, count] of [...lightOnCounts.entries()].sort((a, b) => b[1] - a[1])) {
    if (count < 3) continue;
    const state = statesById.get(entityId);
    if (!state || state.state !== 'on') continue;
    const name = state.attributes?.friendly_name || entityId;
    suggestions.push({
      id: `light-on-${entityId}`,
      title: `${name} is often left ON`,
      explanation: `The light was turned on ${count} times in the last ${days} days and is still on now.`,
      supportingData: `${count} light_on events; current state: on`,
      suggestedAction: 'Create a schedule or a turn-off automation with a cooldown for this light.',
      source: 'measured',
    });
    break;
  }

  const hourCounts = new Array(24).fill(0);
  for (const event of recent.filter((entry) => entry.type === 'light_on')) {
    const date = new Date(event.timestamp);
    if (!Number.isNaN(date.getTime())) hourCounts[date.getHours()] += 1;
  }
  const peakHour = hourCounts.indexOf(Math.max(...hourCounts));
  if (hourCounts[peakHour] >= 3) {
    suggestions.push({
      id: `schedule-${peakHour}`,
      title: `A schedule around ${String(peakHour).padStart(2, '0')}:00 may help`,
      explanation: `Most light changes happened around this hour (${hourCounts[peakHour]} light_on events in ${days} days).`,
      supportingData: `${hourCounts[peakHour]} light_on events at hour ${String(peakHour).padStart(2, '0')}`,
      suggestedAction: 'Add a recurring schedule for this time and review it after a few days.',
      source: 'measured',
    });
  }

  const automationExecutions = new Map<string, { name: string; count: number; failures: number }>();
  for (const entry of recentHistory) {
    if (entry.automationId.startsWith('schedule:')) continue;
    const existing = automationExecutions.get(entry.automationId) || {
      name: entry.automationName,
      count: 0,
      failures: 0,
    };
    if (entry.event === 'action_executed') existing.count += 1;
    if (entry.event === 'action_failed') existing.failures += 1;
    automationExecutions.set(entry.automationId, existing);
  }
  for (const [automationId, stats] of automationExecutions) {
    if (stats.count < 5) continue;
    suggestions.push({
      id: `automation-${automationId}`,
      title: `"${stats.name}" runs often`,
      explanation: `This automation executed ${stats.count} actions in the last ${days} days.`,
      supportingData: `${stats.count} action_executed records; ${stats.failures} failures`,
      suggestedAction: 'Review its cooldown and conditions to prevent unnecessary runs.',
      source: 'measured',
    });
    break;
  }

  const motionCounts = countBy(
    recent.filter((event) => event.type === 'motion_detected'),
    (event) => event.entityId,
  );
  for (const [entityId, count] of [...motionCounts.entries()].sort((a, b) => b[1] - a[1])) {
    if (count < 10) continue;
    const hasAutomation = automations.some(
      (rule) => rule.enabled && rule.trigger.entityId === entityId,
    );
    if (hasAutomation) continue;
    const name = statesById.get(entityId)?.attributes?.friendly_name || entityId;
    suggestions.push({
      id: `motion-${entityId}`,
      title: `No automation uses ${name}`,
      explanation: `The sensor detected motion ${count} times in the last ${days} days, but no enabled automation listens to it.`,
      supportingData: `${count} motion_detected events; 0 enabled automations use this sensor`,
      suggestedAction: 'Create a motion-based automation from the Automations page.',
      source: 'measured',
    });
    break;
  }

  return suggestions.slice(0, 5);
}
