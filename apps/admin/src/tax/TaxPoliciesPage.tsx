// Tax policies list (mockup Tax-Policy-List): scope / state / derived status filters in the URL,
// newest first; new India or state drafts open the editor.
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router';
import { Alert, Button, Select, Space, Table, Typography } from 'antd';
import * as api from '../api/generated/backoffice';
import type { TaxPolicy, TaxPolicyPage } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { useCanTenantWide } from '../auth/useCan';
import { enumOptions } from '../lib/labels';
import { pageParams, useLastRealPage, useListParams } from '../lib/listParams';
import { formatDateTime, STAFF_TZ } from '../lib/time';
import { useRefLabel } from '../masters/refLabels';
import { refs } from '../masters/resources';
import { OldTaxNotice } from './OldTaxNotice';
import { PolicyStatus } from './PolicyStatus';

export function TaxPoliciesPage() {
  const navigate = useNavigate();
  const canCreate = useCanTenantWide('Tax', 'create');
  const { sp, setParam, pagination, correctPage } = useListParams();
  const params = pageParams(sp);
  const scope = sp.get('scope') || undefined;
  const status = sp.get('status') || undefined;
  const q = useQuery({
    queryKey: ['tax-policies', params, scope, status],
    queryFn: async () =>
      (
        await api.listTaxPolicies({
          ...params,
          ...(scope ? { scope: scope as api.ListTaxPoliciesScope } : {}),
          ...(status ? { status: status as api.ListTaxPoliciesStatus } : {}),
        })
      ).data as TaxPolicyPage,
  });
  useLastRealPage(q.data, correctPage);
  const stateLabel = useRefLabel(refs.state);

  return (
    <>
      <OldTaxNotice />
      <Space style={{ marginBottom: 16, width: '100%', justifyContent: 'space-between' }}>
        <Typography.Title level={4} style={{ margin: 0 }}>
          Tax policies
        </Typography.Title>
        {canCreate && (
          <Space>
            <Button onClick={() => void navigate('/tax/policies/new?scope=INDIA')}>
              New India (GST) draft
            </Button>
            <Button type="primary" onClick={() => void navigate('/tax/policies/new?scope=STATE')}>
              New state draft
            </Button>
          </Space>
        )}
      </Space>
      <Space style={{ marginBottom: 12 }}>
        <Select
          allowClear
          placeholder="Scope"
          aria-label="Scope"
          style={{ width: 160 }}
          value={scope}
          onChange={(v?: string) => setParam('scope', v)}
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
          onChange={(v?: string) => setParam('status', v)}
          options={enumOptions(api.ListTaxPoliciesStatus)}
        />
      </Space>
      {q.error && <Alert type="error" showIcon title={describeError(q.error)} />}
      <Table<TaxPolicy>
        rowKey="id"
        loading={q.isLoading}
        dataSource={q.data?.items ?? []}
        pagination={pagination(q.data)}
        columns={[
          { title: 'Name', render: (_, r) => <Link to={`/tax/policies/${String(r.id)}`}>{r.name}</Link> },
          { title: 'Applies to', render: (_, r) => (r.stateId === null ? 'India' : stateLabel(r.stateId)) },
          { title: 'Version', dataIndex: 'version' },
          { title: 'From (IST)', render: (_, r) => formatDateTime(r.effectiveFromUtc, STAFF_TZ) },
          { title: 'To (IST)', render: (_, r) => formatDateTime(r.effectiveToUtc, STAFF_TZ) || 'open' },
          {
            title: 'Status',
            render: (_, r) => <PolicyStatus status={r.displayStatus} />,
          },
        ]}
      />
    </>
  );
}
