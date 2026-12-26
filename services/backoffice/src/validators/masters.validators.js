'use strict';
// Master sub-resources: film-territory states and the company tabs (A68: schemas live in
// validators/, not in route files). The master CRUD schemas come from the configs (defineMaster).
const Joi = require('joi');
const { GST_REGISTRATION_TYPES, COMPANY_DOCUMENT_TYPES } = require('@cbp/common/constants');
const india = require('@cbp/common/india');
const f = require('../masters/fields');

const filmTerritoryStates = {
  params: { id: f.id().required() },
  body: {
    rowVersion: f.rowVersion(),
    stateIds: Joi.array().items(f.id()).max(100).unique().required(),
  },
};

const tab = (item, max, unique) => ({
  params: { id: f.id().required() },
  body: {
    rowVersion: f.rowVersion(),
    items: Joi.array()
      .items(Joi.object(item))
      .max(max)
      .unique((a, b) => unique.some((k) => a[k] === b[k]))
      .required(),
  },
});

/** Company tabs (PUT /companies/:id/<tab>): each replaces its rows in one transaction. */
const companyTabs = {
  gst: tab(
    {
      stateId: f.id().required(),
      gstin: Joi.string().trim().uppercase().pattern(india.GSTIN, 'GSTIN').required(),
      registrationType: Joi.string()
        .valid(...Object.values(GST_REGISTRATION_TYPES))
        .required(),
      registeredOn: f.isoDate().allow(null),
      isActive: Joi.boolean().default(true),
      isMain: Joi.boolean().default(false),
    },
    40,
    ['gstin'],
  ),
  contacts: tab(
    {
      name: f.name(150).required(),
      designation: f.text(100).allow(null),
      email: f.email().allow(null),
      phone: f.phone().allow(null),
      mobile: f.phone().allow(null),
      isPrimary: Joi.boolean().default(false),
    },
    20,
    [],
  ),
  documents: tab(
    {
      documentType: Joi.string()
        .valid(...Object.values(COMPANY_DOCUMENT_TYPES))
        .required(),
      filePath: Joi.string().max(200).required(),
      fileName: f.name(150).required(), // visible characters only: U+202E would spoof it (A3.7)
      expiresOn: f.isoDate().allow(null),
      isActive: Joi.boolean().default(true),
    },
    30,
    ['filePath'],
  ),
};
const documentDownload = { params: { id: f.id().required(), documentId: f.id().required() } };
const seatCategoryIcon = { params: { id: f.id().required() } };

module.exports = { filmTerritoryStates, companyTabs, documentDownload, seatCategoryIcon };
