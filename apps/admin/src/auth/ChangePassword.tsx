// "Change password" in the header, for every signed-in user. The server checks the current
// password and the policy; it ends every other session and this one continues on new tokens.
import { useState } from 'react';
import { App as AntApp, Button, Form, Input, Modal } from 'antd';
import { describeError } from '../api/errors';
import { placeFieldErrors } from '../masters/useRecord';
import { validated } from '../lib/forms';
import { PASSWORD_HINT } from '../lib/password';
import { useAuth } from './store';

export function ChangePassword() {
  const { message } = AntApp.useApp();
  const changePassword = useAuth((s) => s.changePassword);
  const [form] = Form.useForm();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const v = await validated<{ currentPassword: string; newPassword: string }>(form);
    if (!v) return;
    setBusy(true);
    try {
      await changePassword(v.currentPassword, v.newPassword);
      void message.success('Password changed. Your other sessions are signed out.');
      setOpen(false);
    } catch (err) {
      if (!placeFieldErrors(form, err)) void message.error(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button onClick={() => setOpen(true)}>Change password</Button>
      <Modal
        open={open}
        title="Change password"
        okText="Change password"
        confirmLoading={busy}
        onOk={() => void save()}
        onCancel={() => !busy && setOpen(false)}
        destroyOnHidden
      >
        <Form form={form} layout="vertical" preserve={false} disabled={busy}>
          <Form.Item
            name="currentPassword"
            label="Current password"
            rules={[{ required: true, message: 'Current password is required' }]}
          >
            <Input.Password autoComplete="current-password" />
          </Form.Item>
          <Form.Item
            name="newPassword"
            label="New password"
            extra={PASSWORD_HINT}
            rules={[{ required: true, message: 'New password is required' }]}
          >
            <Input.Password autoComplete="new-password" />
          </Form.Item>
        </Form>
      </Modal>
    </>
  );
}
