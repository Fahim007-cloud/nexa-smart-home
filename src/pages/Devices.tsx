import React from 'react';
import { Battery, Home, Lightbulb, Power } from 'lucide-react';
import { LightControlCard } from '../components/LightControlCard';
import {
  Card,
  EmptyState,
  PageIntro,
  Skeleton,
  StatCard,
  cn,
} from '../components/ui';
import {
  DEFAULT_BATTERY_THRESHOLDS,
  haClient,
  getBatteries,
  getLights,
  getRooms,
  type BatteryDevice,
  type BatteryThresholds,
  type LightState,
  type Room,
} from '../services/homeAssistantService';
import {
  BATTERY_STATUS_META,
  formatBatteryPercentage,
  updateBatteryDeviceFromState,
} from '../services/batteryUtils';

type LightFilter = 'all' | 'on' | 'off';

export const Devices: React.FC = () => {
  const [lights, setLights] = React.useState<LightState[]>([]);
  const [rooms, setRooms] = React.useState<Room[]>([]);
  const [batteries, setBatteries] = React.useState<BatteryDevice[]>([]);
  const [loading, setLoading] = React.useState<boolean>(true);
  const [filter, setFilter] = React.useState<LightFilter>('all');
  const batteryThresholdsRef = React.useRef<BatteryThresholds>(DEFAULT_BATTERY_THRESHOLDS);

  React.useEffect(() => {
    let ignored = false;

    const loadData = async () => {
      setLoading(true);

      try {
        const [fetchedLights, fetchedRooms, fetchedBatteries] = await Promise.all([
          getLights(),
          getRooms(),
          getBatteries().catch(() => null),
        ]);
        if (!ignored) {
          setLights(fetchedLights);
          setRooms(fetchedRooms);
          if (fetchedBatteries) {
            batteryThresholdsRef.current = fetchedBatteries.thresholds;
            setBatteries(fetchedBatteries.devices);
          }
        }
      } catch (err) {
        console.error('Failed to load devices:', err);
      } finally {
        if (!ignored) setLoading(false);
      }
    };

    loadData();

    // WebSocket state change listener for instant light and battery updates
    const unsubscribeState = haClient.onStateChange((data) => {
      const { entity_id, new_state, entity_name, timestamp, last_changed } = data;
      const entityType = entity_id.split('.')[0];

      if (entityType === 'light') {
        setLights((prev) =>
          prev.map((light) => {
            if (light.id === entity_id || light.name === entity_name) {
              return {
                ...light,
                state: new_state,
                available: new_state !== 'unavailable',
                lastChanged: last_changed ?? light.lastChanged,
              };
            }
            return light;
          }),
        );
      }

      setBatteries((prev) =>
        prev.map((device) =>
          updateBatteryDeviceFromState(
            device,
            {
              entityId: entity_id,
              newState: new_state,
              attributes: data.attributes,
              timestamp,
            },
            batteryThresholdsRef.current,
          ),
        ),
      );
    });

    // WebSocket connection listener
    const unsubscribeConnection = haClient.onConnectionChange(() => {
      // Connection status handled by ConnectionStatusIndicator component
    });
    const unsubscribeInventory = haClient.onInventoryUpdate(() => {
      void loadData();
    });

    return () => {
      ignored = true;
      unsubscribeState();
      unsubscribeConnection();
      unsubscribeInventory();
    };
  }, []);

  const lightsOn = lights.filter((light) => light.state === 'on').length;
  const lightsOff = lights.filter((light) => light.state === 'off').length;
  const filteredLights = lights.filter((light) => {
    if (filter === 'all') return true;
    return light.state === filter;
  });
  const filterOptions: { key: LightFilter; label: string; count: number }[] = [
    { key: 'all', label: 'All', count: lights.length },
    { key: 'on', label: 'On', count: lightsOn },
    { key: 'off', label: 'Off', count: lightsOff },
  ];

  return (
    <div className="space-y-6 sm:space-y-7">
      <PageIntro
        eyebrow="Lighting control"
        title="Smart Lights"
        description="Every light in your home, live from Home Assistant. Switch any room instantly."
        actions={
          <>
            <span className="inline-flex min-h-11 items-center gap-2 rounded-full border border-nexa-gold/30 bg-nexa-gold/10 px-4 text-xs font-medium text-gold-100">
              <span className="h-1.5 w-1.5 rounded-full bg-nexa-gold" aria-hidden="true" />
              {lightsOn} on
            </span>
            <span className="inline-flex min-h-11 items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-4 text-xs text-white/60">
              <Home className="h-3.5 w-3.5" aria-hidden="true" />
              {rooms.length} room{rooms.length === 1 ? '' : 's'}
            </span>
          </>
        }
      />

      <div className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        {loading ? (
          <>
            {[0, 1, 2, 3].map((item) => (
              <div
                key={item}
                className="rounded-[1.55rem] border border-white/[0.08] bg-white/[0.05] p-5 shadow-premium"
              >
                <Skeleton className="h-3 w-20" />
                <Skeleton className="mt-4 h-8 w-14" />
              </div>
            ))}
          </>
        ) : (
          <>
            <StatCard
              label="Total lights"
              value={lights.length}
              hint="Connected to NEXA"
              icon={<Lightbulb className="h-4 w-4" />}
            />
            <StatCard
              label="Lights on"
              value={lightsOn}
              hint="Currently illuminated"
              icon={<Lightbulb className="h-4 w-4" />}
              tone="gold"
            />
            <StatCard
              label="Lights off"
              value={lightsOff}
              hint="Ready when you are"
              icon={<Power className="h-4 w-4" />}
            />
            <StatCard
              label="Rooms"
              value={rooms.length}
              hint="Spaces with devices"
              icon={<Home className="h-4 w-4" />}
            />
          </>
        )}
      </div>

      <div className="grid min-w-0 gap-4 lg:gap-5 xl:grid-cols-[minmax(0,1fr)_20rem]">
        <Card className="min-w-0 p-4 sm:p-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <h3 className="font-display text-base font-semibold text-white sm:text-lg">All lights</h3>
              <p className="mt-0.5 text-xs text-white/55">Tap a switch to change the light immediately.</p>
            </div>
            <div
              className="flex w-full shrink-0 items-center gap-1 rounded-full border border-white/[0.08] bg-white/[0.05] p-1 sm:w-auto"
              role="group"
              aria-label="Filter lights by state"
            >
              {filterOptions.map((option) => (
                <button
                  key={option.key}
                  type="button"
                  onClick={() => setFilter(option.key)}
                  aria-pressed={filter === option.key}
                  className={cn(
                    'inline-flex min-h-10 flex-1 items-center justify-center gap-1.5 rounded-full px-3 text-xs font-semibold transition-all duration-200 sm:flex-none',
                    filter === option.key
                      ? 'bg-nexa-gold text-nexa-black shadow-sm'
                      : 'text-white/55 hover:text-white',
                  )}
                >
                  {option.label}
                  <span
                    className={cn(
                      'tabular-nums',
                      filter === option.key ? 'text-nexa-black/65' : 'text-white/42',
                    )}
                  >
                    {option.count}
                  </span>
                </button>
              ))}
            </div>
          </div>

          <div className="mt-5">
            {loading ? (
              <div className="grid grid-cols-1 gap-2.5 min-[360px]:grid-cols-2 sm:gap-3 2xl:grid-cols-3">
                {[0, 1, 2, 3, 4, 5].map((item) => (
                  <Skeleton key={item} className="h-[9.5rem] w-full rounded-2xl" />
                ))}
              </div>
            ) : lights.length === 0 ? (
              <EmptyState
                icon={<Lightbulb className="h-5 w-5" aria-hidden="true" />}
                title="No lights found in Home Assistant"
                description="Check the connection status in Settings. Lights appear here automatically once connected."
              />
            ) : filteredLights.length === 0 ? (
              <EmptyState
                icon={<Power className="h-5 w-5" aria-hidden="true" />}
                title={`No lights are ${filter === 'on' ? 'on' : 'off'} right now`}
                description="Choose another filter to see the rest of your lights."
                action={
                  <button
                    type="button"
                    onClick={() => setFilter('all')}
                    className="inline-flex min-h-11 items-center justify-center rounded-full border border-white/15 bg-white/[0.05] px-5 text-sm font-semibold text-white transition-colors hover:border-nexa-gold hover:bg-nexa-gold/10"
                  >
                    Show all lights
                  </button>
                }
              />
            ) : (
              <div className="grid grid-cols-1 gap-2.5 min-[360px]:grid-cols-2 sm:gap-3 2xl:grid-cols-3">
                {filteredLights.map((light) => (
                  <LightControlCard key={light.id} light={light} />
                ))}
              </div>
            )}
          </div>
        </Card>

        <Card className="min-w-0 p-5">
          <div className="flex items-center gap-3">
            <span
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
              aria-hidden="true"
            >
              <Home className="h-[1.15rem] w-[1.15rem]" />
            </span>
            <div className="min-w-0">
              <h3 className="font-display text-base font-semibold text-white">Rooms</h3>
              <p className="mt-0.5 text-[11px] text-white/55">Spaces discovered in Home Assistant</p>
            </div>
          </div>

          <div className="mt-4">
            {loading ? (
              <div className="grid grid-cols-1 gap-2 min-[360px]:grid-cols-2 sm:gap-2.5 xl:grid-cols-1">
                {[0, 1, 2, 3].map((item) => (
                  <Skeleton key={item} className="h-[6.5rem] w-full rounded-2xl" />
                ))}
              </div>
            ) : rooms.length === 0 ? (
              <EmptyState
                icon={<Home className="h-5 w-5" aria-hidden="true" />}
                title="No rooms found"
                description='Rooms need a "room" attribute in Home Assistant.'
                className="py-7"
              />
            ) : (
              <ul className="grid grid-cols-1 gap-2 min-[360px]:grid-cols-2 sm:gap-2.5 xl:grid-cols-1">
                {rooms.map((room) => {
                  const roomOn = lights.some((light) => light.room === room.name && light.state === 'on');
                  const roomBatteries = batteries.filter((battery) => battery.room === room.name);
                  const lowestBattery = roomBatteries.length
                    ? [...roomBatteries].sort(
                        (a, b) => (a.percentage ?? 101) - (b.percentage ?? 101),
                      )[0]
                    : null;
                  const batteryMeta = lowestBattery
                    ? BATTERY_STATUS_META[lowestBattery.status]
                    : null;
                  return (
                    <li
                      key={room.id}
                      className="flex min-w-0 flex-col rounded-2xl border border-white/[0.07] bg-white/[0.05] p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={cn(
                            'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border sm:h-8 sm:w-8 sm:rounded-xl',
                            roomOn
                              ? 'border-nexa-gold/40 bg-nexa-gold/10 text-gold-light'
                              : 'border-white/[0.07] bg-white/[0.05] text-white/42',
                          )}
                          aria-hidden="true"
                        >
                          <Home className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                        </span>
                        <span
                          className={cn(
                            'flex shrink-0 items-center gap-1 rounded-full border px-2 py-1 text-[9px] font-semibold leading-none sm:gap-1.5 sm:px-2.5 sm:text-[10px]',
                            roomOn
                              ? 'border-nexa-gold/40 bg-nexa-gold/10 text-white/75'
                              : 'border-white/[0.08] bg-white/[0.05] text-white/42',
                          )}
                        >
                          <span
                            className={cn(
                              'h-1.5 w-1.5 rounded-full',
                              roomOn ? 'bg-nexa-gold' : 'bg-white/20',
                            )}
                            aria-hidden="true"
                          />
                          {roomOn ? 'Lit' : 'Idle'}
                        </span>
                      </div>
                      <p
                        className="mt-2 truncate text-xs font-medium text-white sm:text-sm"
                        title={room.name}
                      >
                        {room.name}
                      </p>
                      <p className="mt-0.5 text-[10px] text-white/55 sm:text-[11px]">
                        {room.devices?.length || 0} device{(room.devices?.length || 0) === 1 ? '' : 's'}
                      </p>
                      {roomBatteries.length > 0 && lowestBattery && batteryMeta && (
                        <p className="mt-1 flex min-w-0 flex-wrap items-center gap-x-1 text-[10px] leading-snug text-white/50">
                          <span className="inline-flex min-w-0 max-w-full items-center gap-1">
                            <Battery
                              className={cn('h-3 w-3 shrink-0', batteryMeta.text)}
                              aria-hidden="true"
                            />
                            {lowestBattery.percentage !== null ? (
                              <span className={cn('break-words', batteryMeta.text)}>
                                {formatBatteryPercentage(lowestBattery.percentage)} ·{' '}
                                {batteryMeta.label}
                              </span>
                            ) : (
                              <span className="break-words">Battery information unavailable</span>
                            )}
                          </span>
                          <span className="shrink-0 text-white/35">
                            · {roomBatteries.length}{' '}
                            {roomBatteries.length === 1 ? 'battery' : 'batteries'}
                          </span>
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </Card>
      </div>
    </div>
  );
};
