import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AxiosInstance } from 'axios';
import type { NocoBaseClient } from '../client';
import { CollectionsApi } from '../client/collections';
import type { CollectionDef, FieldDef } from '../types/spec';
import { ensureAllCollections, readCollectionDefinitions } from './collection-deployer';
import { postVerify } from './post-verify';

const silent = () => {};
const title: FieldDef = { name: 'title', interface: 'input', title: 'Title' };

function fixture(existing: string[], applyError?: Error, readError?: Error) {
  const writes: { url: string; body: Record<string, unknown> }[] = [];
  const http = {
    async get(url: string) {
      if (url.endsWith('collections:list')) {
        if (readError) throw readError;
        return { data: { data: existing.map(name => ({ name })) } };
      }
      if (url.endsWith('fields:list')) return { data: { data: [] } };
      throw new Error('unexpected GET: ' + url);
    },
    async post(url: string, body: Record<string, unknown>) {
      writes.push({ url, body });
      if (url.endsWith('collections:apply') && applyError) throw applyError;
      return { data: { data: {} } };
    },
  } as unknown as AxiosInstance;
  const baseUrl = 'http://example.invalid';
  const nb = { http, baseUrl, collections: new CollectionsApi(http, baseUrl) } as NocoBaseClient;
  return { nb, writes };
}

test('name-only reference to existing collection never writes metadata', async () => {
  const { nb, writes } = fixture(['publications']);
  const dir = mkdtempSync(join(tmpdir(), 'collection-reference-'));
  try {
    writeFileSync(join(dir, 'publications.yaml'), 'name: publications\n');
    await ensureAllCollections(nb, readCollectionDefinitions(dir), silent);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(writes, []);
});

test('missing reference is not silently created', async () => {
  const { nb, writes } = fixture([]);
  const logs: string[] = [];
  await ensureAllCollections(nb, { publications: { fields: [] } }, m => logs.push(m));
  assert.deepEqual(writes, []);
  assert.match(logs.join('\n'), /referenc.*publications.*not found/i);
});

test('explicit read-only reference skips apply and relation field repair', async () => {
  const { nb, writes } = fixture(['publications', 'authors']);
  const def = {
    referenceOnly: true,
    title: 'Publications',
    fields: [{ name: 'author', interface: 'm2o', target: 'authors', title: 'Author' }],
  } satisfies CollectionDef;
  await ensureAllCollections(nb, { publications: def }, silent);
  assert.deepEqual(writes, []);
});

test('existing managed collections receive declared fields, not creation defaults', async () => {
  const { nb, writes } = fixture(['publications']);
  await ensureAllCollections(nb, { publications: { title: 'Publications', fields: [title] } }, silent);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].body, { name: 'publications', title: 'Publications', fields: [title] });
});

test('managed update includes deliberately declared template and title field', async () => {
  const { nb, writes } = fixture(['publications']);
  await ensureAllCollections(nb, {
    publications: { title: 'Publications', template: 'tree', titleField: 'title', fields: [title] },
  }, silent);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].body, {
    name: 'publications', title: 'Publications', titleField: 'title', template: 'tree', fields: [title],
  });
});

test('new managed collections retain creation defaults but do not force sortable', async () => {
  const { nb, writes } = fixture([]);
  await ensureAllCollections(nb, { publications: { title: 'Publications', fields: [title] } }, silent);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].body, {
    name: 'publications', title: 'Publications', fields: [title], autoGenId: true,
    createdAt: true, updatedAt: true, createdBy: true, updatedBy: true,
    filterTargetKey: 'id', titleField: 'title',
  });
});

test('legacy create fallback does not force sortable either', async () => {
  const { nb, writes } = fixture([], new Error('404'));
  await ensureAllCollections(nb, { publications: { title: 'Publications', fields: [title] } }, silent);
  const create = writes.find(w => w.url.endsWith('collections:create'));
  assert.ok(create);
  assert.equal(create.body.name, 'publications');
  assert.equal(create.body.autoGenId, true);
  assert.equal('sortable' in create.body, false);
});

test('legacy update fallback preserves an inferred title field on existing collections', async () => {
  const { nb, writes } = fixture(['publications'], new Error('404'));
  await ensureAllCollections(nb, { publications: { title: 'Publications', fields: [title] } }, silent);
  assert.equal(writes.some(w => w.url.includes('collections:update')), false);
  assert.equal(writes.some(w => w.url.endsWith('/fields:create')), true);
});

test('failed metadata lookup is not treated as permission to create or update', async () => {
  const { nb, writes } = fixture([], undefined, new Error('network error'));
  await ensureAllCollections(nb, { publications: { title: 'Publications', fields: [title] } }, silent);
  assert.deepEqual(writes, []);
});


test('failed metadata lookup never reaches relation repair', async () => {
  const { nb, writes } = fixture([], undefined, new Error('network error'));
  await ensureAllCollections(nb, {
    publications: {
      title: 'Publications',
      fields: [{ name: 'author', interface: 'm2o', target: 'authors', title: 'Author' }],
    },
  }, silent);
  assert.deepEqual(writes, []);
});

test('an intentionally empty managed collection can still be created', async () => {
  const { nb, writes } = fixture([]);
  await ensureAllCollections(nb, {
    publications: { referenceOnly: false, fields: [] },
  }, silent);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].body.title, 'publications');
  assert.equal(writes[0].body.autoGenId, true);
});

test('field-only update does not invent an existing collection title', async () => {
  const { nb, writes } = fixture(['publications']);
  await ensureAllCollections(nb, { publications: { fields: [title] } }, silent);
  assert.deepEqual(writes[0].body, { name: 'publications', fields: [title] });
});


test('legacy structure name-only reference also supports post-verification', async () => {
  const { nb, writes } = fixture(['publications']);
  const result = await postVerify(nb, {
    module: 'test',
    collections: { publications: {} as CollectionDef },
    pages: [{ page: 'Publications', coll: 'publications', blocks: [{ key: 'table', type: 'table' }] }],
  }, {}, { pages: {} }, [], () => '');
  assert.deepEqual(result.errors, []);
  assert.deepEqual(writes, []);
});
