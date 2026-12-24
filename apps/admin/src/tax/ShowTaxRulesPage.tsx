// Show tax per cinema (spec §12–14): a fixed amount per show charged only when a ticket is sold.
// Rules are append-only: a new amount starts later and ends the previous one (server rule).
import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Alert, App as AntApp, Button, Card, Form, Input, Space, Table, Typography } from 'antd';
import * as api from '../api/generated/backoffice';
import type { ShowTaxRule, ShowTaxRulePage } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { placeFieldErrors } from '../lib/placeFieldErrors';
import { FieldItem } from '../masters/fields';
import { useCan } from '../auth/useCan';
import { useRefLabel } from '../masters/refLabels';
import { refs } from '../masters/resources';
import { useAfterSave } from '../lib/afterSave';
import { DateTimeInput, dateTimeRule } from '../lib/DateTimeInput';
import { formatMoney } from '../lib/money';
import { MoneyInput } from '../lib/MoneyInput';
import { formatDateTime, STAFF_TZ } from '../lib/time';
import { validated } from '../lib/forms';

const PAGE_SIZE = 25;

export function ShowTaxRulesPage() {
  const { message } = AntApp.useApp();
  const afterSave = useAfterSave();
  const [form] = Form.useForm();
  const [cinemaId, setCinemaId] = useState<number | undefined>();
  const [page, setPage] = useState(1);
  const [saving, setSaving] = useState(false);
  // Paged on the server: rules are append-only, so the list only grows (A7.6).
  const q = useQuery({
    queryKey: ['show-tax-rules', cinemaId, page],
    queryFn: async () =>
      (await api.listShowTaxRules({ page, pageSize: PAGE_SIZE, ...(cinemaId ? { cinemaId } : {}) }))
        .data as ShowTaxRulePage,
    // keep the total while the next page loads, or the table snaps back to page 1
    placeholderData: keepPreviousData,
  });
  const cinemaLabel = useRefLabel(refs.cinema);
  const canCreate = useCan('Tax', 'create');

  const add = async () => {
    const v = await validated(form);
    if (!v) return;
    setSaving(true);
    try {
      await api.createShowTaxRule({
        cinemaId: v.cinemaId as number,
        amountPaise: v.amountPaise as number,
        effectiveFromUtc: v.effectiveFromUtc as string,
        remarks: (v.remarks as string) || null,
      });
      void message.success('Show tax rule added');
      form.resetFields();
      await afterSave('show-tax-rules');
    } catch (err) {
      const rest = placeFieldErrors(form, err);
      if (rest) void message.error(rest);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Typography.Title level={4}>Show tax</Typography.Title>
      <Card
        size="small"
        title={canCreate ? 'New amount for a cinema' : 'Cinema'}
        style={{ marginBottom: 16 }}
      >
        <Form
          form={form}
          layout="inline"
          onValuesChange={(c: { cinemaId?: number | null }) => {
            // clearing the cinema clears the filter too (A90)
            if (!('cinemaId' in c)) return;
            setCinemaId(c.cinemaId ?? undefined);
            setPage(1);
          }}
        >
          <div style={{ minWidth: 260 }}>
            <FieldItem
              field={{ name: 'cinemaId', label: 'Cinema', kind: 'ref', ref: refs.cinema, required: true }}
            />
          </div>
          {canCreate && (
            <>
              {' '}
              <Form.Item
                name="amountPaise"
                label="Per show"
                rules={[{ required: true, message: 'Required' }]}
              >
                <MoneyInput aria-label="Show tax amount" />
              </Form.Item>
              <Form.Item
                name="effectiveFromUtc"
                label="From (IST)"
                rules={[{ required: true, message: 'Required' }, dateTimeRule]}
              >
                <DateTimeInput timeZone={STAFF_TZ} aria-label="Show tax from" />
              </Form.Item>
              <Form.Item name="remarks" label="Remarks">
                <Input />
              </Form.Item>
              <Button type="primary" loading={saving} onClick={() => void add()}>
                Add
              </Button>
            </>
          )}
        </Form>
      </Card>
      <Space style={{ marginBottom: 8 }}>
        {cinemaId ? 'Rules of the selected cinema' : 'All cinemas you can see'}
      </Space>
      {q.error && <Alert type="error" showIcon title={describeError(q.error)} />}
      <Table<ShowTaxRule>
        rowKey="id"
        size="small"
        loading={q.isLoading}
        dataSource={q.data?.items ?? []}
        pagination={{
          current: page,
          pageSize: PAGE_SIZE,
          total: q.data?.total ?? 0,
          showSizeChanger: false,
          onChange: setPage,
        }}
        columns={[
          {
            title: 'Cinema',
            render: (_, r) => cinemaLabel(r.cinemaId),
          },
          { title: 'Version', dataIndex: 'version' },
          { title: 'Per show', render: (_, r) => formatMoney(r.amountPaise) },
          { title: 'From (IST)', render: (_, r) => formatDateTime(r.effectiveFromUtc, STAFF_TZ) },
          { title: 'To (IST)', render: (_, r) => formatDateTime(r.effectiveToUtc, STAFF_TZ) || 'open' },
          { title: 'Remarks', dataIndex: 'remarks' },
        ]}
      />
    </>
  );
}
