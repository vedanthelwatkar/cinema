// Seat grid on one <canvas>: 1,000 seats are one draw call per frame instead of 1,000 DOM
// nodes. Pointer down/move/up give a rectangle of cells to the caller (click = 1×1); on the
// keyboard the arrows move a cell cursor, Shift stretches it, Space or Enter applies it. The time of
// the last draw is reported so the designer can show it (docs/frontend.md: measure it).
import { useEffect, useMemo, useRef } from 'react';
import type { Layout } from './layoutModel';
import { key, parseKey, rect, rowLabelMap, toRequest } from './layoutModel';

export type CanvasMode = 'edit' | 'preview' | 'select';

export interface SeatCanvasProps {
  layout: Layout;
  colors: Map<number, string>;
  mode: CanvasMode;
  /** cells with server errors (red outline) */
  errors?: Set<string>;
  /** selected cells (thick outline) */
  selected?: Set<string>;
  /** blocked cells (hatched) */
  blocked?: Set<string>;
  /** a finished click/drag: cells in the rectangle */
  onCells?: (keys: string[]) => void;
  onHover?: (cellKey: string | null) => void;
  /** show "N seats drawn in X ms" under the canvas */
  showTiming?: boolean;
}

const CELL = { edit: 24, select: 24, preview: 26 };
const GUTTER = 28;
const SCREEN_BAR = 36;
const ARROWS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

const inGrid = (k: string, l: Layout) => {
  const [x, y] = parseKey(k);
  return x < l.cols && y < l.rows;
};

