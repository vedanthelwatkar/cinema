// The day view: one row per screen, shows as blocks on a timeline that starts at the cinema's day start.
import { Button } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import type { Show } from '../api/generated/backoffice';
import { enumLabel } from '../lib/labels';
import { clockAt, dayLabel } from './dates';
import { PICKED, ShowStatusTag, STATUS_LOOK } from './status';
import { dayAxis, freeAtUtc, packLanes, placeShow } from './timeline';
import type { Axis, CinemaClock, ScreenRow } from './timeline';

const PX_PER_MINUTE = 1.6;
const LANE = 74;
const NAME_WIDTH = 168;
const px = (minutes: number) => minutes * PX_PER_MINUTE;
const LINE = '1px solid #f0f0f0';

/** The rest of a show of the evening before: it takes the screen, and belongs to the other day. */
function RunningIn({ show, axis, timeZone }: { show: Show; axis: Axis; timeZone: string }) {
  const at = placeShow(show, axis);
  const free = clockAt(freeAtUtc(show), timeZone);
  const text = `${show.movieTitle} of ${dayLabel(show.businessDate)}, ${show.time}: screen free at ${free}`;
  return (
    <li
      title={text}
      style={{
        position: 'absolute',
        left: 0,
        top: 4,
        width: px(at.start + at.length + at.cleaning),
        height: LANE - 8,
        overflow: 'hidden',
        whiteSpace: 'nowrap',
        textOverflow: 'ellipsis',
        padding: '4px 6px',
        fontSize: 12,
        color: '#595959',
        background: '#f5f5f5',
        border: '1px dashed #bfbfbf',
        borderRadius: 4,
      }}
    >
      {text}
    </li>
  );
}

function ShowBlock(p: {
  show: Show;
  axis: Axis;
  lane: number;
  timeZone: string;
  picked: boolean | undefined;
  onOpen: () => void;
}) {
  const { show, timeZone } = p;
  const at = placeShow(show, p.axis);
  const look = STATUS_LOOK[show.status];
  const ends = clockAt(show.endsAtUtc, timeZone);
  const free = clockAt(freeAtUtc(show), timeZone);
  const text = `${show.movieTitle}, ${show.time} to ${ends}, cleaning until ${free}, ${enumLabel(show.status)}`;
  return (
    <li
      style={{
        position: 'absolute',
        left: px(at.start),
        top: p.lane * LANE + 4,
        width: px(at.length + at.cleaning),
        height: LANE - 8,
        display: 'flex',
      }}
    >
      <button
        type="button"
        onClick={p.onOpen}
        title={text}
        aria-label={text}
        aria-pressed={p.picked}
        style={{
          width: px(at.length),
          overflow: 'hidden',
          textAlign: 'left',
          whiteSpace: 'nowrap',
          textOverflow: 'ellipsis',
          padding: '4px 6px',
          font: 'inherit',
          fontSize: 12,
          lineHeight: '18px',
          cursor: 'pointer',
          background: look.fill,
          border: `1px solid ${look.edge}`,
          borderLeftWidth: 4,
          borderRadius: 4,
          boxShadow: p.picked ? PICKED : undefined,
          textDecoration: show.status === 'CANCELLED' ? 'line-through' : undefined,
        }}
      >
        <strong>
          {p.picked && '✓ '}
          {show.movieTitle}
        </strong>
        <br />
        {show.time} – {ends}
        <br />
        <ShowStatusTag status={show.status} />
      </button>
      {at.cleaning > 0 && (
        <div
          data-testid={`cleaning-${String(show.id)}`}
          title={`Cleaning until ${free}`}
          aria-hidden
          style={{
            width: px(at.cleaning),
            background: 'repeating-linear-gradient(45deg, #d9d9d9 0 3px, #fafafa 3px 7px)',
          }}
        />
      )}
    </li>
  );
}

export function DayView(p: {
  day: string;
  clock: CinemaClock;
  screens: ScreenRow[];
  shows: Show[];
  /** shows of the date before that run into this day (runningIn) */
  before: Show[];
  /** opens the show, or picks it while shows are being selected */
  onOpen: (show: Show) => void;
  /** the picked shows while selecting, else null */
  picked: Set<number> | null;
  /** null = the user may not add shows */
  onAdd: ((screenId: number) => void) | null;
}) {
  const axis = dayAxis(p.day, p.clock, p.shows);
  const nameCell = {
    position: 'sticky',
    left: 0,
    zIndex: 1,
    flex: `0 0 ${String(NAME_WIDTH)}px`,
    background: '#fff',
    borderRight: LINE,
    padding: 8,
  } as const;
  const width = NAME_WIDTH + px(axis.minutes);
  return (
    <section
      aria-label="Day view"
      // scrolls with the arrow keys once focused
      tabIndex={0}
      style={{ overflowX: 'auto', border: LINE, background: '#fff' }}
    >
      <div style={{ display: 'flex', width, borderBottom: LINE }}>
        <div style={nameCell}>
          <strong>Screen</strong>
        </div>
        <div aria-hidden style={{ position: 'relative', flex: 1, height: 38 }}>
          {axis.hours.map((h) => (
            <span
              key={h.at}
              data-testid="hour"
              style={{ position: 'absolute', left: px(h.at), top: 10, paddingLeft: 4, fontSize: 12 }}
            >
              {h.label}
            </span>
          ))}
        </div>
      </div>
      {p.screens.map((screen) => {
        const own = p.shows.filter((s) => s.screenId === screen.id);
        const before = p.before.filter((s) => s.screenId === screen.id);
        // first, so it is on the top line
        const { lanes, laneOf } = packLanes([...before, ...own]);
        return (
          <div key={screen.id} style={{ display: 'flex', width, borderBottom: LINE }}>
            <div style={nameCell}>
              <strong>{screen.name}</strong>
              {p.onAdd && screen.isActive && (
                <div>
                  <Button
                    size="small"
                    type="link"
                    icon={<PlusOutlined />}
                    style={{ padding: 0 }}
                    aria-label={`Add show on ${screen.name}`}
                    onClick={() => p.onAdd!(screen.id)}
                  >
                    Add show
                  </Button>
                </div>
              )}
            </div>
            <ul
              aria-label={`Shows on ${screen.name}`}
              style={{
                position: 'relative',
                flex: 1,
                height: lanes * LANE,
                margin: 0,
                padding: 0,
                listStyle: 'none',
                // one line per hour
                backgroundImage: 'linear-gradient(to right, #f0f0f0 1px, transparent 1px)',
                backgroundSize: `${String(px(60))}px 100%`,
              }}
            >
              {before.map((s) => (
                <RunningIn key={s.id} show={s} axis={axis} timeZone={p.clock.timeZone} />
              ))}
              {own.map((s) => (
                <ShowBlock
                  key={s.id}
                  show={s}
                  axis={axis}
                  lane={laneOf.get(s.id)!}
                  timeZone={p.clock.timeZone}
                  picked={p.picked?.has(s.id)}
                  onOpen={() => p.onOpen(s)}
                />
              ))}
            </ul>
          </div>
        );
      })}
    </section>
  );
}
