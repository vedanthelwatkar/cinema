// Finding a booking: by mobile number, by its code, or by show. The server decides which cinemas count.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Empty, Input, Select, Space, Table, Typography } from 'antd';
import * as api from '../api/generated/backoffice';
import { SearchBookingsStatus } from '../api/generated/backoffice';
import type { Booking, BookingPage, SearchBookingsParams } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { useCan } from '../auth/useCan';
import { enumOptions } from '../lib/labels';
import { pageParams, positiveInt, useLastRealPage, useListParams } from '../lib/listParams';
import { formatMoney } from '../lib/money';
import { formatDateTime } from '../lib/time';
import { BookingDrawer } from './BookingDrawer';
import { ShowPicker } from './ShowPicker';
import { CustomerCell, ShowCell, StatusTag } from './shared';

const MOBILE = /^[6-9]\d{9}$/;
const CODE = /^[0-9A-HJKMNP-TV-Z]{10}$/;

/** What was typed, as a filter: "+91 98765 43210" is a mobile number, "ab12…" a code; null = neither. */
export function readSearch(text: string): { mobile?: string; code?: string } | null {
  const plain = text.replace(/[\s-]/g, '').toUpperCase();
  const mobile = plain.replace(/^(\+91|91(?=\d{10}$)|0(?=\d{10}$))/, '');
  if (MOBILE.test(mobile)) return { mobile };
  return CODE.test(plain) ? { code: plain } : null;
}

export function BookingsPage() {
  const { sp, setParams, setParam, pagination, correctPage } = useListParams();
  const bookingCode = sp.get('code') ?? undefined;
  // Never in the address: the browser of a shared computer remembers it. A booking code is the other search.
  const [phone, setPhone] = useState<string>();
  const mobile = bookingCode ? undefined : phone;
  const showId = positiveInt(sp.get('showId')) ?? undefined;
  const status = Object.values(SearchBookingsStatus).find((s) => s === sp.get('status'));
  const params: SearchBookingsParams = { ...pageParams(sp), mobile, bookingCode, showId, status };
  const asked = Boolean(mobile ?? bookingCode ?? showId);
  const open = sp.get('open');
  const searched = mobile ?? bookingCode ?? '';
  // What is typed stays until another search arrives through the address (Back, a link).
  const [typed, setTyped] = useState({ text: searched, searched });
  if (typed.searched !== searched) setTyped({ text: searched, searched });
  const [unclear, setUnclear] = useState(false);
  const canPickShow = useCan('Schedules', 'read');
  const canPickCinema = useCan('Cinemas', 'read');

  const q = useQuery({
    queryKey: ['bookings', params],
    enabled: asked,
    queryFn: async () => (await api.searchBookings(params)).data as BookingPage,
  });
  useLastRealPage(q.data, correctPage);

  const search = (text: string) => {
    const found = text.trim() ? readSearch(text) : {};
    setUnclear(found === null);
    if (!found) return;
    setPhone(found.mobile);
    setParams({ code: found.code ?? null, open: null });
  };

  return (
    <>
      <Typography.Title level={4}>Bookings</Typography.Title>
      <Space wrap align="start" style={{ marginBottom: 16 }}>
        <Space orientation="vertical" size={0}>
          <Input.Search
            allowClear
            aria-label="Mobile number or booking code"
            placeholder="Mobile number or booking code"
            style={{ width: 300 }}
            status={unclear ? 'error' : undefined}
            value={typed.text}
            onChange={(e) => setTyped({ text: e.target.value, searched })}
            onSearch={search}
          />
          {unclear && (
            <Typography.Text type="danger">
              Type a mobile number of 10 digits, or a booking code of 10 letters and digits.
            </Typography.Text>
          )}
        </Space>
        {canPickShow && canPickCinema && (
          <ShowPicker
            showId={showId ?? null}
            onChange={(id) => setParams({ showId: id === null ? null : String(id), open: null })}
          />
        )}
        <Select
          allowClear
          aria-label="Status"
          placeholder="Any status"
          style={{ width: 150 }}
          options={enumOptions(SearchBookingsStatus)}
          value={status}
          onChange={(v?: string) => setParam('status', v)}
        />
      </Space>
      {q.error && <Alert type="error" showIcon title={describeError(q.error)} />}
      {asked ? (
        <Table<Booking>
          rowKey="id"
          loading={q.isLoading}
          dataSource={q.data?.items ?? []}
          pagination={pagination(q.data)}
          scroll={{ x: 'max-content' }}
          columns={[
            {
              title: 'Booking',
              render: (_, b) => (
                <Button type="link" style={{ padding: 0 }} onClick={() => setParams({ open: b.id }, true)}>
                  {b.bookingCode}
                </Button>
              ),
            },
            { title: 'Status', render: (_, b) => <StatusTag status={b.status} /> },
            { title: 'Show', render: (_, b) => <ShowCell show={b.show} /> },
            { title: 'Customer', render: (_, b) => <CustomerCell customer={b.customer} /> },
            { title: 'Seats', dataIndex: 'seatCount', align: 'right' },
            {
              title: 'Paid',
              align: 'right',
              render: (_, b) => formatMoney(b.totalPaise - b.discountPaise),
            },
            {
              title: 'Sold',
              render: (_, b) => (
                <Space orientation="vertical" size={0}>
                  {formatDateTime(b.confirmedAtUtc, b.show.timeZone)}
                  <Typography.Text type="secondary">{b.partner ?? b.channel}</Typography.Text>
                </Space>
              ),
            },
          ]}
        />
      ) : (
        <Empty description="Search by mobile number or booking code, or choose a show." />
      )}
      {open && <BookingDrawer id={open} onClose={() => setParams({ open: null }, true)} />}
    </>
  );
}
