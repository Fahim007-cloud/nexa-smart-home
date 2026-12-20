import React, { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Plus, Trash2 } from 'lucide-react';
import {
  haClient,
  type AutomationAction,
  type AutomationActionType,
  type AutomationCondition,
  type AutomationConditionType,
  type AutomationTriggerType,
  type HaEntity,
} from '../services/homeAssistantService';
import {
  Alert,
  Button,
  Card,
  PageIntro,
  Skeleton,
  buttonStyles,
  cn,
} from '../components/ui';

const TRIGGER_OPTIONS: { value: AutomationTriggerType; label: string }[] = [
  { value: 'motion_detected', label: 'Motion detected' },
  { value: 'motion_cleared', label: 'Motion cleared' },
  { value: 'light_on', label: 'Light turned ON' },
  { value: 'light_off', label: 'Light turned OFF' },
  { value: 'device_available', label: 'Device becomes available' },
  { value: 'device_unavailable', label: 'Device becomes unavailable' },
  { value: 'time', label: 'Specific time' },
  { value: 'sunrise', label: 'Sunrise' },
  { value: 'sunset', label: 'Sunset' },
];

const CONDITION_OPTIONS: { value: AutomationConditionType; label: string }[] = [
  { value: 'time_range', label: 'Time range' },
  { value: 'day_of_week', label: 'Day of the week' },
  { value: 'light_state', label: 'Light state' },
  { value: 'motion_state', label: 'Motion sensor state' },
  { value: 'availability', label: 'Device availability' },
  { value: 'sun', label: 'Sun position' },
];

const ACTION_OPTIONS: { value: AutomationActionType; label: string }[] = [
  { value: 'turn_on', label: 'Turn light ON' },
  { value: 'turn_off', label: 'Turn light OFF' },
  { value: 'toggle', label: 'Toggle light' },
  { value: 'set_brightness', label: 'Set brightness' },
  { value: 'activate_scene', label: 'Activate scene' },
];

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function entityName(entity: HaEntity): string {
  return entity.attributes?.friendly_name || entity.entity_id;
}

const SectionHeading: React.FC<{ title: string; children?: React.ReactNode }> = ({
  title,
  children,
}) => (
  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
    <div className="min-w-0">
      <h3 className="font-display text-base font-semibold text-white sm:text-lg">{title}</h3>
      {children && <div className="mt-0.5 text-xs leading-relaxed text-white/55">{children}</div>}
    </div>
  </div>
);

