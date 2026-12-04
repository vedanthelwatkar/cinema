import { useState } from 'react';
import { Alert, Button, Card, Form, Input, Typography } from 'antd';
import { ApiError } from '../api/http';
import { useAuth } from '../auth/store';

interface Values {
  email: string;
  password: string;
}

// Messages keyed by error.code (never by error.message text).
const MESSAGES: Record<string, string> = {
  UNAUTHENTICATED: 'Email or password is incorrect, or the account is temporarily locked.',
  ACCOUNT_INACTIVE: 'This account is not active. Contact your administrator.',
  RATE_LIMITED: 'Too many attempts. Wait a few minutes and try again.',
};

export function LoginPage() {
  const login = useAuth((s) => s.login);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onFinish(v: Values) {
    setBusy(true);
    setError(null);
    try {
      await login(v.email, v.password);
    } catch (e) {
      const code = e instanceof ApiError ? e.code : 'UNKNOWN';
      setError(MESSAGES[code] ?? 'Sign-in failed. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', background: '#f5f5f5' }}>
      <Card style={{ width: 380 }}>
        <Typography.Title level={3}>Sign in</Typography.Title>
        {error && <Alert type="error" message={error} style={{ marginBottom: 16 }} showIcon />}
        <Form<Values> layout="vertical" onFinish={onFinish} requiredMark={false}>
          <Form.Item label="Email" name="email" rules={[{ required: true, type: 'email', max: 254 }]}>
            <Input autoComplete="username" autoFocus />
          </Form.Item>
          <Form.Item label="Password" name="password" rules={[{ required: true, max: 200 }]}>
            <Input.Password autoComplete="current-password" />
          </Form.Item>
          <Button type="primary" htmlType="submit" block loading={busy}>
            Sign in
          </Button>
        </Form>
      </Card>
    </div>
  );
}
