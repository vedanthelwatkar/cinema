// One normal and one 3D price per seat category. Typed in rupees, kept as paise (MoneyInput).
import type { CSSProperties } from 'react';
import { Form, Typography } from 'antd';
import { MoneyInput } from '../lib/MoneyInput';
import type { PriceProblem } from './showErrors';
import type { PriceRow } from './showForm';

const cell: CSSProperties = { padding: '4px 12px 4px 0', textAlign: 'left', verticalAlign: 'top' };

export function PriceFields({
  rows,
  disabled,
  problems,
}: {
  rows: PriceRow[];
  /** said outright, not taken from the form: prices of a show on sale can change while the rest can't */
  disabled: boolean;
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
            3D price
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
                <MoneyInput aria-label={`3D price ${r.name}`} disabled={disabled} />
              </Form.Item>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
