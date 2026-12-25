// Seat-category icon (scope v2, D80): stored in the database so POS, website and partners show
// the same icon. Shown in the seat-category drawer; the server validates and re-encodes it.
import { useEffect, useState } from 'react';
import { App as AntApp, Button, Space, Typography, Upload } from 'antd';
import * as api from '../api/generated/backoffice';
import { apiDownload } from '../api/http';
import { describeError } from '../api/errors';
import type { Row } from './resources';

interface Props {
  id: number;
  iconSha256: string | null | undefined;
  rowVersion: string;
  /** what the save changed (id, rowVersion, iconSha256), not the whole category */
  onChanged: (changed: Partial<Row>) => void;
  canEdit: boolean;
}

export function SeatCategoryIcon({ id, iconSha256, rowVersion, onChanged, canEdit }: Props) {
  const { message } = AntApp.useApp();
  const [src, setSrc] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!iconSha256) {
      setSrc(null);
      return;
    }
    let url: string | null = null;
    let live = true;
    apiDownload(api.getGetSeatCategoryIconUrl(id))
      .then((blob) => {
        if (!live) return;
        url = URL.createObjectURL(blob);
        setSrc(url);
      })
      .catch(() => live && setSrc(null));
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, iconSha256]);

  const run = async (call: () => Promise<{ data: unknown }>, done: string) => {
    setBusy(true);
    try {
      const saved = await call();
      void message.success(done);
      onChanged(saved.data as Partial<Row>);
    } catch (err) {
      void message.error(describeError(err));
    } finally {
      setBusy(false);
    }
  };
  const ifMatch = { headers: { 'If-Match': `"${rowVersion}"` } };

  return (
    <Space orientation="vertical" size={4}>
      <Typography.Text strong>Seat icon</Typography.Text>
      <Typography.Text type="secondary">
        JPEG, PNG or WebP; shown to POS, website and partners at 128 × 128.
      </Typography.Text>
      <Space>
        {src ? (
          <img src={src} alt="Seat icon" width={48} height={48} style={{ objectFit: 'contain' }} />
        ) : (
          <Typography.Text type="secondary">No icon</Typography.Text>
        )}
        {canEdit && (
          <Upload
            accept="image/jpeg,image/png,image/webp"
            showUploadList={false}
            beforeUpload={(file) => {
              void run(() => api.setSeatCategoryIcon(id, { file }, ifMatch), 'Icon saved');
              return false;
            }}
          >
            <Button loading={busy}>{src ? 'Replace' : 'Upload'}</Button>
          </Upload>
        )}
        {canEdit && src && (
          <Button
            danger
            loading={busy}
            onClick={() => void run(() => api.removeSeatCategoryIcon(id, ifMatch), 'Icon removed')}
          >
            Remove
          </Button>
        )}
      </Space>
    </Space>
  );
}
