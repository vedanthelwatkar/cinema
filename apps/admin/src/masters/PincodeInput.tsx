// The PIN box of an address (D103): looks the PIN up in the client's address list and fills the
// form's state and city. Only a suggestion: many PINs have no reviewed city yet, so both fields
// stay open, and the server checks what is saved.
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Form, Input, Select } from 'antd';
import * as api from '../api/generated/backoffice';
import { useMarkUnsaved } from '../lib/GuardedForm';

interface Place {
  stateId: number;
  cityId: number | null;
  label: string;
}

/** The form's state and city; an empty field is null. */
interface Chosen {
  stateId: number | null;
  cityId: number | null;
}
const same = (a: Chosen, b: Chosen) => a.stateId === b.stateId && a.cityId === b.cityId;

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

const pinIn = (text: string | null) => (text && /^[1-9]\d{5}$/.test(text.trim()) ? text.trim() : null);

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
  const markUnsaved = useMarkUnsaved();
  const currentState = Form.useWatch(stateField, form) as number | null | undefined;
  // Only a PIN the user types is looked up: opening a saved record must not change it.
  const [typed, setTyped] = useState<string | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const pin = typed === value ? pinIn(typed) : null;
  const { data: places, isError } = useQuery({
    queryKey: ['pincode', pin],
    queryFn: () => lookUp(pin!),
    enabled: pin !== null,
    staleTime: Infinity,
    retry: false,
    // Offline: say so at once, and don't fill the form in when the connection returns much later.
    networkMode: 'always',
    refetchOnReconnect: false,
  });

  /** what the form held when the PIN was typed: an answer fills it in only if that is still there */
  const whenTyped = useRef<Chosen | null>(null);
  /** the last fill, and what it replaced */
  const filled = useRef<{ before: Chosen; after: Chosen } | null>(null);

  const chosen = (): Chosen => ({
    stateId: (form.getFieldValue(stateField) as number | null | undefined) ?? null,
    cityId: (form.getFieldValue(cityField) as number | null | undefined) ?? null,
  });
  const choose = (to: Chosen) => {
    form.setFieldsValue({ [stateField]: to.stateId ?? undefined, [cityField]: to.cityId ?? undefined });
    markUnsaved();
  };
  /** Takes the last fill back, unless the user has changed it since: then it is their choice. */
  const undoFill = () => {
    if (filled.current && same(chosen(), filled.current.after)) choose(filled.current.before);
    filled.current = null;
  };
  const fill = (place: Chosen & { stateId: number }) => {
    const before = chosen();
    const sameState = before.stateId === place.stateId;
    if (!sameState && !fillState) return;
    // A city we don't know keeps the user's choice, unless that is in another state.
    const after = {
      stateId: place.stateId,
      cityId: place.cityId ?? (sameState ? before.cityId : null),
    };
    if (same(before, after)) return;
    choose(after);
    filled.current = { before, after };
  };
  const fillFound = (found: Place[]) => {
    // Picked by hand while the answer was on its way: that stays.
    if (!whenTyped.current || !same(chosen(), whenTyped.current)) return;
    const [first] = found;
    if (first && found.every((p) => p.stateId === first.stateId))
      fill({ stateId: first.stateId, cityId: found.length === 1 ? first.cityId : null });
  };
  useEffect(() => {
    if (pin && places) fillFound(places);
    // Once per answer: what the user changes later stays.
    // oxlint-disable-next-line react/exhaustive-deps -- fillFound is new on every render
  }, [pin, places]);

  const type = (text: string) => {
    if (pinIn(text) !== pin || pin === null) {
      // Another record was loaded into the form since: its values are not our fill.
      if (typed !== value) filled.current = null;
      undoFill();
      whenTyped.current = chosen();
      setPicked(null);
    }
    setTyped(text);
    onChange?.(text);
  };

  /** staff who may not change the state can't take a place in another one */
  const outOfReach = (p: Place) => !fillState && p.stateId !== currentState;
  const place = places && (places.length === 1 ? places[0] : picked === null ? undefined : places[picked]);
  let note: string | null = null;
  if (pin && isError) note = 'Could not look up this PIN code. Choose the state and city.';
  else if (pin && places?.length === 0) note = 'PIN code not in the list. Choose the state and city.';
  else if (pin && place)
    note = outOfReach(place)
      ? `${place.label}. This is in another state.`
      : place.cityId === null
        ? `${place.label}. Choose the city.`
        : place.label;

  return (
    <>
      <Input
        id={id}
        value={value ?? ''}
        inputMode="numeric"
        disabled={disabled}
        onChange={(e) => type(e.target.value)}
      />
      {note && <div role="status">{note}</div>}
      {pin && places && places.length > 1 && (
        <Select
          key={pin}
          disabled={disabled}
          aria-label="Place for this PIN code"
          placeholder="Several places: pick one"
          style={{ width: '100%', marginTop: 4 }}
          options={places.map((p, i) => ({ value: i, label: p.label, disabled: outOfReach(p) }))}
          onChange={(i: number) => {
            undoFill();
            fill(places[i]!);
            setPicked(i);
          }}
        />
      )}
    </>
  );
}
