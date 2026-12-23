// Screen record (mockup ScreenCategory_Layout): details, supported formats, the seat layout
// designer, seat blocks and online seat rules. A screen outside the user's cinemas is a 404.
// A new screen opened from a cinema (?cinemaId=) starts with that cinema selected.
import { useCallback, useMemo } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Form } from 'antd';
import * as api from '../api/generated/backoffice';
import type { Cinema, OnlineSeatRule, TimeZone } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { useCan } from '../auth/useCan';
import { STAFF_TZ } from '../lib/time';
import type { FieldDef } from '../masters/fields';
import { refs, SCREENS } from '../masters/resources';
import { TabListEditor } from '../masters/TabListEditor';
import type { TabData } from '../masters/TabListEditor';
import { useRecord } from '../masters/useRecord';
import { RecordShell, RecordTabs } from '../pages/RecordShell';
import type { RecordTab } from '../pages/RecordShell';
import { FormatsTab } from './FormatsTab';
import { LayoutDesigner } from './LayoutDesigner';
import { SeatBlocksTab } from './SeatBlocksTab';
import { useCategories } from './useCategories';

export const RULE_FIELDS: FieldDef[] = [
  {
    name: 'seatCategoryId',
    label: 'Seat category',
    kind: 'ref',
    required: true,
    ref: refs.seatCategory,
    span: 6,
  },
  {
    name: 'salesChannelId',
    label: 'Online channel',
    kind: 'ref',
    required: true,
    ref: refs.onlineChannel,
    span: 6,
  },
  {
    name: 'releaseMinutesBeforeShow',
    label: 'Release minutes before show',
    kind: 'number',
    min: 1,
    max: 1440,
    span: 5,
  },
  {
    name: 'maxOnlinePercent',
    label: 'Max % online',
    kind: 'number',
    min: 0,
    max: 100,
    span: 4,
    help: 'Set one of the two',
  },
];

export function ScreenPage() {
  const { id: idParam } = useParams();
  const [sp] = useSearchParams();
  const id = idParam && idParam !== 'new' ? Number(idParam) : null;
  const navigate = useNavigate();
  const [form] = Form.useForm();
  const rec = useRecord(SCREENS, id, form);
  const canBlock = useCan('Screens', 'create');
  const categories = useCategories();
  const row = rec.row;
  const cinemaId = (row?.cinemaId as number | undefined) ?? null;
  const presetCinema = id === null ? Number(sp.get('cinemaId')) || null : null;
  const initialValues = useMemo(
    () => (presetCinema ? { cinemaId: presetCinema } : undefined),
    [presetCinema],
  );

  // The cinema's IANA zone, for entering and showing seat-block times.
  const tz = useQuery({
    queryKey: ['cinema-zone', cinemaId],
    enabled: cinemaId !== null,
    staleTime: 300_000,
    queryFn: async () => {
      const cinema = (await api.getCinema(cinemaId!)).data as Cinema;
      return ((await api.getTimeZone(cinema.timeZoneId)).data as TimeZone).ianaName;
    },
  });

  const loadRules = useCallback(
    async () => (await api.getOnlineSeatRules(id!)).data as TabData<OnlineSeatRule>,
    [id],
  );

  const tabs: RecordTab[] = [];
  if (id !== null && row) {
    tabs.push(
      {
        key: 'formats',
        label: 'Formats',
        children: <FormatsTab screenId={id} record={rec.link} />,
      },
      {
        key: 'layout',
        label: `Seat layout (${String(row.capacity ?? 0)} seats)`,
        children: (
          <LayoutDesigner
            screenId={id}
            categories={categories}
            canEdit={rec.link.canEdit}
            timeZone={tz.data ?? STAFF_TZ}
            onScreenChanged={rec.changedElsewhere}
          />
        ),
      },
      {
        key: 'blocks',
        label: 'Seat blocks',
        children: tz.data ? (
          <SeatBlocksTab
            screenId={id}
            timeZone={tz.data}
            categories={categories}
            canCreate={canBlock}
            canEdit={rec.link.canEdit}
          />
        ) : (
          <span>{tz.error ? describeError(tz.error) : 'Loading…'}</span>
        ),
      },
      {
        key: 'rules',
        label: 'Online seat rules',
        children: (
          <TabListEditor<OnlineSeatRule>
            load={loadRules}
            save={async (body) =>
              (await api.replaceOnlineSeatRules(id, body)).data as TabData<OnlineSeatRule>
            }
            record={rec.link}
            fields={RULE_FIELDS}
            newItem={() => ({ releaseMinutesBeforeShow: null, maxOnlinePercent: 100 })}
            max={200}
            addLabel="Add rule"
          />
        ),
      },
    );
  }

  return (
    <RecordShell
      title={id === null ? 'New screen' : String(row?.name ?? 'Screen')}
      isActive={row?.isActive}
      loading={rec.loading}
      loadError={rec.loadError}
      stale={rec.stale}
      onReload={() => void rec.reload()}
      onBack={() => void navigate(cinemaId ? `/cinemas/${cinemaId}?tab=screens` : '/screens')}
    >
      <RecordTabs
        main={{ key: 'main', label: 'Screen', children: rec.mainForm(initialValues) }}
        tabs={tabs}
        generation={rec.generation}
      />
    </RecordShell>
  );
}
