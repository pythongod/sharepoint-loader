'use strict';

const test = require('node:test');
const assert = require('node:assert');

require('../src/rows.js');
require('../src/api.js');
require('../src/crawl.js');
const { api, crawl } = globalThis.SPL;

const jsonResponse = (body, init = {}) => ({
  ok: init.status === undefined || (init.status >= 200 && init.status < 300),
  status: init.status || 200,
  headers: { get: () => null },
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const digest = jsonResponse({ FormDigestValue: 'digest-1', FormDigestTimeoutSeconds: 1800 });

const titleSorted = [
  { ID: '4', Title: 'A' },
  { ID: '1', Title: 'B' },
  { ID: '3', Title: 'C' },
  { ID: '2', Title: 'D' },
];

const idSorted = [
  { ID: '1', Title: 'B' },
  { ID: '2', Title: 'D' },
  { ID: '3', Title: 'C' },
  { ID: '4', Title: 'A' },
];

// A tenant that omits NextHref. Last-ID paging is honoured only when asked;
// otherwise a continuation request repeats the first page, which is the
// exact-multiple non-ID-sorted hang the fallback used to cause.
const tenant = ({ items, pageSize, honorLastId }) => {
  let fetches = 0;

  const fetch = async (url, init) => {
    fetches += 1;

    if (fetches > 12) throw new Error('paging hung');

    if (String(url).endsWith('/_api/contextinfo')) return digest;

    const paging = init && init.body ? JSON.parse(init.body).parameters.Paging : null;
    let rows = items.slice();

    if (paging) {
      const match = /(?:^|&)p_ID=([^&]*)/.exec(paging);
      const after = match ? Number(match[1]) : NaN;

      rows = honorLastId && Number.isFinite(after)
        ? rows.filter((row) => Number(row.ID) > after)
        : items.slice(0, pageSize);
    }

    return jsonResponse({ Row: rows.slice(0, pageSize) });
  };

  const client = api.create({
    fetch,
    origin: 'https://contoso.sharepoint.com',
    webUrl: '/sites/team',
    listUrl: '/sites/team/Docs',
    sleep: async () => {},
  });

  return {
    fetches: () => fetches,
    listPage: ({ folderUrl, paging }) => client.listPage({ folderUrl, paging, pageSize }),
  };
};

const collect = () => {
  const rows = [];

  return { rows, onPage: (pageRows) => rows.push(...pageRows) };
};

test('stops cleanly on an exact-multiple non-ID-sorted view with no NextHref', async () => {
  const apiClient = tenant({ items: titleSorted, pageSize: 2, honorLastId: false });
  const sink = collect();

  const result = await crawl.run({
    api: apiClient,
    rootFolder: '/sites/team/Docs',
    onPage: sink.onPage,
  });

  const ids = sink.rows.map((row) => row.ID);

  assert.ok(apiClient.fetches() <= 4);
  assert.strictEqual(result.found, ids.length);
  assert.deepStrictEqual(ids, [...new Set(ids)]);
  assert.ok(result.found <= titleSorted.length);
});

test('still pages an ID-sorted exact multiple when NextHref is omitted', async () => {
  const apiClient = tenant({ items: idSorted, pageSize: 2, honorLastId: true });
  const sink = collect();

  const result = await crawl.run({
    api: apiClient,
    rootFolder: '/sites/team/Docs',
    onPage: sink.onPage,
  });

  assert.strictEqual(result.found, 4);
  assert.deepStrictEqual(
    sink.rows.map((row) => row.ID),
    ['1', '2', '3', '4']
  );
});
