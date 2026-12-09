import { takeConsoleProblems } from './setup';

test('A72: act() and deprecated-prop warnings are caught for the test to fail on', () => {
  const quiet = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  console.error('Warning: An update to %s inside a test was not wrapped in act(...).', 'X');
  console.warn('Warning: [antd: Modal] `visible` is deprecated. Please use `open` instead.');
  console.error('something else');
  quiet.mockRestore();
  expect(takeConsoleProblems()).toEqual([
    'console.error: Warning: An update to X inside a test was not wrapped in act(...).',
    'console.warn: Warning: [antd: Modal] `visible` is deprecated. Please use `open` instead.',
  ]);
});
