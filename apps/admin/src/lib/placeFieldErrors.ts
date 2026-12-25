// The server's refusal on a form (N1): an error goes on its field only when that field is on the
// screen and can show it; everything else comes back as text for the caller to show. A refused save
// is never silent.
import type { FormInstance } from 'antd';
import { describeError, duplicateField, serverFieldErrors, wholeRequestErrors } from '../api/errors';
import type { FieldError } from '../api/errors';

type Path = (string | number)[];
const HIDDEN = '.ant-form-item-hidden, .ant-tabs-tabpane-hidden, [hidden]';

/** The `name` of a form that has one: antd puts it before the DOM id of every field. */
export const formNames = new WeakMap<object, string>();

/** Whether a Form.Item on the screen shows errors of this field (a hidden or unstyled one doesn't). */
function showsErrors(form: FormInstance, name: Path): boolean {
  if (!form.getFieldsError().some((f) => f.name.join('.') === name.join('.'))) return false;
  const formName = formNames.get(form);
  const id = [...(formName ? [formName] : []), ...name].join('_');
  const item = document.getElementById(id)?.closest('.ant-form-item');
  return Boolean(item) && !item!.closest(HIDDEN);
}

/** ['items', 1, 'toDate'] → "Row 2, to date" */
function describePath(name: Path): string {
  const words = name
    .filter((p) => p !== 'items')
    .map((p) =>
      typeof p === 'number' ? `row ${String(p + 1)}` : p.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase(),
    )
    .join(', ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const MAX_LISTED = 5;

/**
 * Marks the fields the server named. Returns the text the caller must still show, or null when
 * every error is visible on its field. `fallback` words an error that names no field.
 */
export function placeFieldErrors(
  form: FormInstance,
  err: unknown,
  fallback: (err: unknown) => string = describeError,
): string | null {
  const errors: FieldError[] = serverFieldErrors(err);
  const dup = duplicateField(err);
  if (dup) errors.push({ name: [dup], errors: [`This ${dup} is already in use`] });
  const rest = wholeRequestErrors(err);
  if (!errors.length && !rest.length) return fallback(err);
  const placed = new Map<string, FieldError>();
  for (const e of errors) {
    // One entry of a multi-select ("languageIds.3") belongs to the select itself.
    const last = e.name[e.name.length - 1];
    const name = typeof last === 'number' && !showsErrors(form, e.name) ? e.name.slice(0, -1) : e.name;
    if (!showsErrors(form, name)) {
      const where = describePath(e.name);
      rest.push(...e.errors.map((text) => (where ? `${where}: ${text}` : text)));
      continue;
    }
    const key = name.join('.');
    placed.set(key, { name, errors: [...(placed.get(key)?.errors ?? []), ...e.errors] });
  }
  if (placed.size) form.setFields([...placed.values()]);
  if (!rest.length) return null;
  const more = rest.length - MAX_LISTED;
  return rest.slice(0, MAX_LISTED).join('; ') + (more > 0 ? `; and ${String(more)} more` : '');
}
