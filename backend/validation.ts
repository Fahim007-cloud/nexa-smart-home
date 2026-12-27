import { z } from 'zod';
import {
  AUDIT_ACTOR_TYPES,
  AUDIT_CATEGORIES,
  AUDIT_EVENT_TYPES,
  AUDIT_RESULTS,
  AUDIT_SEVERITIES,
  SECURITY_ALERT_SEVERITIES,
  SECURITY_ALERT_TYPES,
} from './auditTypes.js';

// Request validation schemas (Zod). Invalid input is rejected with 400 before
// reaching route logic. Valid request shapes and response formats are unchanged.

const HHMM_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const LIGHT_ENTITY_PATTERN = /^light\.[a-z0-9_]+$/;
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const LIGHT_CONTROL_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export interface ParseSuccess<T> {
  ok: true;
  data: T;
}
export interface ParseFailure {
  ok: false;
  error: string;
}
export type ParseResult<T> = ParseSuccess<T> | ParseFailure;

export function parseWith<S extends z.ZodType>(
  schema: S,
  input: unknown,
): { ok: true; data: z.infer<S> } | ParseFailure {
  const result = schema.safeParse(input);
  if (result.success) return { ok: true, data: result.data };
  const issue = result.error.issues[0];
  return { ok: false, error: issue?.message || 'Invalid request' };
}

// Convert a number or numeric string into a finite number. Booleans, null,
// empty strings and non-numeric strings are rejected instead of coerced.
function numberFromInput(inner: z.ZodNumber, fallback?: number) {
  return z.preprocess((value) => {
    if ((value === undefined || value === null) && fallback !== undefined) return fallback;
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && value.trim() !== '') return Number(value);
    return Number.NaN;
  }, inner);
}

// Empty body check: accepts no body (undefined/null) or an empty JSON object.
export const emptyBodySchema = z.preprocess(
  (value) => (value === undefined || value === null ? {} : value),
  z.object({}).strict(),
);

export const emptyQuerySchema = z.preprocess((value) => value ?? {}, z.object({}).strict());

// ===== Auth =====

export const loginBodySchema = z.object({
  email: z
    .string({ error: 'Email and password are required' })
    .trim()
    .toLowerCase()
    .min(1, 'Email and password are required')
    .max(254, 'Email and password are required')
    .email('Invalid email or password'),
  password: z
    .string({ error: 'Email and password are required' })
    .trim()
    .min(1, 'Email and password are required')
    .max(200, 'Email and password are required'),
});

const MFA_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;
const MFA_CODE_PATTERN = /^[A-Za-z0-9-]{6,32}$/;

export const mfaVerifyBodySchema = z.object({
  mfaToken: z
    .string({ error: 'Verification challenge and code are required' })
    .trim()
    .regex(MFA_CHALLENGE_PATTERN, 'Invalid verification challenge'),
  code: z
    .string({ error: 'Verification code is required' })
    .trim()
    .min(6, 'Verification code is required')
    .max(32, 'Verification code is required')
    .regex(MFA_CODE_PATTERN, 'Invalid verification code'),
});

export const mfaEnrollConfirmBodySchema = z.object({
  code: z
    .string({ error: 'Enter the 6-digit code from your authenticator app' })
    .trim()
    .regex(/^\d{6}$/, 'Enter the 6-digit code from your authenticator app'),
});

export const mfaDisableBodySchema = z.object({
  password: z
    .string({ error: 'Password and verification code are required' })
    .trim()
    .min(1, 'Password and verification code are required')
    .max(200, 'Password and verification code are required'),
  code: z
    .string({ error: 'Password and verification code are required' })
    .trim()
    .min(6, 'Password and verification code are required')
    .max(32, 'Password and verification code are required')
    .regex(MFA_CODE_PATTERN, 'Invalid verification code'),
});

// ===== Shared params =====

export const lightEntityParamsSchema = z.object({
  entity_id: z.string().regex(LIGHT_ENTITY_PATTERN, 'Invalid light entity id'),
});

export const idParamsSchema = z.object({
  id: z.string().regex(SAFE_ID_PATTERN, 'Invalid id'),
});

// ===== Light control (optional body: state, brightness, key) =====
// The current frontend sends no body; these optional fields are validated for
// callers that supply light control parameters.

