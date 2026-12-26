// The company's own settings, saved as one record. Numbers only; the server decides what they may be.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, App as AntApp, Button, Card, Form, InputNumber, Spin, Typography } from 'antd';
import * as api from '../api/generated/backoffice';
import type { CompanySettings } from '../api/generated/backoffice';
import { describeError, isStale, STALE_MESSAGE } from '../api/errors';
import { useCanTenantWide } from '../auth/useCan';
import { validated } from '../lib/forms';
import { GuardedForm } from '../lib/GuardedForm';
import { placeFieldErrors } from '../lib/placeFieldErrors';
import { useUnsaved } from '../lib/unsaved';

type Values = Omit<CompanySettings, 'rowVersion'>;

const FIELDS: { name: keyof Values; label: string; min: number; max: number; help: string }[] = [
  {
    name: 'holdMinutes',
    label: 'Hold time (minutes)',
    min: 1,
    max: 60,
    help: 'How long seats are kept for a customer who has not paid yet. Counts from the next hold; seats held now keep their time.',
  },
  {
    name: 'maxSeatsPerBooking',
    label: 'Seats per booking',
    min: 1,
    max: 50,
    help: 'Online only. The box office can sell more at once. With 1, couple seats can only be sold at the box office.',
  },
  {
    name: 'maxHeldSeatsPerAddress',
    label: 'Held seats per internet address',
    min: 1,
    max: 1000,
    help: 'Seats that website visitors behind one address may hold at once in one show. Many phones share an address, so keep it well above the seats per booking.',
  },
  {
    name: 'businessDayStartHour',
    label: 'Business day starts at (hour, 0 to 23)',
    min: 0,
    max: 23,
    help: 'Only the default for new cinemas, and one of the business hours in the masters must start then. Existing cinemas keep the hours on their own page.',
  },
];

export function SettingsPage() {
  const { message } = AntApp.useApp();
  const [form] = Form.useForm<Values>();
  const unsaved = useUnsaved();
  const canEdit = useCanTenantWide('Settings', 'edit');
  const [rowVersion, setRowVersion] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [stale, setStale] = useState(false);
  const loads = useRef(0);

  const show = useCallback(
    ({ rowVersion: version, ...values }: CompanySettings) => {
      form.setFieldsValue(values);
      setRowVersion(version);
      unsaved.clear();
    },
    [form, unsaved],
  );

  const load = useCallback(async () => {
    const mine = ++loads.current;
    setLoading(true);
    setLoadError(null);
    try {
      const { data } = await api.getSettings();
      if (mine !== loads.current) return;
      show(data as CompanySettings);
      setStale(false);
    } catch (err) {
      if (mine === loads.current) setLoadError(err);
    } finally {
      if (mine === loads.current) setLoading(false);
    }
  }, [show]);

  useEffect(() => {
    void load();
    return () => {
      loads.current += 1;
    };
  }, [load]);

  const save = async () => {
    const values = await validated<Values>(form);
    if (!values || rowVersion === null) return;
    setSaving(true);
    try {
      show((await api.updateSettings({ ...values, rowVersion })).data as CompanySettings);
      void message.success('Settings saved');
    } catch (err) {
      if (isStale(err)) setStale(true);
      else {
        const rest = placeFieldErrors(form, err);
        if (rest) void message.error(rest);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Typography.Title level={4} style={{ marginTop: 0 }}>
        Settings
      </Typography.Title>
      {loadError !== null && (
        <Alert
          type="error"
          showIcon
          title={describeError(loadError)}
          action={<Button onClick={() => void load()}>Try again</Button>}
          style={{ marginBottom: 16 }}
        />
      )}
      {stale && (
        <Alert
          type="warning"
          showIcon
          title={STALE_MESSAGE}
          action={<Button onClick={() => void load()}>Reload</Button>}
          style={{ marginBottom: 16 }}
        />
      )}
      <Spin spinning={loading}>
        <Card>
          {/* Locked until the values are there: saving an empty form would change all of them. */}
          <GuardedForm<Values>
            form={form}
            unsaved={unsaved}
            disabled={loading || loadError !== null || saving || !canEdit}
          >
            {FIELDS.map((f) => (
              <Form.Item
                key={f.name}
                name={f.name}
                label={f.label}
                extra={f.help}
                rules={[{ required: true, message: 'Required' }]}
              >
                <InputNumber style={{ width: '100%' }} min={f.min} max={f.max} precision={0} />
              </Form.Item>
            ))}
            {canEdit && (
              <Button type="primary" loading={saving} onClick={() => void save()}>
                Save
              </Button>
            )}
          </GuardedForm>
        </Card>
      </Spin>
    </>
  );
}
