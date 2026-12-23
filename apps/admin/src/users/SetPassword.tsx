// An admin sets another user's password. The server refuses your own, a tenant admin's and
// anyone outside your scope; the dialog only shows its answer.
import { useState } from 'react';
import { App as AntApp, Button, Form, Input, Modal, Typography } from 'antd';
import * as api from '../api/generated/backoffice';
import type { UserDetail } from '../api/generated/backoffice';
import { isStale } from '../api/errors';
import { placeFieldErrors } from '../lib/placeFieldErrors';
import { validated } from '../lib/forms';
import { POLICY_HINT } from '../lib/policyHint';

export function SetPassword({
  user,
  disabled,
  onSaved,
  onStale,
}: {
  user: UserDetail;
  disabled: boolean;
  onSaved: (u: UserDetail) => void;
  onStale: () => void;
}) {
  const { message } = AntApp.useApp();
  const [form] = Form.useForm();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const v = await validated<{ newPassword: string }>(form);
    if (!v) return;
    setBusy(true);
    try {
      const { data } = await api.resetUserPassword(user.id, { ...v, rowVersion: user.rowVersion });
      void message.success('Password set');
      setOpen(false);
      onSaved(data as UserDetail);
    } catch (err) {
      if (isStale(err)) {
        setOpen(false);
        onStale();
      } else {
        const rest = placeFieldErrors(form, err);
        if (rest) void message.error(rest);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button disabled={disabled} onClick={() => setOpen(true)}>
        Set password
      </Button>
      <Modal
        open={open}
        title={`Set password for ${user.name}`}
        okText="Save password"
        confirmLoading={busy}
        onOk={() => void save()}
        onCancel={() => !busy && setOpen(false)}
        destroyOnHidden
      >
        <Typography.Paragraph type="secondary">
          They are signed out everywhere and sign in with the new password.
        </Typography.Paragraph>
        <Form form={form} layout="vertical" preserve={false} disabled={busy}>
          <Form.Item
            name="newPassword"
            label="New password"
            extra={POLICY_HINT}
            rules={[{ required: true, message: 'New password is required' }]}
          >
            <Input.Password autoComplete="new-password" />
          </Form.Item>
        </Form>
      </Modal>
    </>
  );
}
