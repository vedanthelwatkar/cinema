// Every price change of a show, newest first (needs Pricing:read).
import { useInfiniteQuery } from '@tanstack/react-query';
import { Alert, Button, Table } from 'antd';
import type { TableProps } from 'antd';
import * as api from '../api/generated/backoffice';
import type { PriceChange, PriceChangePage } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { useCan } from '../auth/useCan';
import { enumLabel } from '../lib/labels';
import { formatMoney } from '../lib/money';
import { formatDateTime } from '../lib/time';
import { useRefLabel } from '../masters/refLabels';
import { refFrom } from '../masters/resources';
import type { PriceRow } from './showForm';

const users = refFrom(api.listUsers, api.getUser);

function UserName({ id }: { id: number | null }) {
  return <>{useRefLabel(users)(id)}</>;
}

const change = (from: number | null, to: number | null) =>
  from === to ? formatMoney(to) || '—' : `${formatMoney(from) || 'none'} → ${formatMoney(to) || 'none'}`;

export function PriceHistory({
  showId,
  rows,
  timeZone,
}: {
  showId: number;
  rows: PriceRow[];
  timeZone: string;
}) {
  const seesUsers = useCan('Users', 'read');
  const list = useInfiniteQuery({
    queryKey: ['shows', 'price-history', showId],
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) =>
      (await api.listShowPriceHistory(showId, { pageSize: 25, ...(pageParam ? { cursor: pageParam } : {}) }))
        .data as PriceChangePage,
    getNextPageParam: (last) => last.nextCursor,
  });
  const nameOf = (id: number) => rows.find((r) => r.seatCategoryId === id)?.name ?? `#${String(id)}`;
  const columns: TableProps<PriceChange>['columns'] = [
    { key: 'at', title: 'When', render: (_, c) => formatDateTime(c.changedAtUtc, timeZone) },
    { key: 'category', title: 'Seat category', render: (_, c) => nameOf(c.seatCategoryId) },
    { key: 'price', title: 'Price', render: (_, c) => change(c.oldPricePaise, c.newPricePaise) },
    { key: '3d', title: '3D price', render: (_, c) => change(c.oldPrice3dPaise, c.newPrice3dPaise) },
    { key: 'source', title: 'How', render: (_, c) => enumLabel(c.source) },
    ...(seesUsers
      ? [
          {
            key: 'by',
            title: 'By',
            render: (_: unknown, c: PriceChange) => <UserName id={c.changedByUserId} />,
          },
        ]
      : []),
  ];
  return (
    <>
      {list.error && <Alert type="error" showIcon title={describeError(list.error)} />}
      <Table<PriceChange>
        rowKey="id"
        size="small"
        loading={list.isLoading}
        columns={columns}
        dataSource={list.data?.pages.flatMap((p) => p.items) ?? []}
        pagination={false}
        locale={{ emptyText: 'No price changes yet' }}
      />
      {list.hasNextPage && (
        <Button loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
          Show older
        </Button>
      )}
    </>
  );
}
