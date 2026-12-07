// Master Data: a menu of tenant masters (Company, Brand, then the simple ones) and the generic
// list for the chosen one at /masters/<key>.
import { Col, Menu, Row } from 'antd';
import { Navigate, useNavigate, useParams } from 'react-router';
import { MasterListPage } from '../masters/MasterListPage';
import { MASTERS_MENU } from '../masters/resources';

export function MastersPage() {
  const { key } = useParams();
  const navigate = useNavigate();
  const resource = MASTERS_MENU.find((r) => r.key === key);
  if (!resource) return <Navigate to={`/masters/${MASTERS_MENU[0]!.key}`} replace />;
  return (
    <Row gutter={24} wrap={false}>
      <Col flex="200px">
        <Menu
          mode="inline"
          selectedKeys={[resource.key]}
          items={MASTERS_MENU.map((r) => ({ key: r.key, label: r.title }))}
          onClick={(e) => void navigate(`/masters/${e.key}`)}
        />
      </Col>
      <Col flex="auto">
        {/* key: a fresh page (form, drawer state) per master */}
        <MasterListPage key={resource.key} resource={resource} />
      </Col>
    </Row>
  );
}
