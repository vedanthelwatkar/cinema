// Money that has to go back. A refund the gateway refused waits here for a decision: send it once more, or say that
// the money went back another way.
import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Alert,
  App as AntApp,
  Button,
  Form,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Table,
  Typography,
} from 'antd';
import * as api from '../api/generated/backoffice';
import { ListRefundsStatus } from '../api/generated/backoffice';
import type { Refund, RefundPage } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { ApiError } from '../api/http';
import { useCan } from '../auth/useCan';
import { useAfterSave } from '../lib/afterSave';
import { validated } from '../lib/forms';
import { enumOptions } from '../lib/labels';
import { pageParams, useLastRealPage, useListParams } from '../lib/listParams';
import { placeFieldErrors } from '../lib/placeFieldErrors';
import { formatDateTime } from '../lib/time';
import { BookingLink, CustomerCell, gatewayMoney, reasonText, ShowCell, StatusTag } from './shared';

/**
 * One Idempotency-Key for one decision. It is kept while we don't know what became of the request (no answer, or a
 * server error), so doing it again can't do it twice; a different decision, or one that was refused, gets a new one.
 */
function useDecisionKey() {
  const last = useRef<{ what: string; key: string } | null>(null);
  return async <T,>(what: string, send: (options: { headers: HeadersInit }) => Promise<T>): Promise<T> => {
    if (last.current?.what !== what) last.current = { what, key: crypto.randomUUID() };
    try {
      const done = await send({ headers: { 'Idempotency-Key': last.current.key } });
      last.current = null;
      return done;
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.status < 500 &&
        err.status !== 401 &&
        err.code !== 'IDEMPOTENCY_IN_PROGRESS'
      )
        last.current = null;
      throw err;
    }
  };
}

