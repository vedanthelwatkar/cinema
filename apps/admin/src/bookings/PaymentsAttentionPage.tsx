// Payments we could not check or settle several times in a row. We keep trying; somebody has to find out why.
import { useQuery } from '@tanstack/react-query';
import { Alert, Space, Table, Tag, Typography } from 'antd';
import * as api from '../api/generated/backoffice';
import type { PaymentAttention, PaymentAttentionPage } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { pageParams, useLastRealPage, useListParams } from '../lib/listParams';
import { formatMoney } from '../lib/money';
import { formatDateTime } from '../lib/time';
import { BookingLink, CustomerCell, gatewayMoney, ShowCell, StatusTag } from './shared';

export function PaymentsAttentionPage() {
  const { sp, pagination, correctPage } = useListParams();
  const params = pageParams(sp);
  const q = useQuery({
    queryKey: ['payments-attention', params],
    queryFn: async () => (await api.listPaymentsNeedingAttention(params)).data as PaymentAttentionPage,
  });
  useLastRealPage(q.data, correctPage);

  return (
    <>
      <Typography.Title level={4}>Payments to check</Typography.Title>
      <Typography.Paragraph type="secondary">
        These payments could not be checked or settled five times or more. The system keeps trying. Look the
        order up at the gateway, and check the payment account in Settings.
      </Typography.Paragraph>
      {q.error && <Alert type="error" showIcon title={describeError(q.error)} />}
      <Table<PaymentAttention>
        rowKey="id"
        loading={q.isLoading}
        dataSource={q.data?.items ?? []}
        pagination={pagination(q.data)}
        scroll={{ x: 'max-content' }}
        locale={{ emptyText: q.error ? ' ' : 'Nothing needs attention' }}
        columns={[
          {
            title: 'Amount',
            render: (_, p) => (
              <Space orientation="vertical" size={0}>
                <Typography.Text strong>{formatMoney(p.amountPaise)}</Typography.Text>
                {p.capturedPaise !== null && (
                  <Typography.Text type="secondary">
                    Received {gatewayMoney(p.capturedPaise, p.capturedCurrency)}
                  </Typography.Text>
                )}
              </Space>
            ),
          },
          {
            title: 'Payment',
            render: (_, p) => (
              <Space orientation="vertical" size={4}>
                <StatusTag status={p.status} />
                {p.isMoneySeen && <Tag color="orange">Money was received</Tag>}
              </Space>
            ),
          },
          { title: 'Failed tries', dataIndex: 'failedTries', align: 'right' },
          { title: 'Customer', render: (_, p) => <CustomerCell customer={p.customer} /> },
          { title: 'Show', render: (_, p) => <ShowCell show={p.show} /> },
          { title: 'Ticket', render: (_, p) => <BookingLink booking={p.booking} /> },
          {
            title: 'Gateway order',
            render: (_, p) =>
              p.gatewayOrderId && <Typography.Text copyable>{p.gatewayOrderId}</Typography.Text>,
          },
          { title: 'Started', render: (_, p) => formatDateTime(p.createdAtUtc, p.show.timeZone) },
          { title: 'Next try', render: (_, p) => formatDateTime(p.nextCheckAtUtc, p.show.timeZone) },
        ]}
      />
    </>
  );
}
