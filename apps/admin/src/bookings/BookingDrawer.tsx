// One booking: the seats with their price, and every payment for it with its refund.
import { useQuery } from '@tanstack/react-query';
import { Alert, Descriptions, Drawer, Space, Spin, Table, Typography } from 'antd';
import * as api from '../api/generated/backoffice';
import type { BookingDetail, BookingPayment, BookingSeat } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { enumLabel } from '../lib/labels';
import { formatMoney } from '../lib/money';
import { formatDateTime } from '../lib/time';
import { CustomerCell, gatewayMoney, reasonText, ShowCell, StatusTag } from './shared';

const BREAKUP: [keyof BookingSeat['breakup'], string][] = [
  ['netPaise', 'Net'],
  ['cgstPaise', 'CGST'],
  ['sgstPaise', 'SGST'],
  ['serviceChargePaise', 'Service charge'],
  ['tmcPaise', 'TMC'],
  ['cessPaise', 'Cess'],
  ['lbetPaise', 'LBET'],
];

function Details({ booking: b }: { booking: BookingDetail }) {
  const time = (utc: string | null) => formatDateTime(utc, b.show.timeZone);
  const facts: [string, React.ReactNode][] = [
    ['Status', <StatusTag key="s" status={b.status} />],
    ['Show', <ShowCell key="w" show={b.show} />],
    ['Customer', <CustomerCell key="c" customer={b.customer} />],
    ['Sold through', [b.channel, b.partner, b.partnerRef].filter(Boolean).join(', ')],
    ['Sold at', time(b.confirmedAtUtc)],
    ['Checked in', time(b.checkedInAtUtc) || 'No'],
    ...(b.cancelledAtUtc
      ? ([
          ['Cancelled at', time(b.cancelledAtUtc)],
          ['Why cancelled', b.cancelReason],
        ] as [string, React.ReactNode][])
      : []),
    ...(b.voucherCode
      ? ([
          ['Voucher', `${b.voucherCode}, ${formatMoney(b.discountPaise)} off`],
          ['Paid', formatMoney(b.totalPaise - b.discountPaise)],
        ] as [string, React.ReactNode][])
      : []),
    ['Seller', [b.seller.legalName, b.seller.gstin].filter(Boolean).join(', GSTIN ')],
  ];
  // Parts of the price that no seat of this booking has would only be columns of zeros.
  const parts = BREAKUP.filter(([k]) => k === 'netPaise' || b.seats.some((s) => s.breakup[k] !== 0));
  return (
    <Space orientation="vertical" size="large" style={{ width: '100%' }}>
      <Descriptions
        column={1}
        size="small"
        bordered
        items={facts.map(([label, children]) => ({ key: label, label, children }))}
      />
      <Table<BookingSeat>
        title={() => <Typography.Text strong>Seats, {formatMoney(b.totalPaise)}</Typography.Text>}
        rowKey="seatId"
        size="small"
        pagination={false}
        scroll={{ x: 'max-content' }}
        dataSource={b.seats}
        columns={[
          { title: 'Seat', dataIndex: 'label' },
          { title: 'Category', dataIndex: 'category' },
          { title: 'Price', align: 'right', render: (_, s) => formatMoney(s.pricePaise) },
          ...(b.seats.some((s) => s.rebatePaise !== 0)
            ? [
                {
                  title: 'Rebate',
                  align: 'right' as const,
                  render: (_: unknown, s: BookingSeat) => formatMoney(s.rebatePaise),
                },
              ]
            : []),
          { title: 'To pay', align: 'right', render: (_, s) => formatMoney(s.payablePaise) },
          ...parts.map(([k, title]) => ({
            title,
            align: 'right' as const,
            render: (_: unknown, s: BookingSeat) => formatMoney(s.breakup[k]),
          })),
        ]}
      />
      <Table<BookingPayment>
        title={() => <Typography.Text strong>Payments</Typography.Text>}
        rowKey="id"
        size="small"
        pagination={false}
        scroll={{ x: 'max-content' }}
        dataSource={b.payments}
        locale={{
          emptyText:
            b.discountPaise > 0 && b.discountPaise === b.totalPaise
              ? 'Nothing to pay: the voucher covered the whole price'
              : 'No payment through our gateway',
        }}
        columns={[
          {
            title: 'Payment',
            render: (_, p) => (
              <Space orientation="vertical" size={0}>
                <StatusTag status={p.status} />
                <Typography.Text type="secondary">{time(p.createdAtUtc)}</Typography.Text>
              </Space>
            ),
          },
          { title: 'Asked', align: 'right', render: (_, p) => formatMoney(p.amountPaise) },
          {
            title: 'Received',
            align: 'right',
            render: (_, p) => gatewayMoney(p.capturedPaise, p.capturedCurrency),
          },
          {
            title: 'Paid with',
            render: (_, p) => (
              <Space orientation="vertical" size={0}>
                <span>
                  {enumLabel(p.provider)}
                  {p.method && `, ${p.method}`}
                </span>
                {[p.reference, p.gatewayOrderId, p.gatewayPaymentId].filter(Boolean).map((id) => (
                  <Typography.Text key={id} type="secondary" copyable>
                    {id}
                  </Typography.Text>
                ))}
              </Space>
            ),
          },
          {
            title: 'Refund',
            render: (_, p) =>
              p.refund && (
                <Space orientation="vertical" size={0}>
                  <span>
                    <StatusTag status={p.refund.status} />{' '}
                    {gatewayMoney(p.refund.amountPaise, p.capturedCurrency)}
                  </span>
                  {p.reason && <Typography.Text type="secondary">{reasonText(p.reason)}</Typography.Text>}
                  {p.refund.settledOutsideRef && (
                    <Typography.Text type="secondary">Reference {p.refund.settledOutsideRef}</Typography.Text>
                  )}
                </Space>
              ),
          },
        ]}
      />
    </Space>
  );
}

export function BookingDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const q = useQuery({
    queryKey: ['bookings', 'one', id],
    queryFn: async () => (await api.getBooking(id)).data as BookingDetail,
  });
  return (
    <Drawer open size={860} title={q.data ? `Booking ${q.data.bookingCode}` : 'Booking'} onClose={onClose}>
      {q.isLoading && <Spin />}
      {q.error && <Alert type="error" showIcon title={describeError(q.error)} />}
      {q.data && <Details booking={q.data} />}
    </Drawer>
  );
}
