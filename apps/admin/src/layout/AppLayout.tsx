import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  AppstoreOutlined,
  CalendarOutlined,
  DashboardOutlined,
  DatabaseOutlined,
  GlobalOutlined,
  PercentageOutlined,
  SettingOutlined,
  ShopOutlined,
  TagsOutlined,
  TeamOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons';
import { Layout, Menu, Spin, Typography } from 'antd';
import type { MenuProps } from 'antd';
import { Outlet, useLocation, useNavigate } from 'react-router';
import { useAuth } from '../auth/store';
import { visibleNav } from '../nav';
import { AccountMenu } from './AccountMenu';
import { FRAME_LINE } from './theme';

const ICONS: Record<string, ReactNode> = {
  dashboard: <DashboardOutlined />,
  movies: <VideoCameraOutlined />,
  shows: <CalendarOutlined />,
  ticketing: <TagsOutlined />,
  tax: <PercentageOutlined />,
  masters: <DatabaseOutlined />,
  inventory: <ShopOutlined />,
  partners: <AppstoreOutlined />,
  users: <TeamOutlined />,
  settings: <SettingOutlined />,
  platform: <GlobalOutlined />,
};

export function AppLayout() {
  const me = useAuth((s) => s.me);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const groups = useMemo(() => (me ? visibleNav(me) : []), [me]);

  // A heading with one entry is that entry; the others open and close.
  const items: MenuProps['items'] = useMemo(
    () =>
      groups.map((g) => {
        const children = g.items.map((i) => ({ key: i.path, label: i.label }));
        return children.length === 1
          ? { ...children[0]!, icon: ICONS[g.key] }
          : { key: g.key, label: g.label, icon: ICONS[g.key], children };
      }),
    [groups],
  );

  // Highlight the nav entry whose path is the longest prefix of the URL (/masters/areas → /masters).
  const selected = useMemo(() => {
    const paths = groups.flatMap((g) => g.items.map((i) => i.path));
    const hits = paths.filter((p) => pathname === p || (p !== '/' && pathname.startsWith(`${p}/`)));
    return hits.sort((a, b) => b.length - a.length)[0];
  }, [groups, pathname]);

  // The heading of the page opens by itself when the page is entered, and can be closed again.
  const current = groups.find((g) => g.items.some((i) => i.path === selected))?.key;
  const [openKeys, setOpenKeys] = useState<string[]>([]);
  const [entered, setEntered] = useState<string>();
  if (current !== entered) {
    setEntered(current);
    if (current && !openKeys.includes(current)) setOpenKeys([...openKeys, current]);
  }

  // What was just opened or chosen comes into view in the menu, once its entries have finished sliding open.
  const menu = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const bringIntoView = (key: string) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const entry = [...(menu.current?.querySelectorAll('[data-menu-id]') ?? [])].find((e) =>
        e.getAttribute('data-menu-id')?.endsWith(`-${key}`),
      );
      // The whole list item: for a heading, that includes its entries. jsdom has no scrollIntoView.
      entry?.closest('li')?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    }, 350);
  };
  useEffect(() => {
    if (selected) bringIntoView(selected);
    return () => clearTimeout(timer.current);
  }, [selected]);

  // The page scrolls inside its own box, so the browser doesn't bring a new page to its top.
  const page = useRef<HTMLElement>(null);
  useEffect(() => {
    if (page.current) page.current.scrollTop = 0;
  }, [pathname]);

  return (
    <Layout style={{ height: '100dvh', overflow: 'hidden' }}>
      <Layout.Header
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          flex: 'none',
          borderBottom: FRAME_LINE,
        }}
      >
        <Typography.Text strong style={{ fontSize: 18, marginRight: 'auto' }}>
          Cinema Admin
        </Typography.Text>
        <AccountMenu />
      </Layout.Header>
      <Layout hasSider style={{ minHeight: 0 }}>
        <Layout.Sider ref={menu} width={228} style={{ overflowY: 'auto', borderRight: FRAME_LINE }}>
          <Menu
            mode="inline"
            style={{ borderInlineEnd: 0, paddingBlock: 8 }}
            items={items}
            selectedKeys={selected ? [selected] : []}
            openKeys={openKeys}
            onOpenChange={(keys) => {
              const opened = keys.find((k) => !openKeys.includes(k));
              setOpenKeys(keys);
              if (opened) bringIntoView(opened);
            }}
            onClick={(e) => void navigate(e.key)}
          />
        </Layout.Sider>
        <Layout.Content ref={page} style={{ padding: 24, overflow: 'auto', minWidth: 0 }}>
          {/* the menu stays while a screen's code is fetched */}
          <Suspense fallback={<Spin />}>
            <Outlet />
          </Suspense>
        </Layout.Content>
      </Layout>
    </Layout>
  );
}
