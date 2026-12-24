// The week view: seven business dates by screen. A date opens its day view, a show opens the drawer.
import type { CSSProperties } from 'react';
import { Button } from 'antd';
import type { Show } from '../api/generated/backoffice';
import { enumLabel } from '../lib/labels';
import { dayLabel } from './dates';
import { PICKED, ShowStatusTag, STATUS_LOOK } from './status';
import type { ScreenRow } from './timeline';

const cell: CSSProperties = {
  border: '1px solid #f0f0f0',
  padding: 6,
  verticalAlign: 'top',
  textAlign: 'left',
};

export function WeekView(p: {
  days: string[];
  screens: ScreenRow[];
  shows: Show[];
  /** opens the show, or picks it while shows are being selected */
  onOpen: (show: Show) => void;
  /** the picked shows while selecting, else null */
  picked: Set<number> | null;
  onDay: (day: string) => void;
}) {
  const byCell = new Map<string, Show[]>();
  for (const s of p.shows) {
    const key = `${String(s.screenId)}|${s.businessDate}`;
    byCell.set(key, [...(byCell.get(key) ?? []), s]);
  }
  return (
    <div style={{ overflowX: 'auto', background: '#fff' }}>
      <table aria-label="Week view" style={{ borderCollapse: 'collapse', width: '100%', minWidth: 1100 }}>
        <thead>
          <tr>
            <th scope="col" style={cell}>
              Screen
            </th>
            {p.days.map((day) => (
              <th key={day} scope="col" style={cell}>
                <Button type="link" size="small" style={{ padding: 0 }} onClick={() => p.onDay(day)}>
                  {dayLabel(day)}
                </Button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {p.screens.map((screen) => (
            <tr key={screen.id}>
              <th scope="row" style={cell}>
                {screen.name}
              </th>
              {p.days.map((day) => (
                <td key={day} style={cell}>
                  {(byCell.get(`${String(screen.id)}|${day}`) ?? []).map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => p.onOpen(s)}
                      aria-label={`${s.movieTitle}, ${s.time}, ${enumLabel(s.status)}`}
                      aria-pressed={p.picked?.has(s.id)}
                      style={{
                        boxShadow: p.picked?.has(s.id) ? PICKED : undefined,
                        display: 'block',
                        width: '100%',
                        marginBottom: 4,
                        padding: '2px 6px',
                        textAlign: 'left',
                        font: 'inherit',
                        fontSize: 12,
                        cursor: 'pointer',
                        background: STATUS_LOOK[s.status].fill,
                        border: 0,
                        borderLeft: `4px solid ${STATUS_LOOK[s.status].edge}`,
                      }}
                    >
                      {p.picked?.has(s.id) && '✓ '}
                      <strong>{s.time}</strong> {s.movieTitle} <ShowStatusTag status={s.status} />
                    </button>
                  ))}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
