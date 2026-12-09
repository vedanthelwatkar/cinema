import { describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { SeatCanvas } from './SeatCanvas';
import { emptyLayout } from './layoutModel';

describe('SeatCanvas (A90)', () => {
  test('a cancelled pointer drops the drag; a normal one applies it', () => {
    const onCells = vi.fn();
    render(<SeatCanvas layout={emptyLayout(5, 5)} colors={new Map()} mode="edit" onCells={onCells} />);
    const canvas = screen.getByRole('img');
    const at = { clientX: 40, clientY: 40, pointerId: 1 };
    fireEvent.pointerDown(canvas, at);
    fireEvent.pointerCancel(canvas, at);
    fireEvent.pointerUp(canvas, at);
    expect(onCells).not.toHaveBeenCalled();
    fireEvent.pointerDown(canvas, at);
    fireEvent.pointerUp(canvas, at);
    expect(onCells).toHaveBeenCalledTimes(1);
  });
});
