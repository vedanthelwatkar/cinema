// Company record (mockups Company1/2): main details, then GST / Contacts / Documents tabs, each
// saved on its own (one transaction per tab on the server) with the shared rowVersion.
import { useCallback, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { App as AntApp, Button, Form, Tabs, Upload } from 'antd';
import { DownloadOutlined, UploadOutlined } from '@ant-design/icons';
import type { FormInstance } from 'antd';
import * as api from '../api/generated/backoffice';
import type {
  CompanyContactsInputItemsItem,
  CompanyDocumentsInputItemsItem,
  CompanyGstInputItemsItem,
} from '../api/generated/backoffice';
import { apiDownload } from '../api/http';
import { describeError } from '../api/errors';
import { FieldsGrid } from '../masters/fields';
import type { FieldDef, Option } from '../masters/fields';
import { COMPANIES, refs } from '../masters/resources';
import { TabListEditor } from '../masters/TabListEditor';
import type { TabData } from '../masters/TabListEditor';
import { useRecord } from '../masters/useRecord';
import { RecordShell } from './RecordShell';

const enumOptions = (o: Record<string, string>): Option[] =>
  Object.values(o).map((v) => ({ value: v, label: v }));

const GST_FIELDS: FieldDef[] = [
  { name: 'stateId', label: 'State', kind: 'ref', ref: refs.state, required: true, span: 5 },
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
  { name: 'isActive', label: 'Active', kind: 'switch', span: 2 },
];

const CONTACT_FIELDS: FieldDef[] = [
  { name: 'name', label: 'Name', kind: 'text', required: true, span: 4 },
  { name: 'designation', label: 'Designation', kind: 'text', span: 4 },
  { name: 'email', label: 'Email', kind: 'text', span: 4 },
  { name: 'phone', label: 'Phone', kind: 'text', span: 3 },
  { name: 'mobile', label: 'Mobile', kind: 'text', span: 3 },
  { name: 'isPrimary', label: 'Primary', kind: 'switch', span: 2 },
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
  { name: 'isActive', label: 'Active', kind: 'switch', span: 2 },
];

type Doc = CompanyDocumentsInputItemsItem & { id?: number };

async function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  // Later, not now: Firefox and Safari abort a download whose URL is revoked straight away.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Upload a PDF into a document row: sets the row's filePath and (if blank) its fileName. */
function DocumentFile({ form, index, companyId }: { form: FormInstance; index: number; companyId: number }) {
  const { message } = AntApp.useApp();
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
                api
                  .postApiAdminUploadsEntity('company-document', { file: file as Blob })
                  .then((res) => {
                    const body = res.data as { paths: { document?: string } };
                    form.setFieldValue(['items', index, 'filePath'], body.paths.document);
                    if (!form.getFieldValue(['items', index, 'fileName']))
                      form.setFieldValue(['items', index, 'fileName'], (file as File).name ?? 'document.pdf');
                    form.setFieldValue(['items', index, 'id'], undefined);
                    onSuccess?.(body);
                  })
                  .catch((e: unknown) => {
                    void message.error(describeError(e));
                    onError?.(e as Error);
                  });
              }}
            >
              <Button icon={<UploadOutlined />}>{doc?.filePath ? 'Replace' : 'Upload PDF'}</Button>
            </Upload>
            {doc?.id && (
              <Button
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
              hidden
              noStyle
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
  const { message } = AntApp.useApp();
  const [form] = Form.useForm();
  const rec = useRecord(COMPANIES, id, form);
  const [stale, setStale] = useState(false);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    const out = await rec.save().finally(() => setSaving(false));
    setStale(out.stale);
    if (out.ok) {
      void message.success('Company saved');
      if (id === null && out.row) void navigate(`/masters/companies/${out.row.id}`, { replace: true });
    } else if (out.error) void message.error(describeError(out.error));
  };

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
  const rv = row?.rowVersion ?? '';
  const main = (
    <Form form={form} layout="vertical" initialValues={{ commSameAsRegistered: true }}>
      <FieldsGrid groups={COMPANIES.groups} />
      <Button type="primary" loading={saving} onClick={() => void save()}>
        Save
      </Button>
    </Form>
  );

  const tabs =
    id === null || !row
      ? [{ key: 'main', label: 'Company', children: main }]
      : [
          { key: 'main', label: 'Company', children: main },
          {
            key: 'gst',
            label: 'GST',
            children: (
              <TabListEditor<CompanyGstInputItemsItem>
                load={loadGst}
                save={async (body) =>
                  (await api.replaceCompanyGst(id, body)).data as TabData<CompanyGstInputItemsItem>
                }
                rowVersion={rv}
                onSaved={rec.bumpRowVersion}
                fields={GST_FIELDS}
                newItem={() => ({ isActive: true, registrationType: 'REGULAR' })}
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
                rowVersion={rv}
                onSaved={rec.bumpRowVersion}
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
                rowVersion={rv}
                onSaved={rec.bumpRowVersion}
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
      stale={stale}
      onReload={() => {
        setStale(false);
        void rec.load();
      }}
      onBack={() => void navigate('/masters/companies')}
    >
      <Tabs items={tabs} destroyOnHidden={false} />
    </RecordShell>
  );
}
