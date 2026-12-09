// Show tax per cinema (spec §12–14): a fixed amount per show charged only when a ticket is sold.
// Rules are append-only: a new amount starts later and ends the previous one (server rule).
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, App as AntApp, Button, Card, Form, Input, Space, Table, Typography } from 'antd';
import * as api from '../api/generated/backoffice';
import type { ShowTaxRule, ShowTaxRulePage } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { placeFieldErrors } from '../masters/useRecord';
import { FieldItem } from '../masters/fields';
import { refs } from '../masters/resources';
import { IstInput, MoneyInput, istDateTime, rupees } from './inputs';
import { validated } from '../lib/forms';

export function ShowTaxRulesPage() {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [form] = Form.useForm();
  const [cinemaId, setCinemaId] = useState<number | undefined>();
  const [saving, setSaving] = useState(false);
  const q = useQuery({
    queryKey: ['show-tax-rules', cinemaId],
    queryFn: async () =>
      (await api.listShowTaxRules({ pageSize: 100, ...(cinemaId ? { cinemaId } : {}) }))
        .data as ShowTaxRulePage,
  });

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
      await qc.invalidateQueries({ queryKey: ['show-tax-rules'] });
    } catch (err) {
      if (!placeFieldErrors(form, err)) void message.error(describeError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Typography.Title level={4}>Show tax</Typography.Title>
      <Card size="small" title="New amount for a cinema" style={{ marginBottom: 16 }}>
        <Form
          form={form}
          layout="inline"
          onValuesChange={(c: { cinemaId?: number }) => c.cinemaId && setCinemaId(c.cinemaId)}
        >
          <div style={{ minWidth: 260 }}>
            <FieldItem
              field={{ name: 'cinemaId', label: 'Cinema', kind: 'ref', ref: refs.cinema, required: true }}
            />
          </div>
          <Form.Item name="amountPaise" label="Per show" rules={[{ required: true, message: 'Required' }]}>
            <MoneyInput aria-label="Show tax amount" />
          </Form.Item>
          <Form.Item
            name="effectiveFromUtc"
            label="From (IST)"
            rules={[{ required: true, message: 'Required' }]}
          >
            <IstInput aria-label="Show tax from" />
          </Form.Item>
          <Form.Item name="remarks" label="Remarks">
            <Input />
          </Form.Item>
          <Button type="primary" loading={saving} onClick={() => void add()}>
            Add
          </Button>
        </Form>
      </Card>
      <Space style={{ marginBottom: 8 }}>
        {cinemaId ? 'Rules of the selected cinema' : 'All cinemas you can see'}
      </Space>
      {q.error && <Alert type="error" showIcon message={describeError(q.error)} />}
      <Table<ShowTaxRule>
        rowKey="id"
        size="small"
        loading={q.isLoading}
        dataSource={q.data?.items ?? []}
        pagination={false}
        columns={[
          { title: 'Cinema', dataIndex: 'cinemaId' },
          { title: 'Version', dataIndex: 'version' },
          { title: 'Per show', render: (_, r) => rupees(r.amountPaise) },
          { title: 'From (IST)', render: (_, r) => istDateTime(r.effectiveFromUtc) },
          { title: 'To (IST)', render: (_, r) => istDateTime(r.effectiveToUtc) || 'open' },
          { title: 'Remarks', dataIndex: 'remarks' },
        ]}
      />
    </>
  );
}
