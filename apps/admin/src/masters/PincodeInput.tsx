// The PIN box of an address (D103): looks the PIN up in the client's address list and fills the
// form's state and city. Only a suggestion: many PINs have no reviewed city yet, so both fields
// stay open, and the server checks what is saved.
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Form, Input, Select } from 'antd';
import * as api from '../api/generated/backoffice';

interface Place {
  stateId: number;
  cityId: number | null;
  label: string;
}

/** The different places of a PIN's areas (a PIN can cross a district or state border). */
async function lookUp(pin: string): Promise<Place[]> {
  const places = new Map<string, Place>();
  for (let page = 1, seen = 0; ; page += 1) {
    const { items, total } = (await api.listPincodeAreas(pin, { page, pageSize: 100 }))
      .data as api.ListPincodeAreas200;
    for (const a of items) {
      const label = [a.cityName, `${a.districtName} district`, a.stateName].filter(Boolean).join(', ');
      places.set(`${a.districtId}/${a.cityId}`, { stateId: a.stateId, cityId: a.cityId, label });
    }
    seen += items.length;
    if (!items.length || seen >= total) return [...places.values()];
  }
}

export function PincodeInput({
  id,
  value,
  onChange,
  disabled,
  stateField,
  cityField,
  fillState,
}: {
  /** from Form.Item, so the label points at the control */
  id?: string;
  value?: string | null;
  onChange?: (v: string) => void;
  disabled?: boolean;
  stateField: string;
  cityField: string;
  /** false: this user may not change the state, so only a place in the chosen state is filled in */
  fillState: boolean;
}) {
  const form = Form.useFormInstance();
  // Only a PIN the user types is looked up: opening a saved record must not change it.
  const [typed, setTyped] = useState<string | null>(null);
  const pin = typed !== null && typed === value && /^[1-9]\d{5}$/.test(typed.trim()) ? typed.trim() : null;
  const { data: places, isError } = useQuery({
    queryKey: ['pincode', pin],
    queryFn: () => lookUp(pin!),
    enabled: pin !== null,
    staleTime: Infinity,
    retry: false,
  });

  const fill = (stateId: number, cityId: number | null) => {
    const sameState = form.getFieldValue(stateField) === stateId;
    if (!sameState && !fillState) return;
    // A city we don't know keeps the user's choice, unless that is in another state.
    if (cityId !== null || !sameState)
      form.setFieldsValue({ [stateField]: stateId, [cityField]: cityId ?? undefined });
  };
  const fillFound = (found: Place[]) => {
    const [first] = found;
    if (first && found.every((p) => p.stateId === first.stateId))
      fill(first.stateId, found.length === 1 ? first.cityId : null);
  };
  useEffect(() => {
    if (pin && places) fillFound(places);
    // Once per answer (fillFound left out on purpose): what the user changes later stays.
  }, [pin, places]);

  let note: string | null = null;
  if (pin && isError) note = 'Could not look up this PIN code. Choose the state and city.';
  else if (pin && places?.length === 0) note = 'PIN code not in the list. Choose the state and city.';
  else if (pin && places?.length === 1)
    note = places[0]!.cityId === null ? `${places[0]!.label}. Choose the city.` : places[0]!.label;

  return (
    <>
      <Input
        id={id}
        value={value ?? ''}
        inputMode="numeric"
        disabled={disabled}
        onChange={(e) => {
          setTyped(e.target.value);
          onChange?.(e.target.value);
        }}
      />
      {note && <div role="status">{note}</div>}
      {pin && places && places.length > 1 && (
        <Select
          key={pin}
          aria-label="Place for this PIN code"
          placeholder="Several places: pick one"
          style={{ width: '100%', marginTop: 4 }}
          options={places.map((p, i) => ({ value: i, label: p.label }))}
          onChange={(i: number) => fill(places[i]!.stateId, places[i]!.cityId)}
        />
      )}
    </>
  );
}
