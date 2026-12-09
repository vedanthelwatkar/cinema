import type { FormInstance } from 'antd';

/** AntD rejects validateFields with { errorFields } when a field is invalid. */
const isFieldErrors = (e: unknown): boolean =>
  typeof e === 'object' && e !== null && Array.isArray((e as { errorFields?: unknown }).errorFields);

/**
 * The form's values, or null when a field is invalid (AntD already shows the message on the
 * field). Anything else still throws. Saves that awaited validateFields() directly left an
 * unhandled promise rejection on every invalid submit (A87, A7.9).
 */
export async function validated<T = Record<string, unknown>>(form: FormInstance): Promise<T | null> {
  try {
    return (await form.validateFields()) as T;
  } catch (e) {
    if (isFieldErrors(e)) return null;
    throw e;
  }
}
