import { Empty, Typography } from 'antd';

export function PlaceholderPage({ title }: { title: string }) {
  return (
    <>
      <Typography.Title level={3}>{title}</Typography.Title>
      <Empty description="This screen arrives in a later milestone." />
    </>
  );
}