export const lightControlBodySchema = z.preprocess(
  (value) => (value === undefined || value === null ? {} : value),
  z
    .object({
      state: z.enum(['on', 'off']).optional(),
      brightness: numberFromInput(
        z.number({ error: 'Brightness must be between 1 and 100 percent' }).finite('Brightness must be between 1 and 100 percent').min(1, 'Brightness must be between 1 and 100 percent').max(100, 'Brightness must be between 1 and 100 percent'),
      ).optional(),
      idempotencyKey: z.string().trim().regex(LIGHT_CONTROL_KEY_PATTERN, 'Invalid idempotency key').optional(),
    })
    .strict(),
);

// ===== Timers =====

const optionalIdSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().regex(SAFE_ID_PATTERN, 'Invalid id').optional(),
);

const timerDelaySchema = numberFromInput(
  z
    .number({ error: 'delayMinutes must be between 1 and 1440' })
    .finite('delayMinutes must be between 1 and 1440')
    .min(1, 'delayMinutes must be between 1 and 1440')
    .max(1440, 'delayMinutes must be between 1 and 1440'),
);

export const timerBodySchema = z.object({
  id: optionalIdSchema,
  lightId: z
    .string({ error: 'lightId and lightName are required' })
    .trim()
    .min(1, 'lightId and lightName are required')
    .max(255, 'lightId is too long'),
  lightName: z
    .string({ error: 'lightId and lightName are required' })
    .trim()
    .min(1, 'lightId and lightName are required')
    .max(200, 'lightName is too long'),
  room: z.preprocess((value) => (value === null ? undefined : value), z.string().trim().max(120, 'room is too long').optional()),
  delayMinutes: timerDelaySchema,
  isEnabled: z.boolean({ error: 'isEnabled must be a boolean' }).optional(),
});

// ===== Automations =====

const TRIGGER_TYPES = [
  'motion_detected',
  'motion_cleared',
  'light_on',
  'light_off',
  'device_available',
  'device_unavailable',
  'time',
  'sunrise',
  'sunset',
] as const;
const ACTION_TYPES = ['turn_on', 'turn_off', 'toggle', 'set_brightness', 'activate_scene'] as const;

function triggerEntitySchema(type: (typeof TRIGGER_TYPES)[number]) {
  const label = type.replace('_', ' ');
  const message = `The ${label} trigger needs an entity`;
  return z.object({
    type: z.literal(type),
    entityId: z
      .string({ error: message })
      .trim()
      .min(1, message)
      .max(255, message)
      .refine((value) => value.includes('.'), { message }),
    entityName: z.string().trim().max(200).optional(),
  });
}

const timeTriggerSchema = z.object({
  type: z.literal('time'),
  time: z
    .string({ error: 'Time trigger needs a time in HH:MM format' })
    .regex(HHMM_PATTERN, 'Time trigger needs a time in HH:MM format'),
});

const triggerSchema = z.discriminatedUnion('type', [
  triggerEntitySchema('motion_detected'),
  triggerEntitySchema('motion_cleared'),
  triggerEntitySchema('light_on'),
  triggerEntitySchema('light_off'),
  triggerEntitySchema('device_available'),
  triggerEntitySchema('device_unavailable'),
  timeTriggerSchema,
  z.object({ type: z.literal('sunrise') }),
  z.object({ type: z.literal('sunset') }),
]);

const hhmm = (message: string) => z.string({ error: message }).regex(HHMM_PATTERN, message);

const daysSchema = (message: string) =>
  z.preprocess(
    (value) =>
      Array.isArray(value)
        ? value.filter((day) => Number.isInteger(day) && (day as number) >= 0 && (day as number) <= 6)
        : [],
    z.array(z.number().int().min(0).max(6), { error: message }).min(1, message).max(7, message),
  );

function stateConditionSchema(type: 'light_state' | 'motion_state') {
  const label = type.replace('_', ' ');
  return z.object({
    type: z.literal(type),
    entityId: z
      .string({ error: `${label} condition needs an entity` })
      .trim()
      .min(1, `${label} condition needs an entity`)
      .max(255, `${label} condition needs an entity`)
      .refine((value) => value.includes('.'), { message: `${label} condition needs an entity` }),
    entityName: z.string().trim().max(200).optional(),
    state: z.enum(['on', 'off'], { error: `${label} condition state must be "on" or "off"` }),
  });
}

const conditionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('time_range'),
    start: hhmm('Time range condition needs a start time in HH:MM format'),
    end: hhmm('Time range condition needs an end time in HH:MM format'),
  }),
  z.object({
    type: z.literal('day_of_week'),
    days: daysSchema('Day of week condition needs at least one day'),
  }),
  stateConditionSchema('light_state'),
  stateConditionSchema('motion_state'),
  z.object({
    type: z.literal('availability'),
    entityId: z
      .string({ error: 'Availability condition needs an entity' })
      .trim()
      .min(1, 'Availability condition needs an entity')
      .max(255, 'Availability condition needs an entity')
      .refine((value) => value.includes('.'), { message: 'Availability condition needs an entity' }),
    entityName: z.string().trim().max(200).optional(),
    state: z.enum(['available', 'unavailable'], {
      error: 'Availability condition state must be "available" or "unavailable"',
    }),
  }),
  z.object({
    type: z.literal('sun'),
    state: z.enum(['above_horizon', 'below_horizon'], {
      error: 'Sun condition state must be "above_horizon" or "below_horizon"',
    }),
  }),
]);

const brightnessSchema = numberFromInput(
  z
    .number({ error: 'Brightness must be between 1 and 100 percent' })
    .finite('Brightness must be between 1 and 100 percent')
    .min(1, 'Brightness must be between 1 and 100 percent')
    .max(100, 'Brightness must be between 1 and 100 percent'),
);

function targetEntitySchema(type: (typeof ACTION_TYPES)[number], prefix: 'light.' | 'scene.') {
  const message = `Action ${type.replace('_', ' ')} needs a target entity`;
  return z
    .string({ error: message })
    .trim()
    .min(1, message)
    .max(255, message)
    .superRefine((value, ctx) => {
      if (!value.includes('.')) {
        ctx.addIssue({ code: 'custom', message });
        return;
      }
      if (prefix === 'scene.' && !value.startsWith('scene.')) {
        ctx.addIssue({ code: 'custom', message: `${value} is not a scene entity` });
      }
      if (prefix === 'light.' && !value.startsWith('light.')) {
        ctx.addIssue({ code: 'custom', message: `${value} is not a light entity` });
      }
    });
}

const actionEntitySchema = (type: 'turn_on' | 'turn_off' | 'toggle') =>
  z.object({
    type: z.literal(type),
    entityId: targetEntitySchema(type, 'light.'),
    entityName: z.string().trim().max(200).optional(),
  });

const brightnessActionSchema = z.object({
  type: z.literal('set_brightness'),
  entityId: targetEntitySchema('set_brightness', 'light.'),
  entityName: z.string().trim().max(200).optional(),
  brightness: brightnessSchema,
});

const sceneActionSchema = z.object({
  type: z.literal('activate_scene'),
  entityId: targetEntitySchema('activate_scene', 'scene.'),
  entityName: z.string().trim().max(200).optional(),
});

const actionSchema = z.discriminatedUnion('type', [
  actionEntitySchema('turn_on'),
  actionEntitySchema('turn_off'),
  actionEntitySchema('toggle'),
  brightnessActionSchema,
  sceneActionSchema,
]);

const cooldownSchema = numberFromInput(
  z
    .number({ error: 'Cooldown must be between 0 and 3600 seconds' })
    .finite('Cooldown must be between 0 and 3600 seconds')
    .min(0, 'Cooldown must be between 0 and 3600 seconds')
    .max(3600, 'Cooldown must be between 0 and 3600 seconds'),
);

const automationNameSchema = z
  .string({ error: 'Automation name is required' })
  .trim()
  .min(1, 'Automation name is required')
  .max(80, 'Automation name is too long (max 80 characters)');

const descriptionSchema = z.preprocess(
  (value) => (value === null ? undefined : value),
  z
    .string({ error: 'Description must be text' })
    .trim()
    .max(500, 'Description is too long (max 500 characters)')
    .optional(),
);

const legacyAutomationSchema = z.object({
  id: optionalIdSchema,
  name: automationNameSchema,
  description: descriptionSchema,
  entityId: z.string({ error: 'The automation trigger needs an entity' }).trim().min(1, 'The automation trigger needs an entity').max(255),
  entityName: z.string().trim().max(200).optional(),
  triggerState: z.enum(['on', 'off'], { error: 'triggerState must be "on" or "off"' }),
  actionLightId: z.string({ error: 'Action needs a target entity' }).trim().min(1, 'Action needs a target entity').max(255),
  actionLightName: z.string().trim().max(200).optional(),
  enabled: z.boolean({ error: 'enabled must be a boolean' }).optional(),
  isEnabled: z.boolean({ error: 'isEnabled must be a boolean' }).optional(),
  cooldownSeconds: cooldownSchema.optional(),
  cooldown: cooldownSchema.optional(),
});

