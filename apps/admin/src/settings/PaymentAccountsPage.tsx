// The payment gateway account of each company. A secret key is typed in and never shown again: the server
// doesn't give it out.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Alert,
  App as AntApp,
  Button,
  Form,
  Input,
  Modal,
  Popconfirm,
  Radio,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import * as api from '../api/generated/backoffice';
import type { PaymentAccount, PaymentAccountPage } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { useCanTenantWide } from '../auth/useCan';
import { useAfterSave } from '../lib/afterSave';
import { validated } from '../lib/forms';
import { enumLabel } from '../lib/labels';
import { pageParams, useLastRealPage, useListParams } from '../lib/listParams';
import { placeFieldErrors } from '../lib/placeFieldErrors';
import { formatDateTime, STAFF_TZ } from '../lib/time';
import { FieldItem } from '../masters/fields';
import { useRefLabel } from '../masters/refLabels';
import { refs } from '../masters/resources';

const LIST = 'payment-accounts';
const required = [{ required: true, message: 'Required' }];

const SecretKey = () => (
  <Form.Item
    name="secretKey"
    label="Secret key"
    extra="Stored encrypted. Nobody can read it here again."
    rules={required}
  >
    <Input.Password autoComplete="new-password" visibilityToggle={false} />
  </Form.Item>
);

interface NewAccount {
  scope: 'ONE' | 'ALL';
  companyId?: number;
  appId: string;
  secretKey: string;
}

/** A new account, or with `account` a new key for that one. */
function AccountDialog(p: {
  account: PaymentAccount | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const { message } = AntApp.useApp();
  const [form] = Form.useForm();
  const [busy, setBusy] = useState(false);
  const { account } = p;

  const save = async () => {
    const v = await validated<NewAccount>(form);
    if (!v) return;
    setBusy(true);
    try {
      if (account)
        await api.changePaymentAccountKey(account.id, {
          rowVersion: account.rowVersion,
          secretKey: v.secretKey,
        });
      else
        await api.createPaymentAccount({
          companyId: v.scope === 'ALL' ? null : v.companyId!,
          appId: v.appId,
          secretKey: v.secretKey,
        });
      void message.success(account ? 'Key changed' : 'Account added');
      p.onClose();
      await p.onSaved();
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
      title={account ? `New secret key for ${account.appId}` : 'Add a Cashfree account'}
      okText="Save"
      confirmLoading={busy}
      onOk={() => void save()}
      onCancel={() => !busy && p.onClose()}
    >
      <Form form={form} layout="vertical" disabled={busy} initialValues={{ scope: 'ONE' }}>
        {account ? (
          <Typography.Paragraph type="secondary">
            Payments that are running go on. Messages signed with the key used until now are still accepted.
          </Typography.Paragraph>
        ) : (
          <>
            <Form.Item name="scope" label="Used for">
              <Radio.Group
                options={[
                  { value: 'ONE', label: 'One company' },
                  { value: 'ALL', label: 'Every company without its own account' },
                ]}
              />
            </Form.Item>
            <Form.Item noStyle shouldUpdate={(a: NewAccount, b: NewAccount) => a.scope !== b.scope}>
              {() =>
                form.getFieldValue('scope') === 'ONE' && (
                  <FieldItem
                    field={{
                      name: 'companyId',
                      label: 'Company',
                      kind: 'ref',
                      ref: refs.company,
                      required: true,
                    }}
                  />
                )
              }
            </Form.Item>
            <Form.Item name="appId" label="App ID" rules={required}>
              <Input autoComplete="off" />
            </Form.Item>
          </>
        )}
        <SecretKey />
      </Form>
    </Modal>
  );
}

export function PaymentAccountsPage() {
  const { message } = AntApp.useApp();
  const afterSave = useAfterSave();
  const canCreate = useCanTenantWide('Settings', 'create');
  const canEdit = useCanTenantWide('Settings', 'edit');
  const { sp, pagination, correctPage } = useListParams();
  const params = pageParams(sp);
  const [dialog, setDialog] = useState<{ account: PaymentAccount | null } | null>(null);
  const companyLabel = useRefLabel(refs.company);
  const q = useQuery({
    queryKey: [LIST, params],
    queryFn: async () => (await api.listPaymentAccounts(params)).data as PaymentAccountPage,
  });
  useLastRealPage(q.data, correctPage);
  const saved = () => afterSave(LIST);

  const toggle = async (a: PaymentAccount) => {
    try {
      await (a.isActive ? api.deactivatePaymentAccount : api.activatePaymentAccount)(a.id, {
        rowVersion: a.rowVersion,
      });
      void message.success(a.isActive ? 'Account deactivated' : 'Account activated');
    } catch (err) {
      void message.error(describeError(err));
    }
    // After a refusal too: somebody else may have changed it.
    await saved();
  };

  return (
    <>
      <Space style={{ marginBottom: 16, width: '100%', justifyContent: 'space-between' }}>
        <Typography.Title level={4} style={{ margin: 0 }}>
          Payment accounts
        </Typography.Title>
        {canCreate && (
          <Button type="primary" onClick={() => setDialog({ account: null })}>
            Add account
          </Button>
        )}
      </Space>
      {q.error && <Alert type="error" showIcon title={describeError(q.error)} />}
      <Table<PaymentAccount>
        rowKey="id"
        loading={q.isLoading}
        dataSource={q.data?.items ?? []}
        pagination={pagination(q.data)}
        columns={[
          {
            title: 'Company',
            render: (_, a) =>
              a.companyId === null ? 'Every company without its own' : companyLabel(a.companyId),
          },
          { title: 'Gateway', render: (_, a) => enumLabel(a.provider) },
          { title: 'App ID', dataIndex: 'appId' },
          {
            title: 'Money',
            render: (_, a) =>
              a.environment === 'SANDBOX' ? <Tag color="orange">Test</Tag> : <Tag color="green">Real</Tag>,
          },
          {
            title: 'Status',
            render: (_, a) =>
              a.isInUse ? (
                <Tag color="green">In use</Tag>
              ) : (
                <Tag>{a.isActive ? 'Not used by this installation' : 'Inactive'}</Tag>
              ),
          },
          { title: 'Changed (IST)', render: (_, a) => formatDateTime(a.updatedAtUtc, STAFF_TZ) },
          {
            title: '',
            render: (_, a) =>
              canEdit && (
                <Space>
                  <Button size="small" onClick={() => setDialog({ account: a })}>
                    Change key
                  </Button>
                  <Popconfirm
                    title={a.isActive ? 'Stop taking payments with this account?' : 'Use this account?'}
                    description={
                      a.isActive
                        ? `${
                            a.companyId === null
                              ? 'Companies without their own account can’t sell on the website'
                              : 'The website can’t sell for this company'
                          } until an account is in use again. Payments already taken are still settled and refunded.`
                        : undefined
                    }
                    onConfirm={() => toggle(a)}
                  >
                    <Button size="small">{a.isActive ? 'Deactivate' : 'Activate'}</Button>
                  </Popconfirm>
                </Space>
              ),
          },
        ]}
      />
      {dialog && <AccountDialog account={dialog.account} onClose={() => setDialog(null)} onSaved={saved} />}
    </>
  );
}
