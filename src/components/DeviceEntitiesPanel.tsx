import { ChevronDown } from 'lucide-react';
import type { DeviceEntityItem, InventoryAvailability } from '../services/homeAssistantService';
import { cn } from './ui';

const MOTION_CLASSES = new Set(['motion', 'occupancy', 'moving', 'presence']);
const DOOR_CLASSES = new Set(['door', 'window', 'garage_door', 'opening']);

function availabilityMeta(availability: InventoryAvailability): { label: string; className: string } {
  switch (availability) {
    case 'available':
      return {
        label: 'Available',
        className: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300',
      };
    case 'unavailable':
      return {
        label: 'Unavailable',
        className: 'border-white/10 bg-white/[0.04] text-white/45',
      };
    case 'unknown':
      return {
        label: 'Unknown',
        className: 'border-amber-400/30 bg-amber-400/10 text-amber-300',
      };
    default:
      return {
        label: 'Disabled',
        className: 'border-white/10 bg-white/[0.04] text-white/40',
      };
  }
}

function formatEntityState(entity: DeviceEntityItem): string {
  if (entity.availability === 'disabled' && entity.state === null) return 'Disabled';
  if (entity.state === null) return 'No state';
  if (entity.state === 'unavailable') return 'Unavailable';
  if (entity.state === 'unknown') return 'Unknown';
  if (entity.domain === 'binary_sensor') {
    const deviceClass = (entity.deviceClass || '').toLowerCase();
    if (DOOR_CLASSES.has(deviceClass)) {
      if (entity.state === 'on' || entity.state === 'open') return 'Open';
      if (entity.state === 'off' || entity.state === 'closed') return 'Closed';
    }
    if (MOTION_CLASSES.has(deviceClass) || entity.category === 'motion_occupancy') {
      if (entity.state === 'on') return 'Motion detected';
      if (entity.state === 'off') return 'Clear';
    }
    if (entity.state === 'on') return 'On';
    if (entity.state === 'off') return 'Off';
    return entity.state;
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(entity.state)) {
    const date = new Date(entity.state);
    if (!Number.isNaN(date.getTime())) {
      return date.toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    }
  }
  const numeric = Number(entity.state);
  if (entity.unit === '%' && Number.isFinite(numeric)) return `${Math.round(numeric)}%`;
  if (entity.unit) return `${entity.state} ${entity.unit}`;
  return entity.state;
}

function dedupeEntities(entities: DeviceEntityItem[]): DeviceEntityItem[] {
  const map = new Map<string, DeviceEntityItem>();
  for (const entity of entities) {
    if (!entity?.entityId || map.has(entity.entityId)) continue;
    map.set(entity.entityId, entity);
  }
  return [...map.values()];
}

interface DeviceEntitiesPanelProps {
  entities: DeviceEntityItem[];
  label?: string;
  className?: string;
}

export function DeviceEntitiesPanel({
  entities,
  label = 'All entities',
  className,
}: DeviceEntitiesPanelProps) {
  const uniqueEntities = dedupeEntities(entities);
  const unavailableCount = uniqueEntities.filter(
    (entity) => entity.availability === 'unavailable' || entity.availability === 'unknown',
  ).length;

  return (
    <details className={cn('group mt-3', className)}>
      <summary className="flex min-h-10 cursor-pointer list-none items-center justify-between gap-2 rounded-xl border border-white/[0.07] bg-white/[0.03] px-3 py-2 text-xs font-medium text-white/70 transition-colors hover:border-nexa-gold/35 hover:text-white [&::-webkit-details-marker]:hidden">
        <span>
          {label}{' '}
          <span className="text-white/40">
            ({uniqueEntities.length}
            {unavailableCount > 0 ? ` · ${unavailableCount} unavailable` : ''})
          </span>
        </span>
        <ChevronDown
          className="h-4 w-4 shrink-0 text-white/40 transition-transform group-open:rotate-180"
          aria-hidden="true"
        />
      </summary>
      {uniqueEntities.length === 0 ? (
        <p className="mt-2 rounded-xl border border-white/[0.06] bg-[#1d1d1d] px-3 py-3 text-[11px] text-white/45">
          No entities are associated with this device.
        </p>
      ) : (
        <ul className="mt-2 max-h-96 space-y-1.5 overflow-y-auto pr-1">
          {uniqueEntities.map((entity) => {
            const badge = availabilityMeta(entity.availability);
            const stateText = formatEntityState(entity);
            const unavailable =
              entity.availability === 'unavailable' || entity.availability === 'unknown';
            return (
              <li
                key={entity.entityId}
                className={cn(
                  'flex items-start justify-between gap-2 rounded-xl border bg-[#1d1d1d] px-3 py-2.5',
                  unavailable ? 'border-white/[0.05]' : 'border-white/[0.05]',
                )}
              >
                <div className="min-w-0 flex-1">
                  <p className="break-words text-[11px] font-medium text-white/85">
                    {entity.name || entity.entityId}
                  </p>
                  <p
                    className={cn(
                      'mt-1 break-words text-[11px] font-medium',
                      entity.availability === 'available' ? 'text-white/70' : 'text-white/45',
                    )}
                  >
                    {stateText}
                  </p>
                  <p className="mt-1 break-all font-mono text-[10px] leading-relaxed text-white/40">
                    {entity.entityId}
                  </p>
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-white/45">
                    <span>
                      Class:{' '}
                      <span className="text-white/65">
                        {entity.deviceClass ? entity.deviceClass.replace(/_/g, ' ') : 'Not set'}
                      </span>
                    </span>
                    {entity.unit && (
                      <span>
                        Unit: <span className="text-white/65">{entity.unit}</span>
                      </span>
                    )}
                    {entity.disabled && <span className="text-white/35">Disabled</span>}
                    {entity.hidden && <span className="text-white/35">Hidden</span>}
                  </div>
                </div>
                <span
                  className={cn(
                    'shrink-0 rounded-full border px-2 py-0.5 text-[9px] font-semibold uppercase tracking-[0.05em]',
                    badge.className,
                  )}
                >
                  {badge.label}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </details>
  );
}
