// Stage 4 security audit types, event catalogue, severities and alert types.
// Pure types/constants only: no Redis or Express imports here.

export const AUDIT_SEVERITIES = ['INFO', 'WARN', 'ERROR', 'CRITICAL'] as const;
export type AuditSeverity = (typeof AUDIT_SEVERITIES)[number];

export const AUDIT_RESULTS = ['SUCCESS', 'FAILURE', 'REJECTED'] as const;
export type AuditResult = (typeof AUDIT_RESULTS)[number];

export const AUDIT_CATEGORIES = [
  'auth',
  'session',
  'device',
  'automation',
  'schedule',
  'timer',
  'override',
  'ai',
  'activity',
  'security',
] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];

export const AUDIT_ACTOR_TYPES = ['admin', 'ai', 'automation', 'scheduler', 'system'] as const;
export type AuditActorType = (typeof AUDIT_ACTOR_TYPES)[number];

export const AUDIT_EVENT_TYPES = [
  // Authentication
  'auth.login.success',
  'auth.login.failed',
  'auth.account.locked',
  'auth.logout.success',
  'auth.token.invalid',
  'auth.token.revoked',
  // Stage 5 MFA and refresh-token rotation
  'auth.mfa.challenge.issued',
  'auth.mfa.enrollment.started',
  'auth.mfa.enrollment.confirmed',
  'auth.mfa.verify.success',
  'auth.mfa.verify.failed',
  'auth.mfa.locked',
  'auth.mfa.recovery.used',
  'auth.mfa.disabled',
  'auth.refresh.rotated',
  'auth.refresh.failed',
  'auth.refresh.reuse_detected',
  'security.store.failure',
  // Session security
  'session.ws_ticket.issued',
  'session.ws_auth.failure',
  'session.ws_connection.rejected',
  'session.ws_ticket.reuse_suspected',
  'session.revoked',
  // Device control
  'device.light.on',
  'device.light.off',
  'device.light.unauthorized',
  'device.light.invalid_entity',
  'device.light.control_failed',
  // Automations
  'automation.created',
  'automation.updated',
  'automation.deleted',
  'automation.enabled',
  'automation.disabled',
  'automation.execution.success',
  'automation.execution.failure',
  'automation.rejected',
  'automation.history.cleared',
  // F4: Schedules
  'schedule.created',
  'schedule.updated',
  'schedule.enabled',
  'schedule.disabled',
  'schedule.deleted',
  'schedule.execution.success',
  'schedule.execution.failure',
  'schedule.execution.rejected',
  'schedule.rejected',
  // F4: Timers
  'timer.created',
  'timer.updated',
  'timer.cancelled',
  'timer.execution.success',
  'timer.execution.failure',
  'timer.execution.rejected',
  'timer.rollback.failure',
  'timer.rejected',
  // F4: Manual overrides
  'override.created',
  'override.updated',
  'override.deleted',
  'override.expired',
  'override.rollback.failure',
  'override.rejected',
  // F4: AI actions and proposals
  'ai.proposal.created',
  'ai.proposal.confirmed',
  'ai.proposal.rejected',
  'ai.action.executed',
  'ai.action.failed',
  'ai.action.rejected',
  // F4: Activity history deletion
  'activity.cleared',
  // Security
  'security.rate_limit.exceeded',
  'security.invalid_input',
  'security.auth_failures.repeated',
  'security.request.suspicious',
] as const;
export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];

export const AUDIT_SEVERITY_BY_TYPE: Record<AuditEventType, AuditSeverity> = {
  'auth.login.success': 'INFO',
  'auth.login.failed': 'WARN',
  'auth.account.locked': 'WARN',
  'auth.logout.success': 'INFO',
  'auth.token.invalid': 'WARN',
  'auth.token.revoked': 'WARN',
  'auth.mfa.challenge.issued': 'INFO',
  'auth.mfa.enrollment.started': 'INFO',
  'auth.mfa.enrollment.confirmed': 'INFO',
  'auth.mfa.verify.success': 'INFO',
  'auth.mfa.verify.failed': 'WARN',
  'auth.mfa.locked': 'WARN',
  'auth.mfa.recovery.used': 'WARN',
  'auth.mfa.disabled': 'WARN',
  'auth.refresh.rotated': 'INFO',
  'auth.refresh.failed': 'WARN',
  'auth.refresh.reuse_detected': 'ERROR',
  'security.store.failure': 'CRITICAL',

  'session.ws_ticket.issued': 'INFO',
  'session.ws_auth.failure': 'WARN',
  'session.ws_connection.rejected': 'WARN',
  'session.ws_ticket.reuse_suspected': 'WARN',
  'session.revoked': 'INFO',

  'device.light.on': 'INFO',
  'device.light.off': 'INFO',
  'device.light.unauthorized': 'WARN',
  'device.light.invalid_entity': 'WARN',
  'device.light.control_failed': 'ERROR',

  'automation.created': 'INFO',
  'automation.updated': 'INFO',
  'automation.deleted': 'INFO',
  'automation.enabled': 'INFO',
  'automation.disabled': 'INFO',
  'automation.execution.success': 'INFO',
  'automation.execution.failure': 'ERROR',
  'automation.rejected': 'WARN',
  'automation.history.cleared': 'INFO',

  'schedule.created': 'INFO',
  'schedule.updated': 'INFO',
  'schedule.enabled': 'INFO',
  'schedule.disabled': 'INFO',
  'schedule.deleted': 'INFO',
  'schedule.execution.success': 'INFO',
  'schedule.execution.failure': 'ERROR',
  'schedule.execution.rejected': 'WARN',
  'schedule.rejected': 'WARN',

  'timer.created': 'INFO',
  'timer.updated': 'INFO',
  'timer.cancelled': 'INFO',
  'timer.execution.success': 'INFO',
  'timer.execution.failure': 'ERROR',
  'timer.execution.rejected': 'WARN',
  'timer.rollback.failure': 'ERROR',
  'timer.rejected': 'WARN',

  'override.created': 'INFO',
  'override.updated': 'INFO',
  'override.deleted': 'INFO',
  'override.expired': 'INFO',
  'override.rollback.failure': 'ERROR',
  'override.rejected': 'WARN',

  'ai.proposal.created': 'INFO',
  'ai.proposal.confirmed': 'INFO',
  'ai.proposal.rejected': 'WARN',
  'ai.action.executed': 'INFO',
  'ai.action.failed': 'ERROR',
  'ai.action.rejected': 'WARN',

  'activity.cleared': 'INFO',

  'security.rate_limit.exceeded': 'WARN',
  'security.invalid_input': 'WARN',
  'security.auth_failures.repeated': 'ERROR',
  'security.request.suspicious': 'WARN',
};

