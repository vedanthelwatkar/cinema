import { describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { SeatCanvas } from './SeatCanvas';
import { emptyLayout } from './layoutModel';

describe('SeatCanvas (A90)', () => {
  test('a cancelled pointer drops the drag; a normal one applies it', () => {
    const onCells = vi.fn();
    render(<SeatCanvas layout={emptyLayout(5, 5)} colors={new Map()} mode="edit" onCells={onCells} />);
    const canvas = screen.getByRole('application');
    const at = { clientX: 40, clientY: 40, pointerId: 1 };
    fireEvent.pointerDown(canvas, at);
    fireEvent.pointerCancel(canvas, at);
    fireEvent.pointerUp(canvas, at);
    expect(onCells).not.toHaveBeenCalled();
    fireEvent.pointerDown(canvas, at);
    fireEvent.pointerUp(canvas, at);
    expect(onCells).toHaveBeenCalledTimes(1);
  });

  test('R23: hover is reported once per cell, not once per pixel', () => {
    const onHover = vi.fn();
    render(<SeatCanvas layout={emptyLayout(5, 5)} colors={new Map()} mode="edit" onHover={onHover} />);
    const canvas = screen.getAllByRole('img').at(-1)!;
    for (const dx of [0, 1, 2, 3]) fireEvent.pointerMove(canvas, { clientX: 40 + dx, clientY: 40 });
    expect(onHover).toHaveBeenCalledTimes(1);
    fireEvent.pointerLeave(canvas);
    expect(onHover).toHaveBeenLastCalledWith(null);
  });

  test('keyboard: arrows move, Shift stretches, Space applies; edges hold', () => {
    const onCells = vi.fn();
    const onHover = vi.fn();
    render(
      <SeatCanvas
        layout={emptyLayout(3, 3)}
        colors={new Map()}
        mode="edit"
        onCells={onCells}
        onHover={onHover}
      />,
    );
    const canvas = screen.getByRole('application');
    expect(canvas).toHaveAttribute('tabindex', '0');
    const press = (k: string, shiftKey = false) => fireEvent.keyDown(canvas, { key: k, shiftKey });
    press('ArrowRight');
    expect(onHover).toHaveBeenLastCalledWith('1,0');
    press(' ');
    expect(onCells).toHaveBeenLastCalledWith(['1,0']);
    press('ArrowRight', true);
    press('ArrowRight', true);
    press('Enter');
    expect(onCells).toHaveBeenLastCalledWith(['1,0', '2,0']);
    press('Tab');
    expect(onCells).toHaveBeenCalledTimes(2);
  });

  test('a read-only map is a picture: not focusable, no keys', () => {
    render(<SeatCanvas layout={emptyLayout(3, 3)} colors={new Map()} mode="select" />);
    expect(screen.getByRole('img')).not.toHaveAttribute('tabindex');
  });
});
