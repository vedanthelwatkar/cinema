// What stands in the way of a save, at the top of the drawer and scrolled into view: the Save button
// may be pressed from the bottom of a long form.
import { useEffect, useRef } from 'react';
import { Alert, Button } from 'antd';
import { overlapText } from './showErrors';
import type { OverlapShow, PriceProblem } from './showErrors';

export function ShowNotices(p: {
  /** why the show must be reloaded before saving, or null */
  stale: string | null;
  onReload: () => void;
  overlap: OverlapShow[] | null;
  /** what the prices were refused with, and the categories */
  prices: { title: string; problems: PriceProblem[] } | null;
  timeZone: string;
}) {
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // jsdom has no scrollIntoView
    if (p.stale || p.overlap || p.prices) top.current?.scrollIntoView?.({ block: 'nearest' });
  }, [p.stale, p.overlap, p.prices]);
  return (
    <div ref={top}>
      {p.stale && (
        <Alert
          type="warning"
          showIcon
          title={p.stale}
          action={<Button onClick={p.onReload}>Reload</Button>}
          style={{ marginBottom: 16 }}
        />
      )}
      {p.overlap && (
        <Alert
          type="error"
          showIcon
          title="Another show is on this screen at that time"
          description={
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {p.overlap.map((s) => (
                <li key={s.id}>{overlapText(s, p.timeZone)}</li>
              ))}
            </ul>
          }
          style={{ marginBottom: 16 }}
        />
      )}
      {p.prices && (
        <Alert
          type="error"
          showIcon
          title={p.prices.title}
          description={
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {p.prices.problems.map((x) => (
                <li key={x.seatCategoryId}>{`${x.name}: ${x.text}`}</li>
              ))}
            </ul>
          }
          style={{ marginBottom: 16 }}
        />
      )}
    </div>
  );
}
