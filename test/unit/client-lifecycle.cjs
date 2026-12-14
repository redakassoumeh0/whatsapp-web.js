'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { test } = require('node:test');
const puppeteer = require('puppeteer');
const { Client, Message } = require('../..');

test('native login signals pairing and remains pending beyond the socket probe deadline', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const client = new Client({ pairingTimeoutMs: 180000 });
    let options;
    let release;
    const nativeReady = new Promise((resolve) => { release = resolve; });
    const stages = [];
    client.on('lifecycle', (stage) => stages.push(stage));
    client.pupPage = {
        url: () => 'https://web.whatsapp.com/login/',
        async waitForFunction(predicate, waitOptions) {
            options = waitOptions;
            if (typeof predicate === 'string') {
                await Promise.race([
                    nativeReady,
                    new Promise((_, reject) => setTimeout(() => reject(Error('probe timeout')), options.timeout)),
                ]);
                return { dispose: async () => {} };
            }
            return { jsonValue: async () => ({ need: false }), dispose: async () => {} };
        },
        async exposeFunction() {},
        async evaluate() {},
    };
    let finished = false;
    const pending = client.inject().then(() => { finished = true; });
    t.mock.timers.tick(31_000);
    await nextTurn();
    assert.equal(finished, false);
    assert.equal(stages[0], 'authentication-required');
    assert.equal(options.polling, 200);
    assert.equal(options.timeout, 180000);
    release();
    await pending;
    assert.equal(finished, true);
});

test('navigation failures go to the lifecycle owner without an unhandled rejection', async () => {
    const client = new Client();
    const page = new EventEmitter();
    page.evaluate = async () => false;
    client.pupPage = page;
    client.inject = async () => { throw 'auth timeout'; };
    const expected = new Promise((resolve) => client.once('lifecycle_error', resolve));
    client._registerFramenavigatedHandler();
    page.emit('framenavigated', { parentFrame: () => null, url: () => 'https://web.whatsapp.com/' });
    const error = await expected;
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'auth timeout');
    await client.destroy();
    assert.equal(page.listenerCount('framenavigated'), 0);
});

test('duplicate initialization shares one launch and shutdown closes a browser arriving late', async (t) => {
    const client = new Client();
    let release;
    let launches = 0;
    let closes = 0;
    t.mock.method(puppeteer, 'launch', () => {
        launches++;
        return new Promise((resolve) => { release = resolve; });
    });
    const pending = client.initialize();
    assert.equal(pending, client.initialize());
    await nextTurn();
    const destroyed = client.destroy();
    assert.equal(destroyed, client.destroy());
    await destroyed;
    release({ close: async () => { closes++; } });
    await pending;
    assert.equal(launches, 1);
    assert.equal(closes, 1);
});

test('destroying an attached client closes only its page and disconnects', async () => {
    const client = new Client();
    const actions = [];
    const page = new EventEmitter();
    page.isClosed = () => false;
    page.close = async () => actions.push('page');
    client.pupPage = page;
    client.pupBrowser = {
        isConnected: () => true, close: async () => actions.push('browser'),
        disconnect: () => actions.push('connection'),
    };
    await client.destroy();
    assert.deepEqual(actions, ['page', 'connection']);
});

function media() {
    let disposed = 0;
    let reads = 0;
    const data = Buffer.from('synthetic media');
    const handle = {
        async evaluate(_fn, start, end) {
            if (end === undefined) return { blobSize: data.length, filesize: data.length };
            reads++;
            return data.subarray(start, end).toString('base64');
        },
        async dispose() { disposed++; },
    };
    const message = Object.create(Message.prototype);
    message.client = { pupPage: { evaluateHandle: async () => handle } };
    message.hasMedia = true;
    message.id = { _serialized: 'fixture' };
    return { message, data, state: () => ({ disposed, reads }) };
}

test('media stream serves bounded decoded chunks and releases its handle', async () => {
    const { message, data, state } = media();
    const { stream } = await message.downloadMediaStream({ chunkSize: 4 });
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), data);
    assert.deepEqual(state(), { disposed: 1, reads: 4 });
    await assert.rejects(message.downloadMediaStream({ chunkSize: 0 }), RangeError);
});

test('cancelling a stream before any read releases the browser handle', async () => {
    const { message, state } = media();
    const controller = new AbortController();
    const { stream } = await message.downloadMediaStream({ signal: controller.signal });
    const closed = new Promise((resolve) => stream.once('close', resolve));
    stream.on('error', (error) => assert.equal(error.name, 'AbortError'));
    controller.abort();
    await closed;
    assert.deepEqual(state(), { disposed: 1, reads: 0 });
});

test('aborting during provider acquisition waits for the handle and then disposes it', async () => {
    const { message, state } = media();
    const controller = new AbortController();
    const acquire = message.client.pupPage.evaluateHandle;
    let release;
    message.client.pupPage.evaluateHandle = () => new Promise((resolve) => { release = resolve; });
    const pending = message.downloadMediaStream({ signal: controller.signal });
    controller.abort();
    assert.deepEqual(state(), { disposed: 0, reads: 0 });
    release(await acquire());
    await assert.rejects(pending, { name: 'AbortError' });
    assert.deepEqual(state(), { disposed: 1, reads: 0 });
});

test('a client can be explicitly initialized again after pending shutdown', async (t) => {
    const client = new Client();
    let launches = 0;
    let closes = 0;
    const releases = [];
    t.mock.method(puppeteer, 'launch', () => {
        launches++;
        return new Promise((resolve) => releases.push(resolve));
    });
    const initial = client.initialize();
    await nextTurn();
    await client.destroy();
    const restarted = client.initialize();
    assert.equal(launches, 1);
    releases[0]({ close: async () => { closes++; } });
    await initial;
    await nextTurn();
    assert.equal(launches, 2);
    await client.destroy();
    releases[1]({ close: async () => { closes++; } });
    await restarted;
    assert.equal(closes, 2);
});

test('navigation must reinject when browser globals exist but readiness was interrupted', async () => {
    const client = new Client();
    const page = new EventEmitter();
    page.evaluate = async () => true;
    client.pupPage = page;
    let injections = 0;
    client.inject = async () => { injections++; };
    client._registerFramenavigatedHandler();
    const frame = { parentFrame: () => null, url: () => 'https://web.whatsapp.com/' };
    page.emit('framenavigated', frame);
    await client._navigationTask;
    assert.equal(injections, 1);
    client._hasEmittedReady = true;
    page.emit('framenavigated', frame);
    await client._navigationTask;
    assert.equal(injections, 1);
    await client.destroy();
});