function SettledOutsideDialog(p: {
  refund: Refund;
  onSave: (reference: string) => Promise<void>;
  onClose: () => void;
}) {
  const { message } = AntApp.useApp();
  const [form] = Form.useForm();
  const [busy, setBusy] = useState(false);
  const save = async () => {
    const v = await validated<{ reference: string }>(form);
    if (!v) return;
    setBusy(true);
    try {
      await p.onSave(v.reference.trim());
    } catch (err) {
      const rest = placeFieldErrors(form, err);
      if (rest) void message.error(rest);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      title={`${gatewayMoney(p.refund.amountPaise, p.refund.currency)} went back another way`}
      okText="Save"
      confirmLoading={busy}
      onOk={() => void save()}
      onCancel={() => !busy && p.onClose()}
    >
      <Typography.Paragraph>
        Only after the customer has the money, for example by bank transfer. This is final: the refund is not
        sent again.
      </Typography.Paragraph>
      <Form form={form} layout="vertical" disabled={busy}>
        <Form.Item
          name="reference"
          label="Reference"
          extra="How the payment can be found again, for example the bank reference."
          rules={[{ required: true, whitespace: true, message: 'Required' }]}
        >
          <Input autoComplete="off" maxLength={100} />
        </Form.Item>
      </Form>
    </Modal>
  );
}

/** The server's own choice when no status is asked for. */
const ATTENTION = 'ATTENTION';
/** From here on the server counts a refund that is still tried as needing attention. */
const MANY_TRIES = 5;

export function RefundsPage() {
  const { message } = AntApp.useApp();
  const afterSave = useAfterSave();
  const canEdit = useCan('Refunds', 'edit');
  const { sp, setParam, pagination, correctPage } = useListParams();
  const status = Object.values(ListRefundsStatus).find((s) => s === sp.get('status'));
  const params = { ...pageParams(sp), status };
  const [settling, setSettling] = useState<Refund | null>(null);
  const decide = useDecisionKey();
  const q = useQuery({
    queryKey: ['refunds', params],
    queryFn: async () => (await api.listRefunds(params)).data as RefundPage,
  });
  useLastRealPage(q.data, correctPage);
  // After a refusal too: somebody else may have decided meanwhile.
  const refresh = () => afterSave('refunds', 'bookings');

  const retry = async (r: Refund) => {
    try {
      await decide(`retry ${r.id} ${String(r.attempt)}`, (options) =>
        api.retryRefund(r.id, { attempt: r.attempt }, options),
      );
      void message.success('The refund will be sent again');
    } catch (err) {
      void message.error(describeError(err));
    }
    await refresh();
  };
  const settleOutside = async (r: Refund, reference: string) => {
    try {
      await decide(`outside ${r.id} ${String(r.attempt)} ${reference}`, (options) =>
        api.settleRefundOutside(r.id, { attempt: r.attempt, reference }, options),
      );
      void message.success('Saved as settled outside');
      setSettling(null);
    } finally {
      void refresh();
    }
  };

  return (
    <>
      <Space style={{ marginBottom: 16, width: '100%', justifyContent: 'space-between' }}>
        <Typography.Title level={4} style={{ margin: 0 }}>
          Refunds
        </Typography.Title>
        <Select
          aria-label="Status"
          style={{ width: 180 }}
          options={[{ value: ATTENTION, label: 'Needs attention' }, ...enumOptions(ListRefundsStatus)]}
          value={status ?? ATTENTION}
          onChange={(v: string) => setParam('status', v === ATTENTION ? null : v)}
        />
      </Space>
      {status === undefined && (
        <Typography.Paragraph type="secondary">
          Failed refunds wait for you: send them again, or pay the customer another way and save the reference
          here. The others are still being sent. Don’t pay those another way, or the customer gets the money
          twice; check the payment account and look the payment up at the gateway.
        </Typography.Paragraph>
      )}
      {q.error && <Alert type="error" showIcon title={describeError(q.error)} />}
      <Table<Refund>
        rowKey="id"
        loading={q.isLoading}
        dataSource={q.data?.items ?? []}
        pagination={pagination(q.data)}
        scroll={{ x: 'max-content' }}
        columns={[
          {
            title: 'Amount',
            render: (_, r) => (
              <Space orientation="vertical" size={0}>
                <Typography.Text strong>{gatewayMoney(r.amountPaise, r.currency)}</Typography.Text>
                <StatusTag status={r.status} />
                {(r.status === 'PENDING' || r.status === 'SENT') && r.failedTries >= MANY_TRIES && (
                  <Typography.Text type="warning">{r.failedTries} failed tries, still trying</Typography.Text>
                )}
              </Space>
            ),
          },
          {
            title: 'Why',
            render: (_, r) => (
              <Space orientation="vertical" size={0}>
                <span>{reasonText(r.reason)}</span>
                {r.attempt > 1 && <Typography.Text type="secondary">Attempt {r.attempt}</Typography.Text>}
                {r.settledOutsideRef && (
                  <Typography.Text type="secondary">Reference {r.settledOutsideRef}</Typography.Text>
                )}
              </Space>
            ),
          },
          { title: 'Customer', render: (_, r) => <CustomerCell customer={r.customer} /> },
          { title: 'Show', render: (_, r) => <ShowCell show={r.show} /> },
          { title: 'Ticket', render: (_, r) => <BookingLink booking={r.booking} /> },
          {
            title: 'Gateway payment',
            render: (_, r) => (
              <Space orientation="vertical" size={0}>
                {r.gatewayPaymentId && <Typography.Text copyable>{r.gatewayPaymentId}</Typography.Text>}
                {r.method && <Typography.Text type="secondary">{r.method}</Typography.Text>}
              </Space>
            ),
          },
          { title: 'Changed', render: (_, r) => formatDateTime(r.updatedAtUtc, r.show.timeZone) },
          {
            title: '',
            render: (_, r) =>
              canEdit &&
              r.status === 'FAILED' && (
                <Space>
                  {r.canRetry && (
                    <Popconfirm
                      title={`Send ${gatewayMoney(r.amountPaise, r.currency)} again?`}
                      description="Only if the customer hasn’t been paid back another way."
                      onConfirm={() => retry(r)}
                    >
                      <Button size="small">Try again</Button>
                    </Popconfirm>
                  )}
                  <Button size="small" onClick={() => setSettling(r)}>
                    Settled outside
                  </Button>
                </Space>
              ),
          },
        ]}
      />
      {settling && (
        <SettledOutsideDialog
          refund={settling}
          onSave={(reference) => settleOutside(settling, reference)}
          onClose={() => setSettling(null)}
        />
      )}
    </>
  );
}
