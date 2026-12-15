const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { TargetCloseError } = require('puppeteer');
const { exposeFunctionIfAbsent } = require('../../src/util/Puppeteer');
const { bindingTrace } = require('../../src/util/BindingTrace');

const preloadMethod = 'Page.addScriptToEvaluateOnNewDocument';
const closed = () =>
    new TargetCloseError(
        'Protocol error (' + preloadMethod + '): Target closed',
    );

function fixture() {
    const installed = new Map();
    let realm = {};
    let generation = 0;
    const requests = [];
    const page = new EventEmitter();
    const records = [];
    page.exposeFunction = async (name, fn) => {
        requests.push(name);
        installed.set(name, fn);
        realm[name] = fn;
    };
    page.evaluate = async (fn, ...args) => {
        const previous = global.window;
        global.window = realm;
        try {
            return await fn(...args);
        } finally {
            global.window = previous;
        }
    };
    function navigate() {
        const id = ++generation;
        realm = {
            ...Object.fromEntries(installed),
            _wwjsInjectionGeneration: id,
        };
        return { generation: id, current: () => generation === id };
    }
    return {
        page,
        requests,
        navigate,
        records,
        call: (...args) => realm.onEvent(...args),
        register: (doc, fn) =>
            exposeFunctionIfAbsent(page, 'onEvent', fn, doc, (kind, error) =>
                records.push([kind, error]),
            ),
    };
}

test('successful registrations are reused and callbacks are fenced to the active document', async () => {
    const { register, requests, navigate, call } = fixture();
    const receive = [];
    const first = navigate();
    await Promise.all([
        register(first, (value) => receive.push(value)),
        register(first, (value) => receive.push(value)),
    ]);
    await call('first');
    const second = navigate();
    await register(first, () => assert.fail('superseded callback'));
    await register(second, (value) => receive.push(value));
    await call('second');
    assert.equal(requests.length, 1);
    assert.deepEqual(receive, ['first', 'second']);
});

test('a newer document can replace a rejected partial registration queued behind the old one', async () => {
    const { page, register, requests, navigate, call, records } = fixture();
    const original = page.exposeFunction;
    let fail;
    const submitted = new Promise((resolve) => {
        fail = resolve;
    });
    let release;
    const gated = new Promise((resolve) => {
        release = resolve;
    });
    page.exposeFunction = async (...args) => {
        await original(...args);
        if (requests.length === 1) {
            fail();
            await gated;
            throw closed();
        }
    };
    const first = register(navigate(), () => assert.fail('partial callback'));
    const rejected = assert.rejects(first, TargetCloseError);
    await submitted;
    const second = register(navigate(), (value) => value + 1);
    release();
    await Promise.all([rejected, second]);
    assert.equal(await call(41), 42);
    assert.equal(requests.length, 2);
    assert.notEqual(requests[0], requests[1]);
    assert.deepEqual(
        records.map(([kind]) => kind),
        ['registration-failed'],
    );
});

test('repeated registration failures stay visible and an existing page name proves nothing', async () => {
    const { page, register, requests, navigate, records } = fixture();
    const original = page.exposeFunction;
    page.exposeFunction = async (...args) => {
        await original(...args);
        throw closed();
    };
    const first = navigate();
    await page.evaluate(() => {
        window.onEvent = () => 'existing name';
    });
    await assert.rejects(
        register(first, () => {}),
        TargetCloseError,
    );
    await assert.rejects(
        register(first, () => {}),
        TargetCloseError,
    );
    await assert.rejects(
        register(navigate(), () => {}),
        TargetCloseError,
    );
    await assert.rejects(
        register(navigate(), () => {}),
        TargetCloseError,
    );
    assert.equal(requests.length, 2);
    assert.deepEqual(
        records.map(([kind]) => kind),
        ['registration-failed', 'registration-failed'],
    );
});

test('a missing callable bridge blocks activation after a fulfilled registration', async () => {
    const { page, register, navigate, records } = fixture();
    page.exposeFunction = async () => {};
    await assert.rejects(
        register(navigate(), () => {}),
        /did not complete the binding probe/,
    );
    assert.deepEqual(
        records.map(([kind]) => kind),
        ['activation-failed'],
    );
});

test('trace preserves the original failure and closure order after frame churn', () => {
    const browser = new EventEmitter();
    const page = new EventEmitter();
    const target = {};
    let isClosed = false;
    browser.targets = () => (isClosed ? [] : [target]);
    browser.isConnected = () => true;
    page.isClosed = () => isClosed;
    page.target = () => target;
    const trace = bindingTrace(browser, page, () => ({
        generation: 5,
        revision: 4,
    }));
    trace.record('registration-failed', {
        operation: 'exposeFunction',
        method: preloadMethod,
    });
    for (let index = 0; index < 60; index++) page.emit('frameattached');
    isClosed = true;
    browser.emit('targetdestroyed', target);
    const result = trace.snapshot();
    assert.equal(result.events.length, 48);
    assert.equal(result.firstFailure.pageClosed, false);
    assert.equal(result.firstFailure.ownedTargetPresent, true);
    assert.equal(result.firstClosure.kind, 'owned-target-destroyed');
    assert.equal(result.closureOrder, 'after-failure');
    trace.dispose();
    assert.equal(page.listenerCount('frameattached'), 0);
    assert.equal(browser.listenerCount('targetdestroyed'), 0);
});