const modernAutomationSchema = z.object({
  id: optionalIdSchema,
  name: automationNameSchema,
  description: descriptionSchema,
  enabled: z.boolean({ error: 'enabled must be a boolean' }).optional(),
  isEnabled: z.boolean({ error: 'isEnabled must be a boolean' }).optional(),
  trigger: triggerSchema,
  conditions: z
    .array(conditionSchema, { error: 'Conditions must be a list' })
    .max(10, 'Too many conditions (max 10)')
    .optional(),
  actions: z
    .array(actionSchema, { error: 'Automation needs at least one action' })
    .min(1, 'Automation needs at least one action')
    .max(10, 'Too many actions (max 10)'),
  cooldownSeconds: cooldownSchema.optional(),
  cooldown: cooldownSchema.optional(),
});

export const automationBodySchema = z.union([legacyAutomationSchema, modernAutomationSchema]);

// ===== Schedules =====

export const scheduleBodySchema = z.object({
  id: optionalIdSchema,
  name: z
    .string({ error: 'Schedule name is required' })
    .trim()
    .min(1, 'Schedule name is required')
    .max(80, 'Schedule name is too long (max 80 characters)'),
  lightId: z
    .string({ error: 'Schedule needs a light entity' })
    .trim()
    .min(1, 'Schedule needs a light entity')
    .max(255, 'Schedule needs a light entity')
    .refine((value) => value.startsWith('light.'), 'Schedule needs a light entity'),
  lightName: z.string().trim().max(200).optional(),
  action: z.enum(['on', 'off'], { error: 'Schedule action must be "on" or "off"' }),
  time: hhmm('Schedule time must be in HH:MM format'),
  days: z.preprocess(
    (value) =>
      Array.isArray(value)
        ? value.filter((day) => Number.isInteger(day) && (day as number) >= 0 && (day as number) <= 6)
        : [0, 1, 2, 3, 4, 5, 6],
    z.array(z.number().int().min(0).max(6), { error: 'Schedule needs at least one day' }).min(1, 'Schedule needs at least one day').max(7),
  ),
  enabled: z.boolean({ error: 'enabled must be a boolean' }).optional(),
});

export const enableBodySchema = z.object({
  enabled: z.boolean({ error: 'enabled must be a boolean' }),
});

// ===== Manual overrides =====

export const overrideBodySchema = z.object({
  entityId: z
    .string({ error: 'entityId is required' })
    .trim()
    .min(1, 'entityId is required')
    .max(255, 'entityId is required')
    .refine((value) => value.includes('.'), 'entityId is required'),
  entityName: z.string().trim().max(200).optional(),
  minutes: numberFromInput(
    z
      .number({ error: 'Override minutes must be between 1 and 1440' })
      .finite('Override minutes must be between 1 and 1440')
      .min(1, 'Override minutes must be between 1 and 1440')
      .max(1440, 'Override minutes must be between 1 and 1440'),
    15,
  ),
});

// ===== History and activity query params =====

const optionalQueryString = (maxLength: number) =>
  z.preprocess(
    (value) => (typeof value === 'string' ? value : ''),
    z.string().trim().max(maxLength, 'Search text is too long'),
  );

function clampedLimitQuery(fallback: number, max: number) {
  return z.preprocess((value) => {
    const rawValue = Array.isArray(value) ? value[0] : value;
    if (rawValue === undefined || rawValue === null || (typeof rawValue === 'string' && rawValue.trim() === '')) return fallback;
    const parsed = Number(rawValue);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(1, Math.floor(parsed)));
  }, z.number().int().min(1).max(max));
}

export const historyQuerySchema = z.object({
  automationId: optionalQueryString(128),
  event: optionalQueryString(64),
  result: optionalQueryString(32),
  search: optionalQueryString(200),
  limit: clampedLimitQuery(500, 2000),
});

export const activityQuerySchema = z.object({
  type: optionalQueryString(64),
  limit: clampedLimitQuery(2000, 2000),
});

// ===== AI assistant =====

const chatMessageSchema = z.object({
  role: z.enum(['user', 'assistant'], { error: 'Only user and assistant messages are allowed' }),
  content: z
    .string({ error: 'Each message must have text up to 2000 characters' })
    .trim()
    .min(1, 'Each message must have text up to 2000 characters')
    .max(2000, 'Each message must have text up to 2000 characters'),
});

export const aiChatBodySchema = z.object({
  messages: z
    .array(chatMessageSchema, { error: 'messages must contain 1 to 30 messages' })
    .min(1, 'messages must contain 1 to 30 messages')
    .max(30, 'messages must contain 1 to 30 messages'),
});

export const aiExecuteBodySchema = z.object({
  token: z
    .string({ error: 'This confirmation expired or is unknown. Ask again.' })
    .trim()
    .min(1, 'This confirmation expired or is unknown. Ask again.')
    .max(200, 'This confirmation expired or is unknown. Ask again.'),
});

