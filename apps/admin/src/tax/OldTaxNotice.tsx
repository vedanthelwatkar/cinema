// The first tax screens stay until the client says whether to keep them (Q36), but no longer decide
// the tax on a ticket: the page says so, or a published policy looks live.
import { Alert } from 'antd';

export function OldTaxNotice() {
  return (
    <Alert
      type="info"
      showIcon
      style={{ marginBottom: 16 }}
      title="Not used for ticket tax"
      description="Ticket tax is worked out by the tax procedure in the database, not by these policies. Nothing here changes the tax on a ticket."
    />
  );
}
