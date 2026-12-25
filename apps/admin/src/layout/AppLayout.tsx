import { Suspense, useMemo } from 'react';
import { Button, Layout, Menu, Spin, Typography } from 'antd';
import type { MenuProps } from 'antd';
import { Outlet, useLocation, useNavigate } from 'react-router';
import { ChangePassword } from '../auth/ChangePassword';
import { useAuth } from '../auth/store';
import { mayDiscard } from '../lib/unsaved';
import { visibleNav } from '../nav';

export function AppLayout() {
  const me = useAuth((s) => s.me);
  const logout = useAuth((s) => s.logout);
  const navigate = useNavigate();
  const { pathname } = useLocation();

  const items: MenuProps['items'] = useMemo(
    () =>
      me
        ? visibleNav(me).map((g) => ({
            key: g.key,
            label: g.label,
            type: 'group' as const,
            children: g.items.map((i) => ({ key: i.path, label: i.label })),
          }))
        : [],
    [me],
  );

  // Highlight the nav entry whose path is the longest prefix of the URL (/masters/areas → /masters).
  const selected = useMemo(() => {
    const paths = me ? visibleNav(me).flatMap((g) => g.items.map((i) => i.path)) : [];
    const hits = paths.filter((p) => pathname === p || (p !== '/' && pathname.startsWith(`${p}/`)));
    return hits.sort((a, b) => b.length - a.length).slice(0, 1);
  }, [me, pathname]);

  return (
    <Layout style={{ minHeight: '100vh' }}>
      <Layout.Sider width={232} theme="light" style={{ borderRight: '1px solid #f0f0f0' }}>
        <div style={{ padding: 16, fontWeight: 600 }}>Cinema Admin</div>
        <Menu mode="inline" items={items} selectedKeys={selected} onClick={(e) => void navigate(e.key)} />
      </Layout.Sider>
      <Layout>
        <Layout.Header
          style={{
            background: '#fff',
            display: 'flex',
            justifyContent: 'flex-end',
            alignItems: 'center',
            gap: 12,
          }}
        >
          <Typography.Text>{me?.name}</Typography.Text>
          <ChangePassword />
          <Button onClick={() => mayDiscard() && void logout()}>Sign out</Button>
        </Layout.Header>
        <Layout.Content style={{ padding: 24 }}>
          {/* the menu stays while a screen's code is fetched */}
          <Suspense fallback={<Spin />}>
            <Outlet />
          </Suspense>
        </Layout.Content>
      </Layout>
    </Layout>
  );
}
