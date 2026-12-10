import { act } from '@testing-library/react';

/** Wait `ms` inside act(), so React applies whatever lands meanwhile (A72). */
export const settle = (ms = 50) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
