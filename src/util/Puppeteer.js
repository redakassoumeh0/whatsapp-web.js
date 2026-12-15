const { TargetCloseError } = require('puppeteer');
const { randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const { pageBindingInitString, CDP_BINDING_PREFIX } = createRequire(
    require.resolve('puppeteer'),
)('puppeteer-core/internal/cdp/utils.js');

const registrations = new WeakMap();

function registrationMethod(error) {
    const method = /^Protocol error \(([^)]+)\)/.exec(error?.message)?.[1];
    return [
        'Page.addScriptToEvaluateOnNewDocument',
        'Runtime.addBinding',
        'Runtime.callFunctionOn',
        'Runtime.evaluate',
    ].includes(method)
        ? method
        : undefined;
}

const registrationQueues = new WeakMap();

async function exposeOnPage(page, name, callback, report) {
    const restore = new Map();
    const methods = ['addPreloadScript', 'addExposedFunctionBinding'];
    const protect = (frame) => {
        if (
            frame === page.mainFrame() ||
            restore.has(frame) ||
            !methods.every((method) => typeof frame[method] === 'function')
        )
            return;
        restore.set(
            frame,
            methods.map((method) =>
                Object.getOwnPropertyDescriptor(frame, method),
            ),
        );
        for (const method of methods) {
            const original = frame[method];
            frame[method] = async function (...args) {
                const session = frame.client;
                const mainSession = page.mainFrame().client;
                try {
                    return await original.apply(this, args);
                } catch (error) {
                    // Registration subset of puppeteer/puppeteer#15300 for 24.38.0.
                    if (
                        !(error instanceof TargetCloseError) ||
                        !session ||
                        session === mainSession ||
                        !session.detached
                    )
                        throw error;
                    report('child-session-lost', error);
                }
            };
        }
    };

    try {
        if (page.frames && page.on) {
            page.on('frameattached', protect);
            for (const frame of page.frames()) protect(frame);
        }
        await page.exposeFunction(name, callback);
    } finally {
        page.off?.('frameattached', protect);
        for (const [frame, descriptors] of restore) {
            methods.forEach((method, index) => {
                const descriptor = descriptors[index];
                if (descriptor)
                    Object.defineProperty(frame, method, descriptor);
                else delete frame[method];
            });
        }
    }
}

function interrupted(error) {
    return (
        error instanceof TargetCloseError ||
        /execution context was destroyed|cannot find context with specified id|detached frame/i.test(
            error?.message,
        )
    );
}

/**
 * A Puppeteer registration is page-wide. Its callback and alias are active only
 * in the document that verified the binding. Puppeteer 24.38 reserves a name
 * before the protocol operations finish and cannot remove a partial registration.
 */
function exposeFunctionIfAbsent(page, name, fn, document, report) {
    const previous = registrationQueues.get(page) ?? Promise.resolve();
    const result = previous.then(() =>
        register(page, name, fn, document, report),
    );
    registrationQueues.set(
        page,
        result.catch(() => {}),
    );
    return result;
}

async function register(page, name, fn, document, report) {
    if (!document.current()) return;
    let bindings = registrations.get(page);
    if (!bindings) {
        bindings = new Map();
        registrations.set(page, bindings);
    }
    let binding = bindings.get(name);
    if (
        binding?.failed &&
        interrupted(binding.failed) &&
        !binding.replacement &&
        binding.generation !== document.generation
    ) {
        binding = null;
    }
    if (!binding) {
        const wireName = '_wwjsBinding_' + randomUUID().replace(/-/g, '');
        const entry = {
            wireName,
            generation: document.generation,
            replacement: bindings.has(name),
        };
        bindings.set(name, entry);
        entry.registration = exposeOnPage(
            page,
            wireName,
            (generation, ...args) => {
                if (
                    !entry.document ||
                    generation !== entry.document.generation ||
                    !entry.document.current()
                )
                    return;
                if (args.length === 0) return wireName;
                return entry.fn(...args);
            },
            report,
        ).catch((error) => {
            entry.failed = error;
            report('registration-failed', error);
            throw error;
        });
        binding = entry;
    }
    await binding.registration;
    if (!document.current()) return;
    binding.document = document;
    binding.fn = fn;
    try {
        const args = [
            name,
            binding.wireName,
            document.generation,
            page.mainFrame?.().client ? CDP_BINDING_PREFIX : null,
        ];
        let status = await page.evaluate(activateBinding, ...args);
        if (status === 'missing-wrapper' && document.current()) {
            // This document started between Runtime.addBinding and preload registration.
            // Only restore the wrapper when the underlying CDP binding is already present.
            await page.evaluate(
                pageBindingInitString('exposedFun', binding.wireName),
            );
            if (!document.current()) return;
            status = await page.evaluate(activateBinding, ...args);
        }
        if (status !== 'installed' && document.current())
            throw new Error('Binding did not activate in the current document');
    } catch (error) {
        report('activation-failed', error);
        throw error;
    }
}

async function activateBinding(name, wireName, generation, prefix) {
    if (window._wwjsInjectionGeneration !== generation) return 'stale';
    const exposed = window[wireName];
    if (
        exposed === undefined &&
        prefix &&
        typeof window[prefix + wireName] === 'function'
    )
        return 'missing-wrapper';
    if (
        typeof exposed !== 'function' ||
        (await exposed(generation)) !== wireName
    )
        throw new Error('Exposed function did not complete the binding probe');
    if (window._wwjsInjectionGeneration !== generation) return 'stale';
    window[name] = (...args) => exposed(generation, ...args);
    return 'installed';
}

module.exports = { exposeFunctionIfAbsent, registrationMethod };
