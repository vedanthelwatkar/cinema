// What the three pages about sales have in common: a show, a customer and an amount in a table cell.
import { Space, Tag, Typography } from 'antd';
import { Link } from 'react-router';
import type { BookingCustomer, BookingShow } from '../api/generated/backoffice';
import { enumLabel } from '../lib/labels';
import { formatMoney } from '../lib/money';
import { formatDateTime } from '../lib/time';
import { useCan } from '../auth/useCan';

const COLORS: Record<string, string> = {
  CONFIRMED: 'green',
  CAPTURED: 'green',
  SUCCEEDED: 'green',
  SETTLED_OUTSIDE: 'blue',
  FAILED: 'red',
  CANCELLED: 'red',
};
export const StatusTag = ({ status }: { status: string }) => (
  <Tag color={COLORS[status]}>{enumLabel(status)}</Tag>
);

/** Film, place and the time on the cinema's clock. */
export const ShowCell = ({ show }: { show: BookingShow }) => (
  <Space orientation="vertical" size={0}>
    <span>{show.movie}</span>
    <Typography.Text type="secondary">
      {show.cinema}, {show.screen}
    </Typography.Text>
    <Typography.Text type="secondary">{formatDateTime(show.startsAtUtc, show.timeZone)}</Typography.Text>
  </Space>
);

export const CustomerCell = ({ customer: c }: { customer: BookingCustomer }) =>
  c.name || c.mobile || c.email ? (
    <Space orientation="vertical" size={0}>
      {c.name && <span>{c.name}</span>}
      {c.mobile && <Typography.Text type="secondary">{c.mobile}</Typography.Text>}
      {c.email && <Typography.Text type="secondary">{c.email}</Typography.Text>}
    </Space>
  ) : (
    <Typography.Text type="secondary">Not known</Typography.Text>
  );

/** The hold's booking, as a link for those who may open it. */
export function BookingLink({ booking }: { booking: { id: string; bookingCode: string } | null }) {
  const canOpen = useCan('Bookings', 'read');
  if (!booking) return <Typography.Text type="secondary">No ticket</Typography.Text>;
  return canOpen ? (
    <Link to={`/bookings?code=${booking.bookingCode}&open=${booking.id}`}>{booking.bookingCode}</Link>
  ) : (
    <>{booking.bookingCode}</>
  );
}

/** Money the gateway took or gives back. Of another currency: its smallest unit, because we don't know its decimals. */
export function gatewayMoney(amount: number | null, currency: string | null): string {
  if (amount === null) return '';
  return currency === null || currency === 'INR'
    ? formatMoney(amount)
    : `${String(amount)} (smallest unit of ${currency})`;
}

const REASONS: Record<string, string> = {
  HOLD_ENDED: 'Paid after the time was up',
  SEATS_LOST: 'The seats were sold to somebody else',
  SHOW_CANCELLED: 'The show was cancelled',
  SHOW_OVER: 'The show was over',
  REFUNDED_OUTSIDE: 'Refunded at the gateway',
  ALREADY_BOOKED: 'The seats already had a ticket',
  AMOUNT_MISMATCH: 'The paid amount was not the price',
  DUPLICATE_CAPTURE: 'Paid twice',
};
export const reasonText = (reason: string): string => REASONS[reason] ?? enumLabel(reason);
