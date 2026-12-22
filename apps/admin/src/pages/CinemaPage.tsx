// Cinema record (mockups Cinema-Opening-Masters / V1_CinemaOpeningMaster): details, then the
// weekly operating hours and the seat rules (D83), each saved as one PUT with the cinema's rowVersion. A cinema outside the
// user's assigned cinemas is a 404 from the server, shown as "not found".
import { useCallback, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { Form } from 'antd';
import * as api from '../api/generated/backoffice';
import type { CinemaOperatingHoursInputItemsItem } from '../api/generated/backoffice';
import type { FieldDef } from '../masters/fields';
import { CINEMAS } from '../masters/resources';
import { TabListEditor } from '../masters/TabListEditor';
import type { TabData } from '../masters/TabListEditor';
import { useRecord } from '../masters/useRecord';
import { RecordShell, RecordTabs } from './RecordShell';
import type { RecordTab } from './RecordShell';
import { CinemaScreensTab } from '../screens/CinemaScreensTab';
import { HouseReleaseRulesTab, SeatChannelRulesTab } from './CinemaSeatRulesTabs';

type Hours = CinemaOperatingHoursInputItemsItem;

export const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const HOUR_FIELDS: FieldDef[] = [
  {
    name: 'dayOfWeek',
    label: 'Day',
    kind: 'select',
    required: true,
    options: DAYS.map((d, i) => ({ value: i + 1, label: d })),
    span: 6,
  },
  { name: 'isClosed', label: 'Closed', kind: 'switch', span: 3, defaultValue: false },
  { name: 'opensAt', label: 'Opens', kind: 'time', span: 5 },
  { name: 'closesAt', label: 'Closes', kind: 'time', span: 5, help: 'Earlier than opening = after midnight' },
];

/** Form rows → request items: closed days carry no times (the server refuses them otherwise). */
export function toHourItems(items: Record<string, unknown>[]): Hours[] {
  return items.map((i) => {
    const isClosed = i.isClosed === true;
    return {
      dayOfWeek: Number(i.dayOfWeek),
      isClosed,
      opensAt: isClosed ? null : ((i.opensAt as string | undefined) ?? null),
      closesAt: isClosed ? null : ((i.closesAt as string | undefined) ?? null),
    };
  });
}

export function CinemaPage() {
  const { id: idParam } = useParams();
  const [sp] = useSearchParams();
  const [tab, setTab] = useState(sp.get('tab') ?? 'main');
  const id = idParam && idParam !== 'new' ? Number(idParam) : null;
  const navigate = useNavigate();
  const [form] = Form.useForm();
  const rec = useRecord(CINEMAS, id, form);

  const loadHours = useCallback(
    async () => (await api.getCinemaOperatingHours(id!)).data as TabData<Hours>,
    [id],
  );
  const row = rec.row;

  const tabs: RecordTab[] = [];
  if (id !== null && row)
    tabs.push({
      key: 'hours',
      label: 'Operating hours',
      children: (
        <TabListEditor<Hours>
          load={loadHours}
          save={async (body) => (await api.replaceCinemaOperatingHours(id, body)).data as TabData<Hours>}
          record={rec.link}
          fields={HOUR_FIELDS}
          newItem={() => ({ isClosed: false, opensAt: '09:00', closesAt: '23:00' })}
          max={7}
          addLabel="Add day"
          toItems={toHourItems}
        />
      ),
    });
  if (id !== null && row)
    tabs.push({ key: 'screens', label: 'Screens', children: <CinemaScreensTab cinemaId={id} /> });
  if (id !== null && row) {
    tabs.push(
      {
        key: 'channel-rules',
        label: 'Seat channel rules',
        children: <SeatChannelRulesTab cinemaId={id} record={rec.link} />,
      },
      {
        key: 'house-release',
        label: 'House seat release',
        children: <HouseReleaseRulesTab cinemaId={id} record={rec.link} />,
      },
    );
  }

  return (
    <RecordShell
      title={id === null ? 'New cinema' : String(row?.name ?? 'Cinema')}
      isActive={row?.isActive}
      loading={rec.loading}
      loadError={rec.loadError}
      stale={rec.stale}
      onReload={() => void rec.reload()}
      onBack={() => void navigate('/cinemas')}
    >
      <RecordTabs
        main={{ key: 'main', label: 'Cinema', children: rec.mainForm() }}
        tabs={tabs}
        generation={rec.generation}
        activeKey={tabs.some((t) => t.key === tab) ? tab : 'main'}
        onChange={setTab}
      />
    </RecordShell>
  );
}