export function SeatCanvas(p: SeatCanvasProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const drag = useRef<{ from: [number, number]; to: [number, number] } | null>(null);
  // keyboard cursor: `from` stays while Shift stretches the rectangle; null until focused
  const cursor = useRef<{ from: [number, number]; to: [number, number] } | null>(null);
  const frame = useRef(0);
  const timing = useRef<HTMLDivElement>(null);
  const size = CELL[p.mode];
  const top = p.mode === 'preview' ? SCREEN_BAR : 0;
  const width = GUTTER * 2 + p.layout.cols * size;
  const height = top + p.layout.rows * size + 4;
  // Seat numbers for the preview: once per layout, not once per frame (R23).
  const numbers = useMemo(
    () => (p.mode === 'preview' ? new Map(numberedCells(p.layout)) : null),
    [p.mode, p.layout],
  );
  const lastHover = useRef<string | null>(null);

  const draw = () => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const t0 = performance.now();
    const dpr = window.devicePixelRatio || 1;
    // Either dimension: adding grid rows or an aisle row changes only the height.
    if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
      canvas.width = width * dpr;
      canvas.height = height * dpr;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    if (p.mode === 'preview') {
      ctx.fillStyle = '#d9d9d9';
      ctx.fillRect(GUTTER + size, 6, Math.max(size, p.layout.cols * size - 2 * size), 6);
      ctx.fillStyle = '#8c8c8c';
      ctx.fillText('SCREEN THIS WAY', width / 2, 24);
    } else {
      ctx.strokeStyle = '#f0f0f0';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = 0; x <= p.layout.cols; x++) {
        ctx.moveTo(GUTTER + x * size + 0.5, top);
        ctx.lineTo(GUTTER + x * size + 0.5, top + p.layout.rows * size);
      }
      for (let y = 0; y <= p.layout.rows; y++) {
        ctx.moveTo(GUTTER, top + y * size + 0.5);
        ctx.lineTo(GUTTER + p.layout.cols * size, top + y * size + 0.5);
      }
      ctx.stroke();
    }

    // Row labels both sides, as printed on the hall wall.
    ctx.fillStyle = '#595959';
    for (const [y, label] of rowLabelMap(p.layout)) {
      const cy = top + y * size + size / 2;
      ctx.fillText(label, GUTTER / 2, cy);
      ctx.fillText(label, width - GUTTER / 2, cy);
    }

    const pad = 2;
    for (const [k, cell] of p.layout.cells) {
      const [x, y] = parseKey(k);
      const px = GUTTER + x * size + pad;
      const py = top + y * size + pad;
      const s = size - pad * 2;
      const color = p.colors.get(cell.seatCategoryId) ?? '#bfbfbf';
      ctx.fillStyle = p.blocked?.has(k) ? '#d9d9d9' : color;
      ctx.fillRect(px, py, s, s);
      if (p.blocked?.has(k)) {
        ctx.strokeStyle = '#8c8c8c';
        ctx.beginPath();
        ctx.moveTo(px, py + s);
        ctx.lineTo(px + s, py);
        ctx.stroke();
      }
      if (cell.type === 'COUPLE') {
        // Join a couple to its partner on the right.
        const right = p.layout.cells.get(key(x + 1, y));
        if (right && right.pair === cell.pair) {
          ctx.fillStyle = color;
          ctx.fillRect(px + s, py + s / 3, pad * 2, s / 3);
        }
      }
      ctx.fillStyle = '#ffffff';
      const glyph =
        cell.type === 'WHEELCHAIR'
          ? '♿'
          : cell.type === 'COMPANION'
            ? 'C'
            : cell.type === 'COUPLE'
              ? '♥'
              : '';
      if (numbers) ctx.fillText(String(numbers.get(k) ?? ''), px + s / 2, py + s / 2);
      else if (glyph) ctx.fillText(glyph, px + s / 2, py + s / 2);
      if (p.errors?.has(k) || p.selected?.has(k)) {
        ctx.strokeStyle = p.errors?.has(k) ? '#ff4d4f' : '#141414';
        ctx.lineWidth = 2;
        ctx.strokeRect(px - 1, py - 1, s + 2, s + 2);
        ctx.lineWidth = 1;
      }
    }

    const d = drag.current ?? cursor.current;
    if (d) {
      const [x0, x1] = [Math.min(d.from[0], d.to[0]), Math.max(d.from[0], d.to[0])];
      const [y0, y1] = [Math.min(d.from[1], d.to[1]), Math.max(d.from[1], d.to[1])];
      ctx.strokeStyle = '#1677ff';
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(GUTTER + x0 * size, top + y0 * size, (x1 - x0 + 1) * size, (y1 - y0 + 1) * size);
      ctx.setLineDash([]);
    }
    // Written straight to the DOM: a state update per frame would re-render the designer.
    if (timing.current)
      timing.current.textContent = `${p.layout.cells.size} seats drawn in ${(performance.now() - t0).toFixed(1)} ms`;
  };

  // The frame always paints with the latest props, even if it was scheduled before they changed.
  const drawRef = useRef(draw);
  drawRef.current = draw;

  // Redraw at most once per animation frame.
  const schedule = () => {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      drawRef.current();
    });
  };

  // Only when something drawn changed, not on every parent render (R23).
  useEffect(() => {
    schedule();
    return () => {
      if (frame.current) cancelAnimationFrame(frame.current);
      frame.current = 0;
    };
    // oxlint-disable-next-line react/exhaustive-deps -- schedule is new on every render and reads refs only
  }, [p.layout, p.colors, p.blocked, p.selected, p.errors, p.mode, width, height]);

  /** Tell the parent about a new hovered cell only, not every pixel the pointer moves. */
  const hoverTo = (k: string | null) => {
    if (k === lastHover.current) return;
    lastHover.current = k;
    p.onHover?.(k);
  };

  const cellAt = (e: React.PointerEvent): [number, number] | null => {
    const r = ref.current!.getBoundingClientRect();
    const x = Math.floor((e.clientX - r.left - GUTTER) / size);
    const y = Math.floor((e.clientY - r.top - top) / size);
    if (x < 0 || y < 0 || x >= p.layout.cols || y >= p.layout.rows) return null;
    return [x, y];
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = ARROWS[e.key];
    const c = cursor.current ?? { from: [0, 0], to: [0, 0] };
    if (step) {
      const to: [number, number] = [
        Math.min(Math.max(c.to[0] + step[0], 0), p.layout.cols - 1),
        Math.min(Math.max(c.to[1] + step[1], 0), p.layout.rows - 1),
      ];
      cursor.current = { from: e.shiftKey ? c.from : to, to };
      hoverTo(key(to[0], to[1]));
    } else if (e.key === ' ' || e.key === 'Enter') {
      // the grid may have shrunk since the cursor was placed
      p.onCells?.(rect(c.from, c.to).filter((k) => inGrid(k, p.layout)));
      cursor.current = { from: c.to, to: c.to };
    } else return;
    e.preventDefault();
    schedule();
  };

  const interactive = p.mode !== 'preview' && Boolean(p.onCells);
  return (
    <div>
      <canvas
        ref={ref}
        role={interactive ? 'application' : 'img'}
        aria-label={`Seat layout, ${p.layout.cells.size} seats${
          interactive ? '. Arrow keys move, Shift extends, Space applies.' : ''
        }`}
        tabIndex={interactive ? 0 : undefined}
        onKeyDown={interactive ? onKeyDown : undefined}
        onBlur={() => {
          cursor.current = null;
          schedule();
        }}
        style={{ width, height, touchAction: 'none', cursor: interactive ? 'crosshair' : 'default' }}
        onPointerDown={(e) => {
          if (!interactive) return;
          const c = cellAt(e);
          if (!c) return;
          (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
          drag.current = { from: c, to: c };
          cursor.current = null;
          schedule();
        }}
        onPointerMove={(e) => {
          const c = cellAt(e);
          hoverTo(c ? key(c[0], c[1]) : null);
          if (drag.current && c && (c[0] !== drag.current.to[0] || c[1] !== drag.current.to[1])) {
            drag.current.to = c;
            schedule();
          }
        }}
        onPointerUp={() => {
          const d = drag.current;
          drag.current = null;
          if (d) p.onCells?.(rect(d.from, d.to));
          schedule();
        }}
        // a cancelled pointer (system gesture, lost capture) drops the drag instead of applying it
        onPointerCancel={() => {
          drag.current = null;
          schedule();
        }}
        onPointerLeave={() => hoverTo(null)}
      />
      {p.showTiming && (
        <div ref={timing} data-testid="draw-timing" style={{ fontSize: 12, color: '#8c8c8c' }} />
      )}
    </div>
  );
}

/** cell key → seat number, as the request will number it (for the preview). */
function numberedCells(l: Layout): [string, number][] {
  const { seats, order } = toRequest(l);
  return order.map((k, i) => [k, seats[i]?.number ?? 0]);
}
