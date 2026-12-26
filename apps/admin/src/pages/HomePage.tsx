// "/" is no screen of its own yet: it leads to the first menu entry the user may see.
import { Result } from 'antd';
import { Navigate } from 'react-router';
import { useAuth } from '../auth/store';
import { visibleNav } from '../nav';

export function HomePage() {
  const me = useAuth((s) => s.me);
  const first = me ? visibleNav(me)[0]?.items[0] : undefined;
  if (first) return <Navigate to={first.path} replace />;
  return (
    <Result
      status="info"
      title="Nothing here for your role yet"
      subTitle="The screens for your work are still being built. If you expected to see something, ask your administrator to check your role."
    />
  );
}
