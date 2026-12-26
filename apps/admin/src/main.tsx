import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp, ConfigProvider } from 'antd';
import { App } from './App';
import { ErrorBoundary } from './layout/ErrorBoundary';
import { LeaveGuard } from './layout/LeaveGuard';
import { theme } from './layout/theme';
import { queryClient } from './api/queryClient';
import './index.css';

// A data router, so LeaveGuard can hold a navigation while there are unsaved edits. Our own
// ErrorBoundary sits inside the route: the router would catch render errors before one outside.
const router = createBrowserRouter([
  {
    path: '*',
    element: (
      <ErrorBoundary>
        <LeaveGuard />
        <App />
      </ErrorBoundary>
    ),
  },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ConfigProvider theme={theme}>
        <AntApp>
          <RouterProvider router={router} />
        </AntApp>
      </ConfigProvider>
    </QueryClientProvider>
  </StrictMode>,
);
