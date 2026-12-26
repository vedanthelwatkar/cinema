// The company's vouchers. Every cinema sees them; only head office makes and changes them.
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Select, Space, Table, Tag, Typography } from 'antd';
import { Link, useNavigate } from 'react-router';
import * as api from '../api/generated/backoffice';
import type { Voucher, VoucherPage } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { useCanTenantWide } from '../auth/useCan';
import { pageParams, useLastRealPage, useListParams } from '../lib/listParams';
import { formatDateTime, STAFF_TZ } from '../lib/time';
import { SearchBox } from '../masters/SearchBox';
import { discountText, voucherState } from './terms';

export const VOUCHERS = 'vouchers';

export function VouchersPage() {
  const navigate = useNavigate();
  const canCreate = useCanTenantWide('Vouchers', 'create');
  const { sp, setParam, pagination, correctPage } = useListParams();
  const q = sp.get('q');
  const active = sp.get('isActive');
  const params = {
    ...pageParams(sp),
    ...(q ? { q } : {}),
    ...(active === 'true' || active === 'false' ? { isActive: active === 'true' } : {}),
  };
  const list = useQuery({
    queryKey: [VOUCHERS, params],
    queryFn: async () => (await api.listVouchers(params)).data as VoucherPage,
  });
  useLastRealPage(list.data, correctPage);

  return (
    <>
      <Space style={{ marginBottom: 16, width: '100%', justifyContent: 'space-between' }}>
        <Typography.Title level={4} style={{ margin: 0 }}>
          Vouchers
        </Typography.Title>
        {canCreate && (
          <Button type="primary" onClick={() => void navigate('/vouchers/new')}>
            Add voucher
          </Button>
        )}
      </Space>
      <Space wrap style={{ marginBottom: 16 }}>
        <SearchBox q={q} placeholder="Name or whole code" onSearch={(v) => setParam('q', v.trim())} />
        <Select
          allowClear
          aria-label="Status"
          placeholder="Any status"
          style={{ width: 150 }}
          options={[
            { value: 'true', label: 'Active' },
            { value: 'false', label: 'Inactive' },
          ]}
          value={active ?? undefined}
          onChange={(v?: string) => setParam('isActive', v)}
        />
      </Space>
      {list.error && <Alert type="error" showIcon title={describeError(list.error)} />}
      <Table<Voucher>
        rowKey="id"
        loading={list.isLoading}
        dataSource={list.data?.items ?? []}
        pagination={pagination(list.data)}
        scroll={{ x: 'max-content' }}
        columns={[
          { title: 'Name', render: (_, v) => <Link to={`/vouchers/${String(v.id)}`}>{v.name}</Link> },
          { title: 'Code', render: (_, v) => v.code ?? `${String(v.codeCount)} generated codes` },
          { title: 'Discount', render: (_, v) => discountText(v) },
          {
            title: 'Valid (IST)',
            render: (_, v) => (
              <Space orientation="vertical" size={0}>
                <span>{formatDateTime(v.validFromUtc, STAFF_TZ)}</span>
                <span>to {formatDateTime(v.validToUtc, STAFF_TZ)}</span>
              </Space>
            ),
          },
          { title: 'Used', align: 'right', dataIndex: 'usedCount' },
          {
            title: 'Status',
            render: (_, v) => {
              const s = voucherState(v);
              return <Tag color={s.color}>{s.text}</Tag>;
            },
          },
        ]}
      />
    </>
  );
}
