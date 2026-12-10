import { describe, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { validated } from './forms';
import { ErrorBoundary } from '../layout/ErrorBoundary';
import type { FormInstance } from 'antd';

const formRejecting = (e: unknown) =>
  ({ validateFields: () => Promise.reject(e) }) as unknown as FormInstance;

describe('A87: invalid submits and render errors', () => {
  test('an invalid field is null, not an unhandled rejection; other errors still throw', async () => {
    await expect(
      validated(formRejecting({ errorFields: [{ name: ['x'], errors: ['bad'] }] })),
    ).resolves.toBeNull();
    await expect(validated(formRejecting(new Error('boom')))).rejects.toThrow('boom');
    const ok = { validateFields: () => Promise.resolve({ a: 1 }) } as unknown as FormInstance;
    await expect(validated(ok)).resolves.toEqual({ a: 1 });
  });

  test('a screen that throws while rendering shows a message and Reload, not a blank page', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    function Broken(): never {
      throw new Error('render failed');
    }
    render(
      <ErrorBoundary>
        <Broken />
      </ErrorBoundary>,
    );
    expect(screen.getByText('Something went wrong on this screen')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
    spy.mockRestore();
  });
});
