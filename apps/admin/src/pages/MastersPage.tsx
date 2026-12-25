// Master Data: a tab for each master and the generic list for the chosen one, at /masters/<key> for a
// company's own (Company, Brand, then the simple ones) and /platform/masters/<key> for shared lists.
import { Tabs } from 'antd';
import { Navigate, useNavigate, useParams } from 'react-router';
import { MasterListPage } from '../masters/MasterListPage';
import { MASTERS_MENU } from '../masters/resources';
import type { MasterResource } from '../masters/resources';
import { SHARED_LISTS } from '../masters/sharedLists';

export const MastersPage = () => <MastersMenu base="/masters" resources={MASTERS_MENU} />;
export const SharedListsPage = () => <MastersMenu base="/platform/masters" resources={SHARED_LISTS} />;

function MastersMenu({ base, resources }: { base: string; resources: MasterResource[] }) {
  const { key } = useParams();
  const navigate = useNavigate();
  const resource = resources.find((r) => r.key === key);
  if (!resource) return <Navigate to={`${base}/${resources[0]!.key}`} replace />;
  return (
    <Tabs
      className="pill-tabs"
      activeKey={resource.key}
      onChange={(k) => void navigate(`${base}/${k}`)}
      destroyOnHidden
      items={resources.map((r) => ({
        key: r.key,
        label: r.title,
        // key: a fresh page (form, drawer state) per master
        children: r === resource && <MasterListPage key={r.key} resource={r} />,
      }))}
    />
  );
}
