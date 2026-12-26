// The emails customers get about their booking: a switch for each kind, and what it looks like.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Alert, App as AntApp, Button, Card, Modal, Space, Spin, Switch, Table, Typography } from 'antd';
import * as api from '../api/generated/backoffice';
import type { BookingMessage, BookingMessageList, BookingMessagePreview } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { useCanTenantWide } from '../auth/useCan';
import { useAfterSave } from '../lib/afterSave';
import { RefSearchSelect } from '../masters/fields';
import { refs } from '../masters/resources';

const LIST = 'booking-messages';
type Kind = BookingMessage['kind'];

const KINDS: Record<Kind, { name: string; when: string }> = {
  BOOKING_CONFIRMED: { name: 'Booking confirmed', when: 'The ticket, with its code and QR code' },
  BOOKING_CANCELLED: {
    name: 'Booking cancelled',
    when: 'When a show is cancelled; asks the customer to get the money back at the box office',
  },
  PAYMENT_RETURNED: {
    name: 'Payment returned',
    when: 'When money came in but no ticket could be given, or somebody paid twice',
  },
};

function Preview({ kind, onClose }: { kind: Kind; onClose: () => void }) {
  const [companyId, setCompanyId] = useState<number | null>(null);
  const q = useQuery({
    queryKey: [LIST, 'preview', kind, companyId],
    queryFn: async () =>
      (await api.previewMessage(kind, { companyId: companyId ?? undefined })).data as BookingMessagePreview,
  });
  return (
    <Modal open width={720} title={KINDS[kind].name} footer={null} onCancel={onClose}>
      <Space orientation="vertical" style={{ width: '100%' }}>
        <RefSearchSelect
          source={refs.company}
          value={companyId}
          onChange={setCompanyId}
          label="Name and logo of the first company"
        />
        {q.error && <Alert type="error" showIcon title={describeError(q.error)} />}
        <Spin spinning={q.isLoading}>
          {q.data && (
            <>
              <Typography.Paragraph>
                <Typography.Text type="secondary">Subject: </Typography.Text>
                {q.data.subject}
              </Typography.Paragraph>
              {/* Sandboxed without any right: no scripts, no access to this page. */}
              <iframe
                title="Email preview"
                sandbox=""
                srcDoc={q.data.html}
                style={{ width: '100%', height: '60vh', border: '1px solid #e5e5e5' }}
              />
            </>
          )}
        </Spin>
      </Space>
    </Modal>
  );
}

export function MessagesPage() {
  const { message } = AntApp.useApp();
  const afterSave = useAfterSave();
  const canEdit = useCanTenantWide('Settings', 'edit');
  const [saving, setSaving] = useState<Kind | null>(null);
  const [shown, setShown] = useState<Kind | null>(null);
  const q = useQuery({
    queryKey: [LIST],
    queryFn: async () => (await api.listMessages()).data as BookingMessageList,
  });

  const toggle = async (kind: Kind, enabled: boolean) => {
    setSaving(kind);
    try {
      await api.updateMessage(kind, { enabled });
      void message.success(`${KINDS[kind].name}: ${enabled ? 'on' : 'off'}`);
    } catch (err) {
      void message.error(describeError(err));
    }
    await afterSave(LIST);
    setSaving(null);
  };

  return (
    <>
      <Typography.Title level={4} style={{ marginTop: 0 }}>
        Booking emails
      </Typography.Title>
      <Typography.Paragraph type="secondary">
        Sent to customers who book on your website. Nothing is sent about a show that is over. Emails wait
        until this installation has a mail server.
      </Typography.Paragraph>
      {q.error && <Alert type="error" showIcon title={describeError(q.error)} style={{ marginBottom: 16 }} />}
      <Card>
        <Table<BookingMessage>
          rowKey="kind"
          loading={q.isLoading}
          dataSource={q.data?.items ?? []}
          pagination={false}
          columns={[
            {
              title: 'Email',
              render: (_, m) => (
                <>
                  <div>{KINDS[m.kind].name}</div>
                  <Typography.Text type="secondary">{KINDS[m.kind].when}</Typography.Text>
                </>
              ),
            },
            {
              title: 'Sent',
              render: (_, m) => (
                <Switch
                  aria-label={KINDS[m.kind].name}
                  checked={m.enabled}
                  disabled={!canEdit || saving !== null}
                  loading={saving === m.kind}
                  onChange={(on) => void toggle(m.kind, on)}
                />
              ),
            },
            {
              title: '',
              render: (_, m) => (
                <Button size="small" onClick={() => setShown(m.kind)}>
                  Preview
                </Button>
              ),
            },
          ]}
        />
      </Card>
      {shown && <Preview kind={shown} onClose={() => setShown(null)} />}
    </>
  );
}
