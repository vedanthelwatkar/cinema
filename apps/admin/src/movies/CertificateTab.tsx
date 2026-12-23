// Censor certificate tab (scope v2 G9): number, issue date and the PDF, saved with the movie's
// rowVersion. The PDF is a private upload (entity movie-certificate); download goes through the
// authenticated endpoint. Clearing the file and saving removes the certificate. Every rule is the
// server's; 400 details land on the fields.
import { DeleteOutlined, DownloadOutlined, UploadOutlined } from '@ant-design/icons';
import { App as AntApp, Button, Col, Form, Input, Row, Space, Upload } from 'antd';
import { useCallback, useState } from 'react';
import * as api from '../api/generated/backoffice';
import type { MovieCertificate } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { apiDownload } from '../api/http';
import { useUploadTracker } from '../lib/GuardedForm';
import { saveBlob } from '../lib/saveBlob';
import type { RecordLink } from '../masters/useVersionedTab';
import { MovieTabForm } from './MovieTabForm';

interface CertForm {
  certificate: {
    certificateNumber?: string | null;
    issuedOn?: string | null;
    filePath?: string | null;
    fileName?: string | null;
  };
}

/** Form values → request body: no file = no certificate. */
export function toCertificateBody(v: CertForm, rowVersion: string) {
  const c = v.certificate ?? {};
  if (!c.filePath) return { rowVersion, certificate: null };
  return {
    rowVersion,
    certificate: {
      certificateNumber: c.certificateNumber ?? '',
      issuedOn: c.issuedOn || null,
      filePath: c.filePath,
      fileName: c.fileName || 'certificate.pdf',
    },
  };
}

/** The browser's file name, cut to what the server keeps (150) and without invisible characters. */
export function cleanFileName(name: string | undefined): string {
  const cleaned = [...(name ?? '')]
    .filter((ch) => {
      const c = ch.codePointAt(0) ?? 0;
      return (
        c >= 0x20 &&
        !(c >= 0x7f && c <= 0x9f) &&
        !(c >= 0x200b && c <= 0x200f) &&
        !(c >= 0x202a && c <= 0x202e) &&
        !(c >= 0x2066 && c <= 0x2069)
      );
    })
    .join('')
    .trim();
  return (cleaned || 'certificate.pdf').slice(0, 150);
}

/** Every field named: setting {} would leave the old values in the form. */
const NO_CERTIFICATE = { certificateNumber: null, issuedOn: null, filePath: null, fileName: null };

const toForm = (d: MovieCertificate): CertForm & { rowVersion: string } => ({
  rowVersion: d.rowVersion,
  certificate: d.certificate ?? NO_CERTIFICATE,
});

interface Props {
  id: number;
  record: RecordLink;
}

/** Uploads the PDF and hands back its private path and cleaned file name. */
function UploadPdf(p: { replace: boolean; onUploaded: (filePath: string, fileName: string) => void }) {
  const { message } = AntApp.useApp();
  const track = useUploadTracker();
  return (
    <Upload
      accept="application/pdf"
      showUploadList={false}
      customRequest={({ file, onSuccess, onError }) => {
        const upload = api
          .postApiAdminUploadsEntity('movie-certificate', { file: file as Blob })
          .then((res) => {
            const body = res.data as { paths: { document?: string } };
            p.onUploaded(body.paths.document ?? '', cleanFileName((file as File).name));
            onSuccess?.(body);
          })
          .catch((e: unknown) => {
            void message.error(describeError(e));
            onError?.(e as Error);
          });
        track(upload);
      }}
    >
      <Button icon={<UploadOutlined />}>{p.replace ? 'Replace' : 'Upload PDF'}</Button>
    </Upload>
  );
}

export function CertificateTab({ id, record }: Props) {
  const { message } = AntApp.useApp();
  // The file the server has: only that one can be downloaded, not a new upload before its save.
  const [savedPath, setSavedPath] = useState<string | null>(null);
  const received = useCallback((data: unknown) => {
    const values = toForm(data as MovieCertificate);
    setSavedPath(values.certificate.filePath ?? null);
    return values;
  }, []);
  const load = useCallback(async () => received((await api.getMovieCertificate(id)).data), [id, received]);
  return (
    <MovieTabForm<CertForm>
      load={load}
      save={async (v, rv) => received((await api.replaceMovieCertificate(id, toCertificateBody(v, rv))).data)}
      record={record}
    >
      {(form, markUnsaved) => (
        <Form.Item noStyle shouldUpdate>
          {() => {
            const c = (form.getFieldValue('certificate') ?? {}) as CertForm['certificate'];
            return (
              <Row gutter={16}>
                <Col span={8}>
                  <Form.Item
                    name={['certificate', 'certificateNumber']}
                    label="Certificate number"
                    rules={[{ required: Boolean(c.filePath), message: 'Certificate number is required' }]}
                    extra={
                      record.canEdit && !c.filePath && c.certificateNumber
                        ? 'Upload the PDF too, or this number is not saved'
                        : undefined
                    }
                  >
                    <Input />
                  </Form.Item>
                </Col>
                <Col span={6}>
                  <Form.Item name={['certificate', 'issuedOn']} label="Issued on">
                    <Input type="date" />
                  </Form.Item>
                </Col>
                <Col span={10}>
                  <Form.Item label="Certificate PDF" name={['certificate', 'filePath']}>
                    <Space>
                      <span>{c.fileName ?? 'No file'}</span>
                      {record.canEdit && (
                        <UploadPdf
                          replace={Boolean(c.filePath)}
                          onUploaded={(filePath, fileName) => {
                            form.setFieldValue(['certificate', 'filePath'], filePath);
                            form.setFieldValue(['certificate', 'fileName'], fileName);
                          }}
                        />
                      )}
                      {c.filePath && c.filePath === savedPath && (
                        <Button
                          disabled={false}
                          icon={<DownloadOutlined />}
                          aria-label="Download"
                          onClick={() =>
                            apiDownload(api.getDownloadMovieCertificateUrl(id))
                              .then((b) => saveBlob(b, c.fileName || 'certificate.pdf'))
                              .catch((e: unknown) => void message.error(describeError(e)))
                          }
                        />
                      )}
                      {record.canEdit && c.filePath && (
                        <Button
                          icon={<DeleteOutlined />}
                          aria-label="Remove"
                          onClick={() => {
                            form.setFieldValue('certificate', NO_CERTIFICATE);
                            markUnsaved();
                          }}
                        >
                          Remove (then save)
                        </Button>
                      )}
                    </Space>
                  </Form.Item>
                </Col>
              </Row>
            );
          }}
        </Form.Item>
      )}
    </MovieTabForm>
  );
}
