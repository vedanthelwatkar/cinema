// A show, found by cinema and business date.
import { useState } from 'react';
import { Select, Space, Typography } from 'antd';
import { describeError } from '../api/errors';
import { enumLabel } from '../lib/labels';
import { RefSearchSelect } from '../masters/fields';
import { refs } from '../masters/resources';
import { DateBar } from '../schedule/DateBar';
import { businessToday, clockAt } from '../schedule/dates';
import { useCinemaClock, useOnlyCinema, useShows } from '../schedule/useSchedule';

export function ShowPicker(p: { showId: number | null; onChange: (id: number | null) => void }) {
  const [picked, setPicked] = useState<number | null>(null);
  const [day, setDay] = useState<string | null>(null);
  const only = useOnlyCinema(picked === null);
  const cinemaId = picked ?? only.data ?? null;
  const clock = useCinemaClock(cinemaId);
  const today = clock.data ? businessToday(clock.data.timeZone, clock.data.dayStartHour) : null;
  const date = day ?? today;
  const shows = useShows(cinemaId !== null && date ? { cinemaId, fromDate: date, toDate: date } : null);
  const sold = (shows.data ?? []).filter((s) => s.status !== 'DRAFT');
  // Another cinema or date: the show chosen before isn't there.
  const forget = () => p.showId !== null && p.onChange(null);
  const error = clock.error ?? shows.error;
  // A show from the address (Back, a link) isn't in the list of today.
  const unlisted = p.showId !== null && !sold.some((s) => s.id === p.showId);

  return (
    <Space orientation="vertical" size={0}>
      <Space wrap>
        <RefSearchSelect
          source={refs.cinema!}
          label="Cinema"
          value={cinemaId}
          onChange={(id) => {
            setPicked(id);
            setDay(null);
            forget();
          }}
        />
        {date && today && (
          <DateBar
            day={date}
            today={today}
            step={1}
            onChange={(d) => {
              setDay(d);
              forget();
            }}
          />
        )}
        {(date !== null || p.showId !== null) && (
          <Select
            allowClear
            aria-label="Show"
            placeholder="Show"
            style={{ width: 320 }}
            loading={shows.isLoading}
            notFoundContent={shows.isLoading ? 'Loading…' : 'No shows on this date'}
            showSearch={{ optionFilterProp: 'label' }}
            options={[
              ...(unlisted ? [{ value: p.showId!, label: 'The chosen show' }] : []),
              ...sold.map((s) => ({
                value: s.id,
                label: `${clock.data ? clockAt(s.startsAtUtc, clock.data.timeZone) : ''} ${s.movieTitle}${
                  s.status === 'OPEN' ? '' : ` (${enumLabel(s.status)})`
                }`,
              })),
            ]}
            value={p.showId ?? undefined}
            onChange={(id?: number) => p.onChange(id ?? null)}
          />
        )}
      </Space>
      {error && <Typography.Text type="danger">{describeError(error)}</Typography.Text>}
    </Space>
  );
}
