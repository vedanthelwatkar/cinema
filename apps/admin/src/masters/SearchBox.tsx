import { Input } from 'antd';

/** Re-mounted when the URL's q changes (Back/Forward), so the box shows the search in use. */
export function SearchBox(p: { q: string | null; onSearch: (q: string) => void; placeholder?: string }) {
  return (
    <Input.Search
      key={p.q ?? ''}
      allowClear
      aria-label="Search"
      placeholder={p.placeholder ?? 'Search'}
      defaultValue={p.q ?? ''}
      onSearch={p.onSearch}
      style={{ width: 240 }}
    />
  );
}
