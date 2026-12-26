// Company record (mockups Company1/2): main details, then GST / Contacts / Documents tabs, each
// saved on its own (one transaction per tab on the server) with the shared rowVersion.
import { useCallback } from 'react';
import { useNavigate, useParams } from 'react-router';
import { App as AntApp, Button, Form, Upload } from 'antd';
import { DownloadOutlined, UploadOutlined } from '@ant-design/icons';
import type { FormInstance } from 'antd';
import type { RecordTab } from './RecordShell';
import * as api from '../api/generated/backoffice';
import type {
  CompanyContactsInputItemsItem,
  CompanyDocumentsInputItemsItem,
  CompanyGstInputItemsItem,
} from '../api/generated/backoffice';
import { apiDownload } from '../api/http';
import { describeError } from '../api/errors';
import { cleanFileName } from '../lib/fileName';
import { saveBlob } from '../lib/saveBlob';
import { enumOptions } from '../lib/labels';
import { useUploadTracker } from '../lib/GuardedForm';
import type { FieldDef } from '../masters/fields';
import { COMPANIES, refs } from '../masters/resources';
import { TabListEditor } from '../masters/TabListEditor';
import type { TabData } from '../masters/TabListEditor';
import { useRecord } from '../masters/useRecord';
import { RecordShell, RecordTabs } from './RecordShell';

const GST_FIELDS: FieldDef[] = [
  { name: 'stateId', label: 'State', kind: 'ref', ref: refs.state, required: true, span: 4 },
  { name: 'gstin', label: 'GSTIN', kind: 'text', required: true, span: 5 },
  {
    name: 'registrationType',
    label: 'Registration',
    kind: 'select',
    required: true,
    options: enumOptions(api.CompanyGstInputItemsItemRegistrationType),
    span: 4,
  },
  { name: 'registeredOn', label: 'Registered on', kind: 'date', span: 4 },
  { name: 'isActive', label: 'Active', kind: 'switch', span: 2, defaultValue: true },
  // The server marks the only active GSTIN of a state by itself.
  { name: 'isMain', label: 'Main', kind: 'switch', span: 2, defaultValue: false },
];

const CONTACT_FIELDS: FieldDef[] = [
  { name: 'name', label: 'Name', kind: 'text', required: true, span: 4 },
  { name: 'designation', label: 'Designation', kind: 'text', span: 4 },
  { name: 'email', label: 'Email', kind: 'text', span: 4 },
  { name: 'phone', label: 'Phone', kind: 'text', span: 3 },
  { name: 'mobile', label: 'Mobile', kind: 'text', span: 3 },
  { name: 'isPrimary', label: 'Primary', kind: 'switch', span: 2, defaultValue: false },
];

const DOCUMENT_FIELDS: FieldDef[] = [
  {
    name: 'documentType',
    label: 'Type',
    kind: 'select',
    required: true,
    options: enumOptions(api.CompanyDocumentsInputItemsItemDocumentType),
    span: 4,
  },
  { name: 'fileName', label: 'File', kind: 'text', required: true, span: 6 },
  { name: 'expiresOn', label: 'Expires on', kind: 'date', span: 4 },
  { name: 'isActive', label: 'Active', kind: 'switch', span: 2, defaultValue: true },
];

type Doc = CompanyDocumentsInputItemsItem & { id?: number };

