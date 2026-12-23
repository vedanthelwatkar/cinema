// A Form that remembers unsaved edits and locks itself while a file is uploading: a row removed
// or a form saved in the middle of an upload would put the file on the wrong row, or lose it.
import { createContext, useCallback, useContext, useState } from 'react';
import type { ReactNode } from 'react';
import { Form } from 'antd';
import type { FormProps } from 'antd';
import type { Unsaved } from './unsaved';

const UploadTracker = createContext<(upload: Promise<unknown>) => void>(() => {});

const MarkUnsaved = createContext<() => void>(() => {});

/**
 * For a control that changes other fields itself: antd reports only what the user typed, so the form
 * would not know about those changes.
 */
export const useMarkUnsaved = () => useContext(MarkUnsaved);

/** Upload controls report each upload, so the form around them locks until it is done. */
export const useUploadTracker = () => useContext(UploadTracker);

export function GuardedForm<V extends object>({
  unsaved,
  disabled = false,
  onValuesChange,
  onUploading,
  children,
  ...rest
}: Omit<FormProps<V>, 'children'> & {
  unsaved: Unsaved;
  /** for a Save button outside the form */
  onUploading?: (uploading: boolean) => void;
  children: ReactNode;
}) {
  const [uploads, setUploads] = useState(0);
  const track = useCallback(
    (upload: Promise<unknown>) => {
      setUploads((n) => n + 1);
      onUploading?.(true);
      void upload
        .then(unsaved.mark, () => {})
        .finally(() => {
          setUploads((n) => n - 1);
          onUploading?.(false);
        });
    },
    [unsaved, onUploading],
  );
  return (
    <UploadTracker.Provider value={track}>
      <MarkUnsaved.Provider value={unsaved.mark}>
        <Form<V>
          layout="vertical"
          {...rest}
          disabled={disabled || uploads > 0}
          onValuesChange={(changed, all) => {
            unsaved.mark();
            onValuesChange?.(changed, all);
          }}
        >
          {children}
        </Form>
      </MarkUnsaved.Provider>
    </UploadTracker.Provider>
  );
}
