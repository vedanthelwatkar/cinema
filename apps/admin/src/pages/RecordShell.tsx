// Frame for a tabbed record page: title, back link, load error, and the main form's Save with
// the STALE_WRITE banner. Sub-resource tabs render only once the record exists.
import type { ReactNode } from 'react';
import { Alert, Button, Space, Spin, Tag, Typography } from 'antd';
import { ArrowLeftOutlined } from '@ant-design/icons';
import { describeError, STALE_MESSAGE } from '../api/errors';

export function RecordShell(p: {
  title: string;
  isActive?: boolean;
  loading: boolean;
  loadError: unknown;
  stale: boolean;
  onReload: () => void;
  onBack: () => void;
  children: ReactNode;
}) {
  if (p.loadError) return <Alert type="error" showIcon message={describeError(p.loadError)} />;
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
          message={STALE_MESSAGE}
          action={<Button onClick={p.onReload}>Reload</Button>}
          style={{ marginBottom: 16 }}
        />
      )}
      {p.children}
    </Spin>
  );
}
