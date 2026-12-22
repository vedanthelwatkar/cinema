// Censor certificate tab (scope v2 G9): number, issue date and the PDF, saved with the movie's
// rowVersion. The PDF is a private upload (entity movie-certificate); download goes through the
// authenticated endpoint. Clearing the file and saving removes the certificate. Every rule is the
// server's; 400 details land on the fields.
import { DeleteOutlined, DownloadOutlined, UploadOutlined } from '@ant-design/icons';
import { App as AntApp, Button, Col, Form, Input, Row, Space, Upload } from 'antd';
import { useCallback } from 'react';
import * as api from '../api/generated/backoffice';
import type { MovieCertificate } from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { apiDownload } from '../api/http';
import { saveBlob } from '../lib/saveBlob';
import { MovieTabForm } from './MovieTabForm';

interface CertForm {
  certificate: { certificateNumber?: string; issuedOn?: string | null; filePath?: string; fileName?: string };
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

const toForm = (d: MovieCertificate): CertForm & { rowVersion: string } => ({
  rowVersion: d.rowVersion,
  certificate: d.certificate ?? {},
});

interface Props {
  id: number;
  rowVersion: string;
  onSaved: (rowVersion: string) => void;
}

export function CertificateTab({ id, rowVersion, onSaved }: Props) {
  const { message } = AntApp.useApp();
  const load = useCallback(
    async () => toForm((await api.getMovieCertificate(id)).data as MovieCertificate),
    [id],
  );
  return (
    <MovieTabForm<CertForm>
      load={load}
      save={async (v, rv) =>
        toForm((await api.replaceMovieCertificate(id, toCertificateBody(v, rv))).data as MovieCertificate)
      }
      rowVersion={rowVersion}
      onSaved={onSaved}
    >
      {(form) => (
        <Form.Item noStyle shouldUpdate>
          {() => {
            const c = (form.getFieldValue('certificate') ?? {}) as CertForm['certificate'];
            const saved = Boolean(c.filePath) && !form.isFieldTouched(['certificate', 'filePath']);
            return (
              <Row gutter={16}>
                <Col span={8}>
                  <Form.Item
                    name={['certificate', 'certificateNumber']}
                    label="Certificate number"
                    rules={[{ required: Boolean(c.filePath), message: 'Certificate number is required' }]}
                    help={
                      !c.filePath && c.certificateNumber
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
                      <Upload
                        accept="application/pdf"
                        showUploadList={false}
                        customRequest={({ file, onSuccess, onError }) => {
                          api
                            .postApiAdminUploadsEntity('movie-certificate', { file: file as Blob })
                            .then((res) => {
                              const body = res.data as { paths: { document?: string } };
                              form.setFieldValue(['certificate', 'filePath'], body.paths.document);
                              form.setFieldValue(
                                ['certificate', 'fileName'],
                                cleanFileName((file as File).name),
                              );
                              onSuccess?.(body);
                            })
                            .catch((e: unknown) => {
                              void message.error(describeError(e));
                              onError?.(e as Error);
                            });
                        }}
                      >
                        <Button icon={<UploadOutlined />}>{c.filePath ? 'Replace' : 'Upload PDF'}</Button>
                      </Upload>
                      {saved && (
                        <Button
                          icon={<DownloadOutlined />}
                          aria-label="Download"
                          onClick={() =>
                            apiDownload(api.getDownloadMovieCertificateUrl(id))
                              .then((b) => saveBlob(b, c.fileName || 'certificate.pdf'))
                              .catch((e: unknown) => void message.error(describeError(e)))
                          }
                        />
                      )}
                      {c.filePath && (
                        <Button
                          icon={<DeleteOutlined />}
                          aria-label="Remove"
                          onClick={() => form.setFieldValue('certificate', {})}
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
