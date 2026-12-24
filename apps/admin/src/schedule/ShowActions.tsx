// What can be done with a saved show in its status. The server decides; a step that isn't offered here
// would only be refused.
import { App as AntApp, Button, Space, Typography } from 'antd';
import * as api from '../api/generated/backoffice';
import type { ShowDetail } from '../api/generated/backoffice';
import { useCan } from '../auth/useCan';
import { dayLabel } from './dates';
import { bookingsOf } from './showErrors';

export type ShowCall = (id: number, body: { rowVersion: string }) => Promise<{ data: unknown }>;

export function ShowActions({
  show,
  unsaved,
  busy,
  run,
  onCopy,
}: {
  show: ShowDetail;
  /** edits not saved yet: an action would work on the saved show, not on what is on screen */
  unsaved: boolean;
  busy: boolean;
  /** `answered` may take over an error; true = nothing more to show */
  run: (call: ShowCall, done: string, answered?: (err: unknown) => boolean) => Promise<void>;
  onCopy: () => void;
}) {
  const { modal } = AntApp.useApp();
  const mayEdit = useCan('Schedules', 'edit');
  const mayCreate = useCan('Schedules', 'create');
  const mayCancelBookings = useCan('Bookings', 'edit');
  const { status } = show;
  const disabled = unsaved || busy;
  const name = `${show.movieTitle}, ${dayLabel(show.businessDate)} ${show.time}, ${show.screenName}`;
  const ask = (
    title: string,
    text: string,
    okText: string,
    call: ShowCall,
    done: string,
    answered?: (err: unknown) => boolean,
  ) =>
    void modal.confirm({
      title,
      content: `${name}. ${text}`,
      okText,
      cancelText: 'Go back',
      okButtonProps: { danger: true },
      onOk: () => run(call, done, answered),
    });
  // The server says whether tickets were sold; only then is the second question asked.
  const askWithBookings = (err: unknown): boolean => {
    const bookings = bookingsOf(err);
    if (bookings === null || !mayCancelBookings) return false;
    ask(
      'Cancel the bookings too?',
      `${bookings === 1 ? '1 booking' : `${String(bookings)} bookings`} will be cancelled with the show. Customers get their money back at the box office.`,
      'Yes, cancel show and bookings',
      (id, body) => api.cancelShow(id, { ...body, cancelBookings: true }),
      'Show and bookings cancelled',
    );
    return true;
  };
  if (!mayEdit && !mayCreate) return null;
  return (
    <Space wrap style={{ marginBottom: 16 }}>
      {mayEdit && status === 'DRAFT' && (
        <Button type="primary" disabled={disabled} onClick={() => void run(api.openShow, 'Show opened')}>
          Open for sale
        </Button>
      )}
      {mayEdit && status === 'OPEN' && (
        <>
          <Button
            disabled={disabled}
            onClick={() => void run(api.takeShowOffSale, 'Show taken off sale; it is a draft again')}
          >
            Take off sale
          </Button>
          <Button
            disabled={disabled}
            onClick={() =>
              ask(
                'Close this show?',
                'Selling stops, and it cannot be opened again.',
                'Close sales',
                api.closeShow,
                'Show closed',
              )
            }
          >
            Close sales
          </Button>
        </>
      )}
      {mayCreate && (
        <Button disabled={disabled} onClick={onCopy}>
          Copy
        </Button>
      )}
      {mayEdit && status !== 'CANCELLED' && (
        <Button
          danger
          disabled={disabled}
          onClick={() =>
            ask(
              'Cancel this show?',
              'This cannot be undone.',
              'Yes, cancel the show',
              api.cancelShow,
              'Show cancelled',
              askWithBookings,
            )
          }
        >
          Cancel show
        </Button>
      )}
      {unsaved && <Typography.Text type="secondary">Save your changes first.</Typography.Text>}
    </Space>
  );
}
