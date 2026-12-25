// The schedule of one cinema (mockup Screenwise-Schedule-Screen): a day by screen on a timeline, or seven
// days by screen. Cinema, date and view live in the URL, so a view can be shared.
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { Alert, Button, Empty, Segmented, Space, Spin, Typography } from 'antd';
import { ShowStatus } from '../api/generated/backoffice';
import type { Show } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { useCan } from '../auth/useCan';
import { positiveInt } from '../lib/listParams';
import { RefSearchSelect } from '../masters/fields';
import { refs } from '../masters/resources';
import { CopyDialog } from './CopyDialog';
import type { CopySource } from './CopyDialog';
import { DateBar } from './DateBar';
import { addDays, businessToday, dayLabel, isDay, weekFrom } from './dates';
import { DayView } from './DayView';
import { SelectionBar } from './SelectionBar';
import { ShowDrawer } from './ShowDrawer';
import type { DrawerTarget } from './ShowDrawer';
import { ShowStatusTag } from './status';
import { runningIn, screenRows } from './timeline';
import type { CinemaClock } from './timeline';
import { useCinemaClock, useCinemaScreens, useOnlyCinema, useShows } from './useSchedule';
import { WeekView } from './WeekView';

type View = 'day' | 'week';

export function SchedulePage() {
  const [sp, setSp] = useSearchParams();
  const chosen = positiveInt(sp.get('cinemaId'));
  const only = useOnlyCinema(chosen === null);
  const cinemaId = chosen ?? only.data ?? null;
  const clock = useCinemaClock(cinemaId);
  const go = (changed: Record<string, string | null>) => {
    const next = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(changed)) {
      if (v === null) next.delete(k);
      else next.set(k, v);
    }
    setSp(next);
  };
  return (
    <>
      <Typography.Title level={4} style={{ marginTop: 0 }}>
        Schedule
      </Typography.Title>
      <Space style={{ marginBottom: 16 }}>
        <RefSearchSelect
          source={refs.cinema}
          value={cinemaId}
          onChange={(v) => go({ cinemaId: v === null ? null : String(v) })}
          label="Cinema"
        />
      </Space>
      {clock.error && <Alert type="error" showIcon title={describeError(clock.error)} />}
      {cinemaId === null && !only.isLoading && <Empty description="Choose a cinema to see its schedule" />}
      {cinemaId !== null && clock.isLoading && <Spin />}
      {clock.data && <CinemaSchedule key={clock.data.cinemaId} clock={clock.data} sp={sp} go={go} />}
    </>
  );
}