export const aiAutomationBodySchema = z.object({
  description: z
    .string({ error: 'Describe the automation in 8 to 500 characters' })
    .trim()
    .min(8, 'Describe the automation in 8 to 500 characters')
    .max(500, 'Describe the automation in 8 to 500 characters'),
});

// ===== Stage 4 audit API =====

const AUDIT_DATE_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|z|[+-]\d{2}:\d{2}))?$/;

// Parse an ISO 8601 date or timestamp into UTC milliseconds. Date-only values
// use the start or end of that UTC day depending on endOfDay. Returns null for
// malformed strings or impossible calendar dates/times.
export function parseAuditDateBound(value: string, endOfDay: boolean): number | null {
  const match = AUDIT_DATE_PATTERN.exec(value.trim());
  if (!match) return null;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, msText, zoneText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day
  ) {
    return null;
  }

  if (hourText === undefined) {
    return Date.UTC(year, month - 1, day, endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0, endOfDay ? 999 : 0);
  }

  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText ?? '0');
  const millisecond = Number((msText ?? '0').padEnd(3, '0'));
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (zoneText && zoneText.length === 6) {
    const offsetHours = Number(zoneText.slice(1, 3));
    const offsetMinutes = Number(zoneText.slice(4, 6));
    if (offsetHours > 23 || offsetMinutes > 59) return null;
  }

  const normalized = `${yearText}-${monthText}-${dayText}T${hourText}:${minuteText}:${secondText ?? '00'}.${String(millisecond).padStart(3, '0')}${(zoneText || 'Z').toUpperCase()}`;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

const auditDateQuery = z
  .string({ error: 'Invalid date' })
  .trim()
  .min(1, 'Invalid date')
  .max(64, 'Invalid date')
  .refine((value) => parseAuditDateBound(value, false) !== null, 'Invalid date (use ISO 8601, for example 2026-12-16 or 2026-12-16T10:00:00Z)');

function strictPositiveIntQuery(fallback: number, max: number) {
  return z.preprocess((value) => {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value !== 'string' && typeof value !== 'number') return Number.NaN;
    return Number(value);
  }, z.number({ error: 'Invalid pagination value' }).int('Invalid pagination value').min(1, 'Invalid pagination value').max(max, `Pagination value must be at most ${max}`));
}

function validateAuditDateOrder(data: { from?: string | undefined; to?: string | undefined }): boolean {
  if (!data.from || !data.to) return true;
  const fromMs = parseAuditDateBound(data.from, false);
  const toMs = parseAuditDateBound(data.to, true);
  if (fromMs === null || toMs === null) return false;
  return fromMs <= toMs;
}

const auditDateOrderMessage = { message: '"from" must be before or equal to "to"', path: ['from'] };

export const auditEventsQuerySchema = z
  .object({
    eventType: z.enum(AUDIT_EVENT_TYPES, { error: 'Invalid event type' }).optional(),
    severity: z.enum(AUDIT_SEVERITIES, { error: 'Invalid severity' }).optional(),
    category: z.enum(AUDIT_CATEGORIES, { error: 'Invalid category' }).optional(),
    actorType: z.enum(AUDIT_ACTOR_TYPES, { error: 'Invalid actor type' }).optional(),
    result: z.enum(AUDIT_RESULTS, { error: 'Invalid result' }).optional(),
    from: auditDateQuery.optional(),
    to: auditDateQuery.optional(),
    page: strictPositiveIntQuery(1, 100_000),
    pageSize: strictPositiveIntQuery(50, 100),
  })
  .strict()
  .refine(validateAuditDateOrder, auditDateOrderMessage);

export const auditAlertsQuerySchema = z
  .object({
    alertType: z.enum(SECURITY_ALERT_TYPES, { error: 'Invalid alert type' }).optional(),
    severity: z.enum(SECURITY_ALERT_SEVERITIES, { error: 'Invalid severity' }).optional(),
    from: auditDateQuery.optional(),
    to: auditDateQuery.optional(),
    page: strictPositiveIntQuery(1, 100_000),
    pageSize: strictPositiveIntQuery(50, 100),
  })
  .strict()
  .refine(validateAuditDateOrder, auditDateOrderMessage);

export const auditAlertSummaryQuerySchema = z
  .object({
    from: auditDateQuery.optional(),
    to: auditDateQuery.optional(),
  })
  .strict()
  .refine(validateAuditDateOrder, auditDateOrderMessage);
