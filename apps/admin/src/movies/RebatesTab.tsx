// Rebates tab (scope v2 3.5, D76): tax-free or rebate periods per state. Every save asks "Correct
// past bookings?"; Yes makes the server run the client's rebate procedure with the save. While
// that procedure isn't connected, Yes is disabled with the reason (the server refuses it too).
// F10: rebates apply to every cinema of a state, so staff limited to some cinemas see the tab
// read-only (the server refuses their save with 403).
import { Alert, App as AntApp, Button, Space } from 'antd';
import { useCallback, useRef } from 'react';
import * as api from '../api/generated/backoffice';
import type { MovieRebates, ReplaceMovieRebatesBodyItemsItem } from '../api/generated/backoffice';
import { useAuth } from '../auth/store';
import { TabListEditor } from '../masters/TabListEditor';
import type { RecordLink } from '../masters/useVersionedTab';
import { fromRebates, REBATE_FIELDS, toRebateItems } from './rebates';

interface Props {
  id: number;
  record: RecordLink;
}

export function RebatesTab({ id, record }: Props) {
  const { message, modal } = AntApp.useApp();
  const me = useAuth((s) => s.me);
  const tenantWide = me === null || me.tenantWide;
  const available = useRef(false);
  const load = useCallback(async () => {
    const data = (await api.getMovieRebates(id)).data as MovieRebates;
    available.current = data.correctionAvailable;
    return fromRebates(data);
  }, [id]);

  /** Yes, No, or null for Cancel. Cancel has the focus: Enter must not correct bookings by accident. */
  const askCorrection = () =>
    new Promise<boolean | null>((resolve) => {
      const answer = (yes: boolean | null) => {
        dialog.destroy();
        resolve(yes);
      };
      const dialog = modal.confirm({
        title: 'Correct past bookings?',
        content: available.current
          ? 'Yes recalculates every past booking of this film from the rebates listed here, including ones saved earlier with No. No leaves past bookings as they are.'
          : "Past bookings can't be corrected: the rebate procedure isn't connected. Choose No to save and leave past bookings as they are.",
        focusable: { autoFocusButton: null },
        onCancel: () => resolve(null), // Escape
        footer: (
          <Space style={{ width: '100%', justifyContent: 'flex-end', marginTop: 12 }}>
            <Button autoFocus onClick={() => answer(null)}>
              Cancel
            </Button>
            <Button onClick={() => answer(false)}>No</Button>
            <Button type="primary" disabled={!available.current} onClick={() => answer(true)}>
              Yes
            </Button>
          </Space>
        ),
      });
    });

  return (
    <>
      {!tenantWide && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          title="Rebates apply to every cinema of the state: only staff with access to every cinema can change them."
        />
      )}
      <TabListEditor<ReplaceMovieRebatesBodyItemsItem>
        load={load}
        save={async (body) => {
          const correctPastBookings = await askCorrection();
          if (correctPastBookings === null) return null;
          const data = (await api.replaceMovieRebates(id, { ...body, correctPastBookings }))
            .data as MovieRebates;
          if (data.correctedBookings !== null)
            void message.info(`${data.correctedBookings} past bookings corrected`);
          return fromRebates(data);
        }}
        record={tenantWide ? record : { ...record, canEdit: false }}
        fields={REBATE_FIELDS}
        toItems={toRebateItems}
        newItem={() => ({ benefitType: 'TAX_REBATE' })}
        max={100}
        addLabel="Add rebate"
      />
    </>
  );
}
