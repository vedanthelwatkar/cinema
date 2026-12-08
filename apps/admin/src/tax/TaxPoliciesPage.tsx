// Tax policies list (mockup Tax-Policy-List): scope / state / derived status filters in the URL,
// newest first; new India or state drafts open the editor.
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router';
import { Alert, Button, Select, Space, Table, Tag, Typography } from 'antd';
import * as api from '../api/generated/backoffice';
import type { TaxPolicy, TaxPolicyPage } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { istDateTime } from './inputs';

const STATUS_COLOR: Record<string, string> = {
  DRAFT: 'default',
  SCHEDULED: 'blue',
  ACTIVE: 'green',
  EXPIRED: 'red',
};

export function TaxPoliciesPage() {
  const navigate = useNavigate();
  const [sp, setSp] = useSearchParams();
  const page = Number(sp.get('page')) || 1;
  const scope = sp.get('scope') || undefined;
  const status = sp.get('status') || undefined;
  const set = (k: string, v: string | undefined) => {
    const next = new URLSearchParams(sp);
    if (v) next.set(k, v);
    else next.delete(k);
    next.delete('page');
    setSp(next);
  };
  const q = useQuery({
    queryKey: ['tax-policies', page, scope, status],
    queryFn: async () =>
      (
        await api.listTaxPolicies({
          page,
          pageSize: 25,
          ...(scope ? { scope: scope as api.ListTaxPoliciesScope } : {}),
          ...(status ? { status: status as api.ListTaxPoliciesStatus } : {}),
        })
      ).data as TaxPolicyPage,
  });
  const states = useQuery({
    queryKey: ['states', 'all'],
    staleTime: 300_000,
    queryFn: async () => ((await api.listStates({ pageSize: 100 })).data as api.StatePage).items,
  });
  const stateName = (id: number | null) =>
    id === null ? 'India' : (states.data?.find((s) => s.id === id)?.name ?? `State ${String(id)}`);

  return (
    <>
      <Space style={{ marginBottom: 16, width: '100%', justifyContent: 'space-between' }}>
        <Typography.Title level={4} style={{ margin: 0 }}>
          Tax policies
        </Typography.Title>
        <Space>
          <Button onClick={() => void navigate('/tax/policies/new?scope=INDIA')}>
            New India (GST) draft
          </Button>
          <Button type="primary" onClick={() => void navigate('/tax/policies/new?scope=STATE')}>
            New state draft
          </Button>
        </Space>
      </Space>
      <Space style={{ marginBottom: 12 }}>
        <Select
          allowClear
          placeholder="Scope"
          aria-label="Scope"
          style={{ width: 160 }}
          value={scope}
          onChange={(v?: string) => set('scope', v)}
          options={[
            { value: 'INDIA', label: 'India' },
            { value: 'STATE', label: 'State' },
          ]}
        />
        <Select
          allowClear
          placeholder="Status"
          aria-label="Status"
          style={{ width: 160 }}
          value={status}
          onChange={(v?: string) => set('status', v)}
          options={['DRAFT', 'SCHEDULED', 'ACTIVE', 'EXPIRED'].map((s) => ({
            value: s,
            label: s.toLowerCase(),
          }))}
        />
      </Space>
      {q.error && <Alert type="error" showIcon message={describeError(q.error)} />}
      <Table<TaxPolicy>
        rowKey="id"
        loading={q.isLoading}
        dataSource={q.data?.items ?? []}
        onRow={(r) => ({
          onClick: () => void navigate(`/tax/policies/${String(r.id)}`),
          style: { cursor: 'pointer' },
        })}
        pagination={{
          current: page,
          pageSize: 25,
          total: q.data?.total ?? 0,
          onChange: (p) => {
            const next = new URLSearchParams(sp);
            next.set('page', String(p));
            setSp(next);
          },
        }}
        columns={[
          { title: 'Name', dataIndex: 'name' },
          { title: 'Applies to', render: (_, r) => stateName(r.stateId) },
          { title: 'Version', dataIndex: 'version' },
          { title: 'From (IST)', render: (_, r) => istDateTime(r.effectiveFromUtc) },
          { title: 'To (IST)', render: (_, r) => istDateTime(r.effectiveToUtc) || 'open' },
          {
            title: 'Status',
            render: (_, r) => (
              <Tag color={STATUS_COLOR[r.displayStatus]}>{r.displayStatus.toLowerCase()}</Tag>
            ),
          },
        ]}
      />
    </>
  );
}
