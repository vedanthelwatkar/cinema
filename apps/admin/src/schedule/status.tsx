import { Tag } from 'antd';
import type { ShowStatus } from '../api/generated/backoffice';
import { enumLabel } from '../lib/labels';

/** One colour per status, for the tag and the block on the timeline. The text always says it too. */
export const STATUS_LOOK: Record<ShowStatus, { tag: string; fill: string; edge: string }> = {
  DRAFT: { tag: 'blue', fill: '#e6f4ff', edge: '#1677ff' },
  OPEN: { tag: 'green', fill: '#f6ffed', edge: '#389e0d' },
  CLOSED: { tag: 'default', fill: '#f0f0f0', edge: '#595959' },
  CANCELLED: { tag: 'red', fill: '#fff1f0', edge: '#cf1322' },
};

/** Ring around a picked show. */
export const PICKED = 'inset 0 0 0 2px #1677ff';

export function ShowStatusTag({ status }: { status: ShowStatus }) {
  return (
    <Tag color={STATUS_LOOK[status].tag} style={{ marginInlineEnd: 0 }}>
      {enumLabel(status)}
    </Tag>
  );
}
