// Cinema seat rules (D83): seat channel rules (block a scope online or at the POS) and house-seat
// release rules, each saved as one PUT with the cinema's rowVersion. The server checks that
// screens belong to the cinema and seat labels exist; this page only collects the rows.
import { useCallback, useMemo } from 'react';
import * as api from '../api/generated/backoffice';
import type { HouseReleaseRule, SeatChannelRule } from '../api/generated/backoffice';
import type { FieldDef } from '../masters/fields';
import { refFrom, refs } from '../masters/resources';
import { TabListEditor } from '../masters/TabListEditor';
import type { TabData } from '../masters/TabListEditor';
import type { RecordLink } from '../masters/useVersionedTab';

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** This cinema's screens. The caller keeps the result: a new source each render refetches. */
const screensOf = (cinemaId: number) => refFrom(api.listScreens, api.getScreen, { filter: { cinemaId } });

const nullable = (v: unknown) => (v === undefined || v === '' ? null : v);

/** Form rows → request items: blanks are null (cinema-wide), labels upper-case. */
export function toChannelItems(items: Record<string, unknown>[]): SeatChannelRule[] {
  return items.map((i) => ({
    screenId: nullable(i.screenId) as number | null,
    seatCategoryId: nullable(i.seatCategoryId) as number | null,
    seatLabel: nullable(typeof i.seatLabel === 'string' ? i.seatLabel.trim().toUpperCase() : i.seatLabel) as
      string | null,
    blockFor: i.blockFor as SeatChannelRule['blockFor'],
    note: nullable(i.note) as string | null,
  }));
}

export function toReleaseItems(items: Record<string, unknown>[]): HouseReleaseRule[] {
  return items.map((i) => ({
    screenId: nullable(i.screenId) as number | null,
    releaseMinutesBeforeShow: Number(i.releaseMinutesBeforeShow),
    daysOfWeek: ((i.daysOfWeek as number[] | undefined) ?? []).map(Number),
    fromDate: nullable(i.fromDate) as string | null,
    toDate: nullable(i.toDate) as string | null,
    note: nullable(i.note) as string | null,
  }));
}

interface Props {
  cinemaId: number;
  record: RecordLink;
}

export function SeatChannelRulesTab({ cinemaId, record }: Props) {
  const fields = useMemo<FieldDef[]>(
    () => [
      {
        name: 'screenId',
        label: 'Screen',
        kind: 'ref',
        ref: screensOf(cinemaId),
        span: 5,
        help: 'Empty = every screen',
      },
      {
        name: 'seatCategoryId',
        label: 'Seat category',
        kind: 'ref',
        ref: refs.seatCategory,
        span: 5,
        help: 'Empty = every category',
      },
      { name: 'seatLabel', label: 'Seat', kind: 'text', span: 3, help: 'One seat, e.g. A5 (needs a screen)' },
      {
        name: 'blockFor',
        label: 'Block',
        kind: 'select',
        required: true,
        options: [
          { value: 'ONLINE', label: 'Online' },
          { value: 'POS', label: 'Box office / POS' },
        ],
        span: 4,
      },
      { name: 'note', label: 'Note', kind: 'text', span: 5 },
    ],
    [cinemaId],
  );
  const load = useCallback(
    async () => (await api.getSeatChannelRules(cinemaId)).data as TabData<SeatChannelRule>,
    [cinemaId],
  );
  return (
    <TabListEditor<SeatChannelRule>
      load={load}
      save={async (body) =>
        (await api.replaceSeatChannelRules(cinemaId, body)).data as TabData<SeatChannelRule>
      }
      record={record}
      fields={fields}
      newItem={() => ({ blockFor: 'ONLINE' })}
      max={200}
      addLabel="Add rule"
      toItems={toChannelItems}
    />
  );
}

export function HouseReleaseRulesTab({ cinemaId, record }: Props) {
  const fields = useMemo<FieldDef[]>(
    () => [
      {
        name: 'screenId',
        label: 'Screen',
        kind: 'ref',
        ref: screensOf(cinemaId),
        span: 4,
        help: 'Empty = every screen',
      },
      {
        name: 'releaseMinutesBeforeShow',
        label: 'Release (minutes before show)',
        kind: 'number',
        required: true,
        min: 1,
        max: 1440,
        span: 4,
      },
      {
        name: 'daysOfWeek',
        label: 'Days',
        kind: 'select',
        multiple: true,
        required: true,
        options: WEEKDAYS.map((d, i) => ({ value: i + 1, label: d })),
        span: 6,
      },
      { name: 'fromDate', label: 'From', kind: 'date', span: 3 },
      { name: 'toDate', label: 'To', kind: 'date', span: 3 },
      { name: 'note', label: 'Note', kind: 'text', span: 4 },
    ],
    [cinemaId],
  );
  const load = useCallback(
    async () => (await api.getHouseReleaseRules(cinemaId)).data as TabData<HouseReleaseRule>,
    [cinemaId],
  );
  return (
    <TabListEditor<HouseReleaseRule>
      load={load}
      save={async (body) =>
        (await api.replaceHouseReleaseRules(cinemaId, body)).data as TabData<HouseReleaseRule>
      }
      record={record}
      fields={fields}
      newItem={() => ({ releaseMinutesBeforeShow: 60, daysOfWeek: [1, 2, 3, 4, 5, 6, 7] })}
      max={50}
      addLabel="Add rule"
      toItems={toReleaseItems}
    />
  );
}
