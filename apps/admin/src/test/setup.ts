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