export const AutomationBuilder: React.FC = () => {
  const navigate = useNavigate();
  const { id } = useParams<{ id: string }>();
  const isEdit = Boolean(id);

  const [entities, setEntities] = useState<HaEntity[]>([]);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [triggerType, setTriggerType] = useState<AutomationTriggerType>('motion_detected');
  const [triggerEntityId, setTriggerEntityId] = useState('');
  const [triggerTime, setTriggerTime] = useState('18:00');
  const [conditions, setConditions] = useState<AutomationCondition[]>([]);
  const [actions, setActions] = useState<AutomationAction[]>([
    { type: 'turn_on', entityId: '' },
  ]);
  const [cooldownSeconds, setCooldownSeconds] = useState(5);
  const [enabled, setEnabled] = useState(true);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let mounted = true;

    const load = async () => {
      const list = await haClient.getEntities();
      if (!mounted) return;
      setEntities(list);

      if (id) {
        const data = await haClient.getAutomationData();
        const rule = data.rules.find((item) => item.id === id);
        if (rule && mounted) {
          setName(rule.name);
          setDescription(rule.description || '');
          setTriggerType(rule.trigger.type);
          setTriggerEntityId(rule.trigger.entityId || '');
          setTriggerTime(rule.trigger.time || '18:00');
          setConditions(rule.conditions || []);
          setActions(rule.actions?.length ? rule.actions : [{ type: 'turn_on', entityId: '' }]);
          setCooldownSeconds(rule.cooldownSeconds ?? 5);
          setEnabled(rule.enabled);
        }
      }
      if (mounted) setLoading(false);
    };

    void load();
    return () => {
      mounted = false;
    };
  }, [id]);

  const lightEntities = useMemo(
    () => entities.filter((entity) => entity.entity_id.startsWith('light.')),
    [entities],
  );
  const motionEntities = useMemo(
    () =>
      entities.filter((entity) => {
        if (!entity.entity_id.startsWith('binary_sensor.')) return false;
        const deviceClass = (entity.attributes?.device_class || '').toLowerCase();
        return (
          ['motion', 'occupancy', 'moving', 'presence'].includes(deviceClass) ||
          entity.entity_id.includes('motion')
        );
      }),
    [entities],
  );
  const sceneEntities = useMemo(
    () => entities.filter((entity) => entity.entity_id.startsWith('scene.')),
    [entities],
  );

  const triggerEntityPool = useMemo(() => {
    if (triggerType === 'motion_detected' || triggerType === 'motion_cleared') return motionEntities;
    if (triggerType === 'light_on' || triggerType === 'light_off') return lightEntities;
    return entities.filter(
      (entity) =>
        entity.entity_id.startsWith('light.') ||
        entity.entity_id.startsWith('binary_sensor.') ||
        entity.entity_id.startsWith('sensor.') ||
        entity.entity_id.startsWith('switch.'),
    );
  }, [triggerType, motionEntities, lightEntities, entities]);

  const needsTriggerEntity =
    triggerType !== 'time' && triggerType !== 'sunrise' && triggerType !== 'sunset';

  const updateCondition = (index: number, patch: Partial<AutomationCondition>) => {
    setConditions((prev) => prev.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  };

  const updateAction = (index: number, patch: Partial<AutomationAction>) => {
    setActions((prev) => prev.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  };

  const addCondition = (type: AutomationConditionType) => {
    const condition: AutomationCondition = { type };
    if (type === 'time_range') {
      condition.start = '00:00';
      condition.end = '23:59';
    } else if (type === 'day_of_week') {
      condition.days = [0, 1, 2, 3, 4, 5, 6];
    } else if (type === 'light_state' || type === 'motion_state') {
      condition.entityId = '';
      condition.state = 'on';
    } else if (type === 'availability') {
      condition.entityId = '';
      condition.state = 'available';
    } else if (type === 'sun') {
      condition.state = 'below_horizon';
    }
    setConditions((prev) => [...prev, condition]);
  };

  const save = async () => {
    setError('');
    if (!name.trim()) return setError('Enter an automation name');
    if (needsTriggerEntity && !triggerEntityId) return setError('Select a trigger entity');
    if (actions.length === 0) return setError('Add at least one action');
    if (actions.some((action) => !action.entityId)) return setError('Select a target for every action');

    const triggerEntity = entities.find((entity) => entity.entity_id === triggerEntityId);
    const payload = {
      id: id || undefined,
      name: name.trim(),
      description: description.trim(),
      trigger: {
        type: triggerType,
        entityId: needsTriggerEntity ? triggerEntityId : undefined,
        entityName: needsTriggerEntity
          ? triggerEntity
            ? entityName(triggerEntity)
            : triggerEntityId
          : undefined,
        time: triggerType === 'time' ? triggerTime : undefined,
      },
      conditions: conditions.map((condition) => ({
        ...condition,
        entityName: condition.entityId
          ? entityName(entities.find((entity) => entity.entity_id === condition.entityId) || ({} as HaEntity))
          : undefined,
      })),
      actions: actions.map((action) => ({
        ...action,
        entityName: entityName(
          entities.find((entity) => entity.entity_id === action.entityId) || ({} as HaEntity),
        ),
      })),
      cooldownSeconds,
      enabled,
    };

    setSaving(true);
    try {
      await haClient.saveAutomation(payload);
      navigate('/automations');
    } catch (err: any) {
      setError(err.message || 'Could not save the automation');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="space-y-6">
        <PageIntro
          eyebrow="Automation studio"
          title={isEdit ? 'Edit automation' : 'New automation'}
          description="Build a rule with a trigger, optional conditions and one or more actions."
        />
        <Skeleton className="h-44 w-full rounded-[1.65rem]" />
        <Skeleton className="h-40 w-full rounded-[1.65rem]" />
        <Skeleton className="h-48 w-full rounded-[1.65rem]" />
      </div>
    );
  }

  return (
    <div className="space-y-6 sm:space-y-7">
      <PageIntro
        eyebrow="Automation studio"
        title={isEdit ? 'Edit automation' : 'New automation'}
        description="Build a rule with a trigger, optional conditions and one or more actions."
        actions={
          <Link to="/automations" className={buttonStyles('darkOutline', 'md')}>
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            Back to automations
          </Link>
        }
      />

      {/* Basics */}
      <Card className="p-4 sm:p-6">
        <SectionHeading title="Details">
          Give the automation a clear name so it is easy to recognise later.
        </SectionHeading>
        <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
          <div className="min-w-0">
            <label htmlFor="automation-name" className="label">
              Name
            </label>
            <input
              id="automation-name"
              className="input"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Bedroom motion light"
            />
          </div>
          <div className="min-w-0">
            <label htmlFor="automation-cooldown" className="label">
              Cooldown (seconds)
            </label>
            <input
              id="automation-cooldown"
              className="input"
              type="number"
              min={0}
              max={3600}
              value={cooldownSeconds}
              onChange={(event) => setCooldownSeconds(Number(event.target.value))}
            />
          </div>
        </div>
        <div className="mt-4 min-w-0">
          <label htmlFor="automation-description" className="label">
            Description
          </label>
          <input
            id="automation-description"
            className="input"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="Turn the bedroom light on when motion is detected"
          />
        </div>
        <div className="mt-4 rounded-2xl border border-white/[0.07] bg-white/[0.05] px-4 py-3">
          <label htmlFor="automation-enabled" className="text-xs font-medium text-white/75 sm:text-sm">
            Enable this automation when saved
          </label>
          <select
            id="automation-enabled"
            className="input mt-2"
            value={enabled ? 'enabled' : 'disabled'}
            onChange={(event) => setEnabled(event.target.value === 'enabled')}
          >
            <option value="enabled">Enabled</option>
            <option value="disabled">Disabled</option>
          </select>
        </div>
      </Card>

      {/* Trigger */}
      <Card className="p-4 sm:p-6">
        <SectionHeading title="Trigger">
          Choose the event that starts this automation.
        </SectionHeading>
        <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
          <div className="min-w-0">
            <label htmlFor="trigger-type" className="label">
              When this happens
            </label>
            <select
              id="trigger-type"
              className="input"
              value={triggerType}
              onChange={(event) => {
                setTriggerType(event.target.value as AutomationTriggerType);
                setTriggerEntityId('');
              }}
            >
              {TRIGGER_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          {needsTriggerEntity && (
            <div className="min-w-0">
              <label htmlFor="trigger-device" className="label">
                Device
              </label>
              <select
                id="trigger-device"
                className="input"
                value={triggerEntityId}
                onChange={(event) => setTriggerEntityId(event.target.value)}
              >
                <option value="">Select an entity</option>
                {triggerEntityPool.map((entity) => (
                  <option key={entity.entity_id} value={entity.entity_id}>
                    {entityName(entity)}
                  </option>
                ))}
              </select>
            </div>
          )}
          {triggerType === 'time' && (
            <div className="min-w-0">
              <label htmlFor="trigger-time" className="label">
                Time
              </label>
              <input
                id="trigger-time"
                className="input"
                type="time"
                value={triggerTime}
                onChange={(event) => setTriggerTime(event.target.value)}
              />
            </div>
          )}
        </div>
      </Card>

      {/* Conditions */}
      <Card className="p-4 sm:p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <h3 className="font-display text-base font-semibold text-white sm:text-lg">Conditions</h3>
            <p className="mt-0.5 text-xs leading-relaxed text-white/55">
              Optional. All conditions must pass.
            </p>
          </div>
          <div className="min-w-0 sm:w-56">
            <label htmlFor="add-condition" className="sr-only">
              Add condition
            </label>
            <select
              id="add-condition"
              className="input"
              value=""
              onChange={(event) => {
                if (event.target.value) addCondition(event.target.value as AutomationConditionType);
              }}
            >
              <option value="">Add condition…</option>
              {CONDITION_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="mt-4 space-y-3">
          {conditions.length === 0 && (
            <div className="rounded-2xl border border-dashed border-white/15 bg-white/[0.035] px-4 py-5 text-center text-sm text-white/42">
              No conditions. The automation runs on every trigger.
            </div>
          )}

          {conditions.map((condition, index) => (
            <div
              key={`${condition.type}-${index}`}
              className="rounded-2xl border border-white/[0.08] bg-white/[0.045] p-4"
            >
              <div className="mb-3 flex items-center justify-between gap-3">
                <span className="text-sm font-semibold text-white">
                  {CONDITION_OPTIONS.find((option) => option.value === condition.type)?.label}
                </span>
                <button
                  type="button"
                  className="inline-flex min-h-10 items-center gap-1.5 rounded-full px-3 text-xs font-semibold text-white/55 transition-colors hover:bg-nexa-gold/10 hover:text-white"
                  onClick={() => setConditions((prev) => prev.filter((_, i) => i !== index))}
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  Remove
                </button>
              </div>

              {condition.type === 'time_range' && (
                <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2">
                  <div className="min-w-0">
                    <label htmlFor={`condition-from-${index}`} className="label">
                      From
                    </label>
                    <input
                      id={`condition-from-${index}`}
                      type="time"
                      className="input"
                      value={condition.start || '00:00'}
                      onChange={(event) => updateCondition(index, { start: event.target.value })}
                    />
                  </div>
                  <div className="min-w-0">
                    <label htmlFor={`condition-to-${index}`} className="label">
                      To
                    </label>
                    <input
                      id={`condition-to-${index}`}
                      type="time"
                      className="input"
                      value={condition.end || '23:59'}
                      onChange={(event) => updateCondition(index, { end: event.target.value })}
                    />
                  </div>
                </div>
              )}

              {condition.type === 'day_of_week' && (
                <div className="flex flex-wrap gap-2">
                  {DAYS.map((day, dayIndex) => {
                    const selected = (condition.days || []).includes(dayIndex);
                    return (
                      <button
                        key={day}
                        type="button"
                        aria-pressed={selected}
                        className={cn(
                          'inline-flex min-h-10 min-w-[2.9rem] items-center justify-center rounded-full border px-3 text-xs font-semibold transition-colors',
                          selected
                            ? 'border-nexa-gold bg-nexa-gold text-nexa-black'
                            : 'border-white/15 bg-white/[0.05] text-white/65 hover:border-nexa-gold',
                        )}
                        onClick={() =>
                          updateCondition(index, {
                            days: selected
                              ? (condition.days || []).filter((value) => value !== dayIndex)
                              : [...(condition.days || []), dayIndex],
                          })
                        }
                      >
                        {day}
                      </button>
                    );
                  })}
                </div>
              )}

              {(condition.type === 'light_state' || condition.type === 'motion_state') && (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div className="min-w-0">
                    <label htmlFor={`condition-device-${index}`} className="label">
                      Device
                    </label>
                    <select
                      id={`condition-device-${index}`}
                      className="input"
                      value={condition.entityId || ''}
                      onChange={(event) => updateCondition(index, { entityId: event.target.value })}
                    >
                      <option value="">Select an entity</option>
                      {(condition.type === 'light_state' ? lightEntities : motionEntities).map((entity) => (
                        <option key={entity.entity_id} value={entity.entity_id}>
                          {entityName(entity)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="min-w-0">
                    <label htmlFor={`condition-state-${index}`} className="label">
                      State
                    </label>
                    <select
                      id={`condition-state-${index}`}
                      className="input"
                      value={condition.state || 'on'}
                      onChange={(event) => updateCondition(index, { state: event.target.value })}
                    >
                      <option value="on">ON</option>
                      <option value="off">OFF</option>
                    </select>
                  </div>
                </div>
              )}

              {condition.type === 'availability' && (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div className="min-w-0">
                    <label htmlFor={`condition-availability-device-${index}`} className="label">
                      Device
                    </label>
                    <select
                      id={`condition-availability-device-${index}`}
                      className="input"
                      value={condition.entityId || ''}
                      onChange={(event) => updateCondition(index, { entityId: event.target.value })}
                    >
                      <option value="">Select an entity</option>
                      {entities.map((entity) => (
                        <option key={entity.entity_id} value={entity.entity_id}>
                          {entityName(entity)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="min-w-0">
                    <label htmlFor={`condition-availability-state-${index}`} className="label">
                      Must be
                    </label>
                    <select
                      id={`condition-availability-state-${index}`}
                      className="input"
                      value={condition.state || 'available'}
                      onChange={(event) => updateCondition(index, { state: event.target.value })}
                    >
                      <option value="available">Available</option>
                      <option value="unavailable">Unavailable</option>
                    </select>
                  </div>
                </div>
              )}

              {condition.type === 'sun' && (
                <div className="min-w-0 md:max-w-sm">
                  <label htmlFor={`condition-sun-${index}`} className="label">
                    Sun position
                  </label>
                  <select
                    id={`condition-sun-${index}`}
                    className="input"
                    value={condition.state || 'below_horizon'}
                    onChange={(event) => updateCondition(index, { state: event.target.value })}
                  >
                    <option value="below_horizon">Sun is below the horizon</option>
                    <option value="above_horizon">Sun is above the horizon</option>
                  </select>
                </div>
              )}
            </div>
          ))}
        </div>
      </Card>

      {/* Actions */}
      <Card className="p-4 sm:p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <h3 className="font-display text-base font-semibold text-white sm:text-lg">Actions</h3>
            <p className="mt-0.5 text-xs leading-relaxed text-white/55">
              These run in order when all conditions pass.
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="w-full sm:w-auto"
            onClick={() => setActions((prev) => [...prev, { type: 'turn_on', entityId: '' }])}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            Add action
          </Button>
        </div>

        <div className="mt-4 space-y-3">
          {actions.map((action, index) => {
            const isScene = action.type === 'activate_scene';
            return (
              <div
                key={index}
                className="rounded-2xl border border-white/[0.08] bg-white/[0.045] p-4"
              >
                <div className="mb-3 flex items-center justify-between gap-3">
                  <span className="text-sm font-semibold text-white">Action {index + 1}</span>
                  {actions.length > 1 && (
                    <button
                      type="button"
                      className="inline-flex min-h-10 items-center gap-1.5 rounded-full px-3 text-xs font-semibold text-white/55 transition-colors hover:bg-nexa-gold/10 hover:text-white"
                      onClick={() => setActions((prev) => prev.filter((_, i) => i !== index))}
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      Remove
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                  <div className="min-w-0">
                    <label htmlFor={`action-type-${index}`} className="label">
                      Do this
                    </label>
                    <select
                      id={`action-type-${index}`}
                      className="input"
                      value={action.type}
                      onChange={(event) =>
                        updateAction(index, {
                          type: event.target.value as AutomationActionType,
                          entityId: '',
                        })
                      }
                    >
                      {ACTION_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="min-w-0">
                    <label htmlFor={`action-target-${index}`} className="label">
                      Target
                    </label>
                    <select
                      id={`action-target-${index}`}
                      className="input"
                      value={action.entityId}
                      onChange={(event) => updateAction(index, { entityId: event.target.value })}
                    >
                      <option value="">Select a device</option>
                      {(isScene ? sceneEntities : lightEntities).map((entity) => (
                        <option key={entity.entity_id} value={entity.entity_id}>
                          {entityName(entity)}
                        </option>
                      ))}
                    </select>
                  </div>
                  {action.type === 'set_brightness' && (
                    <div className="min-w-0">
                      <label htmlFor={`action-brightness-${index}`} className="label">
                        Brightness ({action.brightness ?? 100}%)
                      </label>
                      <input
                        id={`action-brightness-${index}`}
                        type="range"
                        min={1}
                        max={100}
                        value={action.brightness ?? 100}
                        onChange={(event) =>
                          updateAction(index, { brightness: Number(event.target.value) })
                        }
                        className="mt-2 h-2 w-full cursor-pointer accent-[#D4AF37]"
                      />
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {isEdit && (sceneEntities.length === 0 || lightEntities.length === 0) && (
          <p className="mt-3 text-xs leading-relaxed text-white/42">
            Some devices are missing. Check the Home Assistant connection.
          </p>
        )}
      </Card>

      {error && (
        <Alert role="alert">
          {error}
        </Alert>
      )}

      <div className="flex flex-col gap-3 sm:flex-row">
        <Button onClick={() => void save()} loading={saving} size="lg" className="flex-1">
          {saving ? 'Saving…' : isEdit ? 'Save changes' : 'Create automation'}
        </Button>
        <Button
          variant="outline"
          size="lg"
          onClick={() => navigate('/automations')}
          className="flex-1"
        >
          Cancel
        </Button>
      </div>
    </div>
  );
};

export default AutomationBuilder;
