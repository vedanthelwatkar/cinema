// One price per seat category and the extra a 3D show adds to it. Typed in rupees, kept as paise (MoneyInput).
import type { CSSProperties } from 'react';
import { Form, Typography } from 'antd';
import { MoneyInput } from '../lib/MoneyInput';
import type { PriceProblem } from './showErrors';
import type { PriceRow } from './showForm';

const cell: CSSProperties = { padding: '4px 12px 4px 0', textAlign: 'left', verticalAlign: 'top' };

export function PriceFields({
  rows,
  disabled,
  threeD,
  problems,
}: {
  rows: PriceRow[];
  /** said outright, not taken from the form: prices of a show on sale can change while the rest can't */
  disabled: boolean;
  /** the show may be in 3D; the extra means nothing for any other */
  threeD: boolean;
  /** what keeps the show from selling, beside its category */
  problems: PriceProblem[];
}) {
  const problemOf = (id: number) => problems.find((p) => p.seatCategoryId === id)?.text;
  return (
    <table aria-label="Prices" style={{ width: '100%', borderCollapse: 'collapse' }}>
      <thead>
        <tr>
          <th scope="col" style={cell}>
            Seat category
          </th>
          <th scope="col" style={cell}>
            Price
          </th>
          <th scope="col" style={cell}>
            3D extra
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={r.seatCategoryId}>
            <th scope="row" style={{ ...cell, fontWeight: 400, paddingTop: 9 }}>
              {r.name}
              {problemOf(r.seatCategoryId) && (
                <div>
                  <Typography.Text type="danger">{problemOf(r.seatCategoryId)}</Typography.Text>
                </div>
              )}
            </th>
            <td style={cell}>
              <Form.Item name={['prices', i, 'pricePaise']} style={{ margin: 0 }}>
                <MoneyInput aria-label={`Price ${r.name}`} disabled={disabled} />
              </Form.Item>
            </td>
            <td style={cell}>
              <Form.Item name={['prices', i, 'price3dPaise']} style={{ margin: 0 }}>
                <MoneyInput aria-label={`3D extra ${r.name}`} disabled={disabled || !threeD} />
              </Form.Item>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
