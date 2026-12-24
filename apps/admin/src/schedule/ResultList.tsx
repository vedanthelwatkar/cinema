// What came of opening or copying several shows: one line each, the refused ones first with the reason.
import { Alert, Table, Tag } from 'antd';
import { describeError } from '../api/errors';

export interface ResultRow {
  key: string;
  show: string;
  /** null = done */
  refused: string | null;
}

export function ResultList(p: { rows: ResultRow[]; done: string; refused: string; error: unknown }) {
  const failed = p.rows.filter((r) => r.refused !== null);
  const summary = `${p.done}: ${String(p.rows.length - failed.length)}. ${p.refused}: ${String(failed.length)}.`;
  return (
    <>
      <Alert
        type={failed.length || p.error ? 'warning' : 'success'}
        showIcon
        title={summary}
        style={{ marginBottom: 12 }}
      />
      {Boolean(p.error) && (
        <Alert
          type="error"
          showIcon
          title={`The rest was not finished. ${describeError(p.error)} Check the schedule before you try again.`}
          style={{ marginBottom: 12 }}
        />
      )}
      <Table<ResultRow>
        rowKey="key"
        size="small"
        pagination={p.rows.length > 50 ? { pageSize: 50, showSizeChanger: false } : false}
        dataSource={[...failed, ...p.rows.filter((r) => r.refused === null)]}
        columns={[
          { key: 'show', title: 'Show', dataIndex: 'show' },
          {
            key: 'result',
            title: 'Result',
            render: (_, r) =>
              r.refused === null ? <Tag color="green">{p.done}</Tag> : <Tag color="red">{p.refused}</Tag>,
          },
          { key: 'why', title: 'Reason', dataIndex: 'refused' },
        ]}
      />
    </>
  );
}
