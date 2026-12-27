'use strict';

const test = require('node:test');
const assert = require('node:assert');

const element = () => {
  const node = {
    className: '',
    textContent: '',
    hidden: false,
    disabled: false,
    value: '',
    style: {},
    children: [],
    attributes: {},
    classList: { toggle() {}, add() {} },
    append(...nodes) {
      this.children.push(...nodes);
    },
    addEventListener() {},
    attachShadow() {
      return element();
    },
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
    removeAttribute(name) {
      delete this.attributes[name];
    },
    remove() {
      this.removed = true;
    },
    querySelector(selector) {
      if (!this.queries) this.queries = {};
      if (!this.queries[selector]) this.queries[selector] = element();

      return this.queries[selector];
    },
  };

  return node;
};

const hosts = [];

globalThis.document = {
  getElementById: () => null,
  createElement: () => {
    const node = element();

    hosts.push(node);

    return node;
  },
  body: { append() {} },
  documentElement: { append() {} },
};

globalThis.chrome = {
  runtime: {
    getManifest: () => ({ name: 'SharePoint Loader', version: '0.6.0' }),
    sendMessage() {},
  },
  storage: {
    sync: {
      get: async () => ({}),
      set: async () => {},
    },
    onChanged: {
      addListener() {},
      removeListener() {
        throw new Error('Extension context invalidated.');
      },
    },
  },
};

require('../src/settings.js');
require('../src/panel.js');
const { panel } = globalThis.SPL;

const context = {
  origin: 'https://contoso.sharepoint.com',
  webUrl: '/sites/team',
  listUrl: '/sites/team/Docs',
  folderUrl: '/sites/team/Docs',
  viewId: 'view-guid',
};

test('destroy finishes cleanup when removeListener throws', () => {
  hosts.length = 0;

  const mounted = panel.mount(context);
  const host = hosts.find((node) => node.id === panel.HOST_ID);

  assert.ok(host);

  assert.doesNotThrow(() => mounted.destroy());
  assert.strictEqual(host.removed, true);
});