/** Upload a PDF into a document row: sets the row's filePath and (if blank) its fileName. */
function DocumentFile({ form, index, companyId }: { form: FormInstance; index: number; companyId: number }) {
  const { message } = AntApp.useApp();
  const track = useUploadTracker();
  return (
    <Form.Item noStyle shouldUpdate>
      {() => {
        const doc = form.getFieldValue(['items', index]) as Doc | undefined;
        return (
          <>
            <Upload
              accept="application/pdf"
              showUploadList={false}
              customRequest={({ file, onSuccess, onError }) => {
                const upload = api
                  .postApiAdminUploadsEntity('company-document', { file: file as Blob })
                  .then((res) => {
                    const body = res.data as { paths: { document?: string } };
                    form.setFieldValue(['items', index, 'filePath'], body.paths.document);
                    if (!form.getFieldValue(['items', index, 'fileName']))
                      form.setFieldValue(
                        ['items', index, 'fileName'],
                        cleanFileName((file as File).name, 'document.pdf'),
                      );
                    form.setFieldValue(['items', index, 'id'], undefined);
                    onSuccess?.(body);
                  })
                  .catch((e: unknown) => {
                    void message.error(describeError(e));
                    onError?.(e as Error);
                  });
                track(upload);
              }}
            >
              <Button icon={<UploadOutlined />}>{doc?.filePath ? 'Replace' : 'Upload PDF'}</Button>
            </Upload>
            {/* no path = this reader may not open the file (N8) */}
            {doc?.id && doc.filePath && (
              <Button
                disabled={false}
                icon={<DownloadOutlined />}
                aria-label="Download"
                onClick={() =>
                  apiDownload(api.getDownloadCompanyDocumentUrl(companyId, doc.id!))
                    .then((b) => saveBlob(b, doc.fileName || 'document.pdf'))
                    .catch((e: unknown) => void message.error(describeError(e)))
                }
              />
            )}
            <Form.Item
              name={['items', index, 'filePath']}
              // not hidden or unstyled: its errors ("Upload the PDF") must be seen (N1)
              style={{ margin: 0 }}
              rules={[{ required: true, message: 'Upload the PDF' }]}
            >
              <input type="hidden" />
            </Form.Item>
          </>
        );
      }}
    </Form.Item>
  );
}

export function CompanyPage() {
  const { id: idParam } = useParams();
  const id = idParam && idParam !== 'new' ? Number(idParam) : null;
  const navigate = useNavigate();
  const [form] = Form.useForm();
  const rec = useRecord(COMPANIES, id, form);

  const loadGst = useCallback(
    async () => (await api.getCompanyGst(id!)).data as TabData<CompanyGstInputItemsItem>,
    [id],
  );
  const loadContacts = useCallback(
    async () => (await api.getCompanyContacts(id!)).data as TabData<CompanyContactsInputItemsItem>,
    [id],
  );
  const loadDocs = useCallback(async () => (await api.getCompanyDocuments(id!)).data as TabData<Doc>, [id]);

  const row = rec.row;
  const tabs: RecordTab[] =
    id === null || !row
      ? []
      : [
          {
            key: 'gst',
            label: 'GST',
            children: (
              <TabListEditor<CompanyGstInputItemsItem>
                load={loadGst}
                save={async (body) =>
                  (await api.replaceCompanyGst(id, body)).data as TabData<CompanyGstInputItemsItem>
                }
                record={rec.link}
                fields={GST_FIELDS}
                newItem={() => ({ isActive: true, isMain: false, registrationType: 'REGULAR' })}
                max={40}
                addLabel="Add GST registration"
              />
            ),
          },
          {
            key: 'contacts',
            label: 'Contacts',
            children: (
              <TabListEditor<CompanyContactsInputItemsItem>
                load={loadContacts}
                save={async (body) =>
                  (await api.replaceCompanyContacts(id, body)).data as TabData<CompanyContactsInputItemsItem>
                }
                record={rec.link}
                fields={CONTACT_FIELDS}
                newItem={() => ({ isPrimary: false })}
                max={20}
                addLabel="Add contact"
              />
            ),
          },
          {
            key: 'documents',
            label: 'Documents',
            children: (
              <TabListEditor<Doc>
                load={loadDocs}
                save={async (body) => (await api.replaceCompanyDocuments(id, body)).data as TabData<Doc>}
                record={rec.link}
                fields={DOCUMENT_FIELDS}
                newItem={() => ({ isActive: true, documentType: 'OTHER' })}
                max={30}
                addLabel="Add document"
                toItems={(items) =>
                  items.map((i) => ({
                    documentType: i.documentType as Doc['documentType'],
                    filePath: String(i.filePath ?? ''),
                    fileName: String(i.fileName ?? ''),
                    expiresOn: (i.expiresOn as string | undefined) || null,
                    isActive: i.isActive !== false,
                  }))
                }
                rowExtra={(index, f) => <DocumentFile form={f} index={index} companyId={id} />}
              />
            ),
          },
        ];

  return (
    <RecordShell
      title={id === null ? 'New company' : String(row?.name ?? 'Company')}
      isActive={row?.isActive}
      loading={rec.loading}
      loadError={rec.loadError}
      stale={rec.stale}
      onReload={() => void rec.reload()}
      onBack={() => void navigate('/masters/companies')}
    >
      <RecordTabs
        main={{ key: 'main', label: 'Company', children: rec.mainForm() }}
        tabs={tabs}
        generation={rec.generation}
      />
    </RecordShell>
  );
}