export type AuditMetadataValue = string | number | boolean | null;

export interface AuditEvent {
  id: string;
  timestamp: string;
  eventType: AuditEventType;
  category: AuditCategory;
  severity: AuditSeverity;
  requestId: string;
  actor?: string;
  actorType: AuditActorType;
  sessionId?: string;
  clientIp?: string;
  action: string;
  resourceId?: string;
  result: AuditResult;
  reasonCode?: string;
  metadata: Record<string, AuditMetadataValue>;
}

export function resolveAuditCategory(event: {
  eventType: AuditEventType;
  category?: AuditCategory | undefined;
}): AuditCategory {
  if (event.category) return event.category;
  const prefix = event.eventType.split('.')[0] || '';
  return (AUDIT_CATEGORIES as readonly string[]).includes(prefix)
    ? (prefix as AuditCategory)
    : 'security';
}

export function resolveAuditActorType(event: {
  actorType?: AuditActorType | undefined;
  actor?: string | undefined;
}): AuditActorType {
  if (event.actorType) return event.actorType;
  return event.actor ? 'admin' : 'system';
}

export const SECURITY_ALERT_SEVERITIES = ['WARN', 'ERROR', 'CRITICAL'] as const;
export type SecurityAlertSeverity = (typeof SECURITY_ALERT_SEVERITIES)[number];

export const SECURITY_ALERT_TYPES = [
  'alert.repeated_failed_login',
  'alert.account_locked',
  'alert.ws_ticket_reuse',
  'alert.repeated_unauthorized',
  'alert.security_store_failure',
  'alert.excessive_rate_limit',
  'alert.unexpected_auth_failures',
  'alert.refresh_token_reuse',
] as const;
export type SecurityAlertType = (typeof SECURITY_ALERT_TYPES)[number];

export const ALERT_SEVERITY_BY_TYPE: Record<SecurityAlertType, SecurityAlertSeverity> = {
  'alert.repeated_failed_login': 'ERROR',
  'alert.account_locked': 'WARN',
  'alert.ws_ticket_reuse': 'WARN',
  'alert.repeated_unauthorized': 'ERROR',
  'alert.security_store_failure': 'CRITICAL',
  'alert.excessive_rate_limit': 'WARN',
  'alert.unexpected_auth_failures': 'ERROR',
  'alert.refresh_token_reuse': 'ERROR',
};

export const ALERT_MESSAGE_BY_TYPE: Record<SecurityAlertType, string> = {
  'alert.repeated_failed_login': 'Repeated failed login attempts detected.',
  'alert.account_locked': 'Account temporarily locked after failed login attempts.',
  'alert.ws_ticket_reuse': 'Suspicious WebSocket ticket reuse detected.',
  'alert.repeated_unauthorized': 'Repeated unauthorized requests detected.',
  'alert.security_store_failure': 'Redis security store failure detected.',
  'alert.excessive_rate_limit': 'Excessive rate-limit violations detected.',
  'alert.unexpected_auth_failures': 'Unexpected repeated authentication failures detected.',
  'alert.refresh_token_reuse': 'Refresh-token reuse detected. The token family was revoked.',
};

export interface SecurityAlert {
  id: string;
  timestamp: string;
  alertType: SecurityAlertType;
  severity: SecurityAlertSeverity;
  message: string;
  requestId: string;
  count: number;
  threshold: number;
  windowSeconds: number;
  metadata?: Record<string, AuditMetadataValue>;
}
