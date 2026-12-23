// Screens of one cinema, shown as a tab on the cinema record. Opening a row goes to the screen
// page; "New screen" starts one with this cinema preselected.
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Space, Table, Tag } from 'antd';
import { useNavigate } from 'react-router';
import { listScreens } from '../api/generated/backoffice';
import type { Screen, ScreenPage } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { SCREENS } from '../masters/resources';
import { useCanCreateResource } from '../masters/useCanEditResource';

export function CinemaScreensTab({ cinemaId }: { cinemaId: number }) {
  const navigate = useNavigate();
  const canCreate = useCanCreateResource(SCREENS);
  const list = useQuery({
    queryKey: ['screens', 'list', { cinemaId }],
    queryFn: async () => (await listScreens({ cinemaId, pageSize: 100, sort: 'code' })).data as ScreenPage,
  });
  return (
    <Space orientation="vertical" style={{ width: '100%' }}>
      {canCreate && (
        <Button type="primary" onClick={() => void navigate(`/screens/new?cinemaId=${cinemaId}`)}>
          New screen
        </Button>
      )}
      {list.error && <Alert type="error" showIcon title={describeError(list.error)} />}
      <Table<Screen>
        rowKey="id"
        size="small"
        loading={list.isLoading}
        dataSource={list.data?.items ?? []}
        pagination={false}
        columns={[
          { key: 'code', title: 'Code', dataIndex: 'code' },
          { key: 'name', title: 'Name', dataIndex: 'name' },
          { key: 'type', title: 'Type', dataIndex: 'screenType' },
          { key: 'capacity', title: 'Seats', dataIndex: 'capacity' },
          {
            key: 'active',
            title: 'Status',
            render: (_, s) => (s.isActive ? <Tag color="green">Active</Tag> : <Tag>Inactive</Tag>),
          },
          {
            key: 'open',
            title: '',
            render: (_, s) => (
              <Button type="link" onClick={() => void navigate(`/screens/${s.id}`)}>
                Open
              </Button>
            ),
          },
        ]}
      />
    </Space>
  );
}
