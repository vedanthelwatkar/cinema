// Frame for a tabbed record page: title, back link, load error, the stale banner, and the tabs.
// Tabs stay mounted once visited, so moving between them keeps what was typed.
import type { ReactNode } from 'react';
import { Alert, Button, Space, Spin, Tabs, Tag, Typography } from 'antd';
import { ArrowLeftOutlined } from '@ant-design/icons';
import { describeError } from '../api/errors';

export function RecordShell(p: {
  title: string;
  isActive?: boolean;
  loading: boolean;
  loadError: unknown;
  /** why the page must be reloaded before saving, or null */
  stale: string | null;
  onReload: () => void;
  onBack: () => void;
  children: ReactNode;
}) {
  if (p.loadError) return <Alert type="error" showIcon title={describeError(p.loadError)} />;
  return (
    <Spin spinning={p.loading}>
      <Space style={{ marginBottom: 16 }}>
        <Button icon={<ArrowLeftOutlined />} onClick={p.onBack} aria-label="Back" />
        <Typography.Title level={4} style={{ margin: 0 }}>
          {p.title}
        </Typography.Title>
        {p.isActive === false && <Tag>Inactive</Tag>}
      </Space>
      {p.stale && (
        <Alert
          type="warning"
          showIcon
          title={p.stale}
          action={<Button onClick={p.onReload}>Reload</Button>}
          style={{ marginBottom: 16 }}
        />
      )}
      {p.children}
    </Spin>
  );
}

export interface RecordTab {
  key: string;
  label: string;
  children: ReactNode;
}

/** `main` is the record's own form; the other tabs start again on every reload (`generation`). */
export function RecordTabs(p: {
  main: RecordTab;
  tabs: RecordTab[];
  generation: number;
  activeKey?: string;
  onChange?: (key: string) => void;
}) {
  const items = [
    p.main,
    ...p.tabs.map((t) => ({ ...t, children: <div key={p.generation}>{t.children}</div> })),
  ];
  return (
    <Tabs
      items={items}
      {...(p.activeKey ? { activeKey: p.activeKey } : {})}
      {...(p.onChange ? { onChange: p.onChange } : {})}
    />
  );
}
