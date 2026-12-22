import { Tag } from 'antd';
import { enumLabel } from '../lib/labels';

const COLOR: Record<string, string> = {
  DRAFT: 'default',
  SCHEDULED: 'blue',
  ACTIVE: 'green',
  EXPIRED: 'red',
};

/** A tax policy version's derived status. */
export const PolicyStatus = ({ status }: { status: string }) => (
  <Tag color={COLOR[status]}>{enumLabel(status)}</Tag>
);