function CinemaSchedule({
  clock,
  sp,
  go,
}: {
  clock: CinemaClock;
  sp: URLSearchParams;
  go: (changed: Record<string, string | null>) => void;
}) {
  const [target, setTarget] = useState<DrawerTarget | null>(null);
  const canCreate = useCan('Schedules', 'create');
  const canEdit = useCan('Schedules', 'edit');
  const [picked, setPicked] = useState<Set<number> | null>(null);
  const [copying, setCopying] = useState<CopySource | null>(null);
  const today = businessToday(clock.timeZone, clock.dayStartHour);
  const asked = sp.get('date');
  const day = isDay(asked) ? asked : today;
  const view: View = sp.get('view') === 'week' ? 'week' : 'day';
  const days = view === 'week' ? weekFrom(day) : [day];
  // Picked shows are the ones on screen: another date or view (Back too) starts with none.
  const shown = `${view} ${day}`;
  const [pickedOn, setPickedOn] = useState(shown);
  if (pickedOn !== shown) {
    setPickedOn(shown);
    if (picked) setPicked(new Set());
  }

  const screens = useCinemaScreens(clock.cinemaId);
  // The day view also shows what runs in from the evening before.
  const fromDate = view === 'day' ? addDays(day, -1) : day;
  const shows = useShows({ cinemaId: clock.cinemaId, fromDate, toDate: days[days.length - 1]! });
  const loaded = shows.data ?? [];
  const list = loaded.filter((s) => s.businessDate >= day);
  const before = runningIn(day, clock, loaded);
  const rows = screenRows(screens.data ?? [], [...list, ...before]);

  const open = (show: Show) => {
    if (!picked) return setTarget({ id: show.id, day: show.businessDate });
    const next = new Set(picked);
    if (!next.delete(show.id)) next.add(show.id);
    setPicked(next);
  };
  const toCopy = list.filter((s) => s.status !== 'CANCELLED');
  const add = (screenId?: number) => setTarget({ id: 'new', day, screenId });

  return (
    <>
      <Space wrap style={{ width: '100%', justifyContent: 'space-between', marginBottom: 16 }}>
        <Space wrap>
          <DateBar day={day} today={today} step={view === 'week' ? 7 : 1} onChange={(date) => go({ date })} />
          <Typography.Text strong>
            {view === 'week' ? `${dayLabel(day)} to ${dayLabel(days[6]!)}` : dayLabel(day)}
          </Typography.Text>
          <Typography.Text type="secondary">Times in {clock.timeZone}</Typography.Text>
        </Space>
        <Space wrap>
          <Segmented<View>
            aria-label="View"
            value={view}
            onChange={(v) => go({ view: v })}
            options={[
              { value: 'day', label: 'Day' },
              { value: 'week', label: 'Week' },
            ]}
          />
          {(canEdit || canCreate) && !picked && (
            <Button disabled={!list.length} onClick={() => setPicked(new Set())}>
              Select shows
            </Button>
          )}
          {canCreate && view === 'day' && (
            <Button disabled={!toCopy.length} onClick={() => setCopying({ day, shows: toCopy })}>
              Copy this day
            </Button>
          )}
          {canCreate && (
            <Button type="primary" onClick={() => add()}>
              Add show
            </Button>
          )}
        </Space>
      </Space>
      {picked && (
        <SelectionBar
          shows={list}
          picked={picked}
          timeZone={clock.timeZone}
          onPick={(ids) => setPicked(new Set(ids))}
          onCopy={(chosen) => setCopying({ day: null, shows: chosen })}
          onDone={() => setPicked(null)}
        />
      )}
      {shows.error && (
        <Alert
          type="error"
          showIcon
          title={describeError(shows.error)}
          action={<Button onClick={() => void shows.refetch()}>Try again</Button>}
          style={{ marginBottom: 16 }}
        />
      )}
      {screens.error && (
        <Alert
          type="warning"
          showIcon
          title={`Could not load the screens; only screens with shows are listed. ${describeError(screens.error)}`}
          style={{ marginBottom: 16 }}
        />
      )}
      {shows.isLoading || screens.isLoading ? (
        <Spin />
      ) : shows.data ? (
        <>
          {rows.length === 0 ? (
            <Empty description="This cinema has no active screens" />
          ) : view === 'week' ? (
            <WeekView
              days={days}
              picked={picked}
              screens={rows}
              shows={list}
              onOpen={open}
              onDay={(date) => go({ date, view: 'day' })}
            />
          ) : (
            <DayView
              day={day}
              picked={picked}
              clock={clock}
              screens={rows}
              shows={list}
              before={before}
              onOpen={open}
              onAdd={canCreate ? add : null}
            />
          )}
          <Space wrap style={{ marginTop: 12 }}>
            {Object.values(ShowStatus).map((s) => (
              <ShowStatusTag key={s} status={s} />
            ))}
            {view === 'day' && <Typography.Text type="secondary">Striped: cleaning</Typography.Text>}
            <Typography.Text type="secondary">Shows: {list.length}</Typography.Text>
          </Space>
        </>
      ) : null}
      {target && (
        <ShowDrawer
          target={target}
          clock={clock}
          screens={rows}
          onClose={() => setTarget(null)}
          onCopy={(show) => {
            setTarget(null);
            setCopying({ day: null, shows: [show] });
          }}
        />
      )}
      {copying && (
        <CopyDialog source={copying} clock={clock} screens={rows} onClose={() => setCopying(null)} />
      )}
    </>
  );
}
