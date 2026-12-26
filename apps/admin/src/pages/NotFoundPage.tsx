import { Result } from 'antd';
import { Link } from 'react-router';

export function NotFoundPage() {
  return (
    <Result
      status="404"
      title="Not found"
      subTitle="There is no page at this address."
      extra={<Link to="/">Go to the start</Link>}
    />
  );
}
