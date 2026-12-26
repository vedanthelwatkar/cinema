// The bookings made with one voucher, in the cinemas this user may see.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Alert, Card, Table, Typography } from 'antd';
import { Link } from 'react-router';
import * as api from '../api/generated/backoffice';
import type { VoucherUsagePage, VoucherUse } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { useCan } from '../auth/useCan';
import { StatusTag } from '../bookings/shared';
import { DEFAULT_PAGE_SIZE } from '../lib/listParams';
import { formatMoney } from '../lib/money';
import { formatDateTime } from '../lib/time';
import { VOUCHERS } from './VouchersPage';

export function VoucherUsage({ id }: { id: number }) {
  const [page, setPage] = useState(1);
  const canOpen = useCan('Bookings', 'read');
  const q = useQuery({
    queryKey: [VOUCHERS, 'usage', id, page],
    queryFn: async () =>
      (await api.listVoucherUsage(id, { page, pageSize: DEFAULT_PAGE_SIZE })).data as VoucherUsagePage,
  });
  return (
    <Card title="Used in" style={{ marginTop: 16 }}>
      {q.error && <Alert type="error" showIcon title={describeError(q.error)} />}
      {q.data && (
        <Typography.Paragraph>
          {q.data.total} {q.data.total === 1 ? 'booking' : 'bookings'},{' '}
          {formatMoney(q.data.totalDiscountPaise)} off in total. A cancelled booking keeps its voucher used.
        </Typography.Paragraph>
      )}
      <Table<VoucherUse>
        rowKey="bookingId"
        size="small"
        loading={q.isLoading}
        dataSource={q.data?.items ?? []}
        scroll={{ x: 'max-content' }}
        pagination={{
          current: page,
          pageSize: DEFAULT_PAGE_SIZE,
          total: q.data?.total ?? 0,
          showSizeChanger: false,
          onChange: setPage,
        }}
        columns={[
          {
            title: 'Booking',
            render: (_, u) =>
              canOpen ? (
                <Link to={`/bookings?code=${u.bookingCode}&open=${u.bookingId}`}>{u.bookingCode}</Link>
              ) : (
                u.bookingCode
              ),
          },
          { title: 'Status', render: (_, u) => <StatusTag status={u.status} /> },
          { title: 'Code', dataIndex: 'code' },
          { title: 'Cinema', dataIndex: 'cinema' },
          { title: 'Tickets', align: 'right', render: (_, u) => formatMoney(u.totalPaise) },
          { title: 'Discount', align: 'right', render: (_, u) => formatMoney(u.discountPaise) },
          { title: 'Sold', render: (_, u) => formatDateTime(u.confirmedAtUtc, u.timeZone) },
        ]}
      />
    </Card>
  );
}
