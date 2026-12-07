// Screen record (mockup ScreenCategory_Layout): details, supported formats, the seat layout
// designer, seat blocks and online seat rules. A screen outside the user's cinemas is a 404.
// A new screen opened from a cinema (?cinemaId=) starts with that cinema selected.
import { useCallback, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { App as AntApp, Button, Form, Tabs } from 'antd';
import * as api from '../api/generated/backoffice';
import type { Cinema, OnlineSeatRule, TimeZone } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { FieldsGrid } from '../masters/fields';
import type { FieldDef, RefSource } from '../masters/fields';
import { refFrom, SCREENS } from '../masters/resources';
import type { Page } from '../masters/resources';
import { TabListEditor } from '../masters/TabListEditor';
import type { TabData } from '../masters/TabListEditor';
import { useRecord } from '../masters/useRecord';
import { RecordShell } from '../pages/RecordShell';
import { FormatsTab } from './FormatsTab';
import { LayoutDesigner } from './LayoutDesigner';
import { SeatBlocksTab } from './SeatBlocksTab';
import { useCategories } from './useCategories';

/** Online channels only: rules are about online sales (the server refuses others). */
const onlineChannels: RefSource = {
  async load(q) {
    const res = await api.listSalesChannels({
      pageSize: 100,
      isActive: true,
      channelType: 'ONLINE',
      ...(q ? { q } : {}),
    });
    return ((res.data as unknown as Page).items ?? []).map((r) => ({ value: r.id, label: String(r.name) }));
  },
};

export const RULE_FIELDS: FieldDef[] = [
  {
    name: 'seatCategoryId',
    label: 'Seat category',
    kind: 'ref',
    required: true,
    ref: refFrom(api.listSeatCategories as never),
    span: 6,
  },
  {
    name: 'salesChannelId',
    label: 'Online channel',
    kind: 'ref',
    required: true,
    ref: onlineChannels,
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
  const { message } = AntApp.useApp();
  const [form] = Form.useForm();
  const rec = useRecord(SCREENS, id, form);
  const [stale, setStale] = useState(false);
  const [saving, setSaving] = useState(false);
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

  const save = async () => {
    setSaving(true);
    const out = await rec.save().finally(() => setSaving(false));
    setStale(out.stale);
    if (out.ok) {
      void message.success('Screen saved');
      if (id === null && out.row) void navigate(`/screens/${out.row.id}`, { replace: true });
    } else if (out.error) void message.error(describeError(out.error));
  };

  const loadRules = useCallback(
    async () => (await api.getOnlineSeatRules(id!)).data as TabData<OnlineSeatRule>,
    [id],
  );

  const main = (
    <Form form={form} layout="vertical" initialValues={initialValues}>
      <FieldsGrid groups={SCREENS.groups} />
      <Button type="primary" loading={saving} onClick={() => void save()}>
        Save
      </Button>
    </Form>
  );

  const tabs = [{ key: 'main', label: 'Screen', children: main }];
  if (id !== null && row) {
    tabs.push(
      {
        key: 'formats',
        label: 'Formats',
        children: <FormatsTab screenId={id} rowVersion={row.rowVersion ?? ''} onSaved={rec.bumpRowVersion} />,
      },
      {
        key: 'layout',
        label: `Seat layout (${String(row.capacity ?? 0)} seats)`,
        children: (
          // Publishing updates the screen's capacity (and its rowVersion): reload the record.
          <LayoutDesigner screenId={id} categories={categories} onPublished={() => void rec.load()} />
        ),
      },
      {
        key: 'blocks',
        label: 'Seat blocks',
        children: tz.data ? (
          <SeatBlocksTab screenId={id} timeZone={tz.data} categories={categories} />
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
            rowVersion={row.rowVersion ?? ''}
            onSaved={rec.bumpRowVersion}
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
      stale={stale}
      onReload={() => {
        setStale(false);
        void rec.load();
      }}
      onBack={() => void navigate(cinemaId ? `/cinemas/${cinemaId}?tab=screens` : '/screens')}
    >
      <Tabs items={tabs} destroyOnHidden />
    </RecordShell>
  );
}
