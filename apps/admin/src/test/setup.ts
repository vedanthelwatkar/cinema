import { format } from 'node:util';
import { afterAll, afterEach } from 'vitest';
import '@testing-library/jest-dom/vitest';

// jsdom lacks matchMedia; Ant Design's responsive grid needs it.
if (!window.matchMedia) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string): MediaQueryList =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList,
  });
}

// jsdom lacks ResizeObserver; Ant Design's Table/Select observe their size.
if (!('ResizeObserver' in window)) {
  class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  Object.defineProperty(window, 'ResizeObserver', { writable: true, value: ResizeObserverStub });
  Object.defineProperty(globalThis, 'ResizeObserver', { writable: true, value: ResizeObserverStub });
}

// jsdom has no canvas: give the seat map a no-op 2D context so its draw code still runs.
HTMLCanvasElement.prototype.getContext = function getContext(this: HTMLCanvasElement) {
  const noop = () => {};
  return new Proxy(
    {},
    {
      get: (_t, prop) => (prop === 'canvas' ? this : noop),
      set: () => true,
    },
  ) as unknown as CanvasRenderingContext2D;
} as unknown as HTMLCanvasElement['getContext'];

// A72: an act(...) or deprecated-prop warning fails the test, so they can't pile up unseen.
// Recorded, not thrown: throwing inside React's own console call breaks the render.
const FAIL_ON = /not wrapped in act|is deprecated|deprecated\. Please use/i;
const seen: string[] = [];
for (const level of ['error', 'warn'] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    const text = format(...args);
    if (FAIL_ON.test(text)) seen.push(`console.${level}: ${text.split('\n')[0]}`);
    original(...args);
  };
}
export function takeConsoleProblems(): string[] {
  return seen.splice(0);
}
afterEach(() => {
  const problems = takeConsoleProblems();
  if (problems.length) throw new Error(`Unexpected warnings:\n${[...new Set(problems)].join('\n')}`);
});

// React queues its work with setImmediate, and takes that function when it is first loaded: after this file. Work
// that runs after jsdom is gone ("window is not defined") fails the whole run now and then. So the end of a test file
// lets the queued work finish, and what an animation or a timer queues after that is dropped.
const immediate = globalThis.setImmediate;
let over = false;
globalThis.setImmediate = ((run: (...args: unknown[]) => void, ...args: unknown[]) =>
  immediate(() => {
    if (!over) run(...args);
  })) as typeof setImmediate;
afterAll(async () => {
  for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => immediate(() => resolve()));
  over = true;
});
