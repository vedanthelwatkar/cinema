// Publishing a layout carries the seat blocks over by seat label (D92). When such a label is at another
// place in the new layout, staff check the list first: a broken A5 must not become another chair unnoticed.
import { Alert, Modal, Table } from 'antd';
import { problemText } from '../api/errors';
import { ApiError } from '../api/http';

interface Place {
  x: number;
  y: number;
}
export interface MovedSeat {
  label: string;
  from: Place;
  to: Place;
}
interface Details {
  reason?: string;
  moved?: MovedSeat[];
  seats?: string[];
}
const detailsOf = (err: unknown) =>
  (err instanceof ApiError ? err.details : undefined) as Details | undefined;

/** The seats to check before publishing again, or null for any other error. */
export function movedSeatsOf(err: unknown): MovedSeat[] | null {
  const d = detailsOf(err);
  return d?.reason === 'BLOCKED_SEATS_MOVED' ? (d.moved ?? []) : null;
}

/** Any other refusal, with the seats it names. */
export function conflictText(err: unknown): string {
  const d = detailsOf(err);
  const seats = d?.reason === 'ACTIVE_BLOCKS' || d?.reason === 'COUPLE_HALF_BLOCKED' ? d.seats : undefined;
  return seats?.length ? `${problemText(err)} Seats: ${seats.join(', ')}` : problemText(err);
}

const place = (p: Place) => `Grid row ${String(p.y + 1)}, column ${String(p.x + 1)}`;

export function MovedSeatsDialog(p: {
  seats: MovedSeat[];
  busy: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Modal
      open
      width={640}
      title="Check the seats that moved"
      okText="These are the right chairs, publish"
      cancelText="Go back"
      confirmLoading={p.busy}
      onOk={p.onConfirm}
      onCancel={() => !p.busy && p.onClose()}
    >
      <Alert
        type="warning"
        showIcon
        title="These seats are blocked or have a channel rule, and are at another place in the new layout. The block or rule follows the seat label. Nothing is published yet."
        style={{ marginBottom: 12 }}
      />
      <Table<MovedSeat>
        rowKey="label"
        size="small"
        pagination={false}
        scroll={{ y: 320 }}
        dataSource={p.seats}
        columns={[
          { key: 'label', title: 'Seat', dataIndex: 'label' },
          { key: 'from', title: 'Now', render: (_, s) => place(s.from) },
          { key: 'to', title: 'New layout', render: (_, s) => place(s.to) },
        ]}
      />
    </Modal>
  );
}
