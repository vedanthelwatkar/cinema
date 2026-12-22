// Cinema seat rules (D83): seat channel rules (block a scope online or at the POS) and house-seat
// release rules, each saved as one PUT with the cinema's rowVersion. The server checks that
// screens belong to the cinema and seat labels exist; this page only collects the rows.
import { useCallback } from 'react';
import * as api from '../api/generated/backoffice';
import type { HouseReleaseRule, SeatChannelRule } from '../api/generated/backoffice';
import type { FieldDef, RefSource } from '../masters/fields';
import { refFrom } from '../masters/resources';
import type { Page } from '../masters/resources';
import { TabListEditor } from '../masters/TabListEditor';
import type { TabData } from '../masters/TabListEditor';

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const screensOf = (cinemaId: number): RefSource => ({
  async load(q) {
    const res = await api.listScreens({ pageSize: 100, isActive: true, cinemaId, ...(q ? { q } : {}) });
    return ((res.data as unknown as Page).items ?? []).map((r) => ({ value: r.id, label: String(r.name) }));
  },
});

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
  rowVersion: string;
  onSaved: (rowVersion: string) => void;
}

export function SeatChannelRulesTab({ cinemaId, rowVersion, onSaved }: Props) {
  const fields: FieldDef[] = [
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
      ref: refFrom(api.listSeatCategories),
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
  ];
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
      rowVersion={rowVersion}
      onSaved={onSaved}
      fields={fields}
      newItem={() => ({ blockFor: 'ONLINE' })}
      max={200}
      addLabel="Add rule"
      toItems={toChannelItems}
    />
  );
}

export function HouseReleaseRulesTab({ cinemaId, rowVersion, onSaved }: Props) {
  const fields: FieldDef[] = [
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
  ];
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
      rowVersion={rowVersion}
      onSaved={onSaved}
      fields={fields}
      newItem={() => ({ releaseMinutesBeforeShow: 60, daysOfWeek: [1, 2, 3, 4, 5, 6, 7] })}
      max={50}
      addLabel="Add rule"
      toItems={toReleaseItems}
    />
  );
}
