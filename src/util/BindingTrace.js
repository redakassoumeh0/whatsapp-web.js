const { performance } = require('node:perf_hooks');
const { CDPSessionEvent } = require('puppeteer');

function bindingTrace(browser, page, lifecycle) {
    const events = [];
    const start = performance.now();
    const ownedTarget = page.target?.();
    const cleanup = [];
    let sequence = 0;
    let firstFailure;
    let firstClosure;
    let mainSession;
    const record = (kind, detail) => {
        const row = {
            kind,
            sequence: ++sequence,
            elapsedMs: Math.round(performance.now() - start),
            ...lifecycle(),
            pageClosed: page.isClosed?.(),
            browserConnected: browser.isConnected?.(),
            ownedTargetPresent:
                ownedTarget && browser.targets?.().includes(ownedTarget),
            ...detail,
        };
        if (
            [
                'registration-failed',
                'activation-failed',
                'child-session-lost',
            ].includes(kind)
        )
            firstFailure ??= row;
        if (
            [
                'owned-page-closed',
                'owned-target-destroyed',
                'browser-disconnected',
            ].includes(kind)
        )
            firstClosure ??= row;
        events.push(row);
        if (events.length > 48) events.shift();
    };
    const on = (owner, event, callback) => {
        owner.on(event, callback);
        cleanup.push(() => owner.off(event, callback));
    };
    on(page, 'close', () => record('owned-page-closed'));
    on(browser, 'disconnected', () => record('browser-disconnected'));
    on(browser, 'targetdestroyed', (target) => {
        if (target === ownedTarget) record('owned-target-destroyed');
    });
    const sessions = new Map();
    const observe = (frame, main) => {
        const session = frame.client;
        const previous = sessions.get(frame);
        if (previous?.session === session || !session) return;
        previous?.dispose();
        if (previous && !main) record('child-session-replaced');
        const detached = () =>
            record(main ? 'main-session-detached' : 'child-session-detached');
        session.on(CDPSessionEvent.Disconnected, detached);
        sessions.set(frame, {
            session,
            dispose: () => session.off(CDPSessionEvent.Disconnected, detached),
        });
    };
    on(page, 'frameattached', () => record('child-frame-attached'));
    on(page, 'framedetached', (frame) => {
        record('frame-detached');
        sessions.get(frame)?.dispose();
        sessions.delete(frame);
    });
    on(page, 'framenavigated', (frame) => {
        const main = frame === page.mainFrame();
        observe(frame, main);
        if (!main) return record('child-frame-navigated');
        if (mainSession && mainSession !== frame.client)
            record('main-session-replaced');
        mainSession = frame.client;
    });
    if (page.frames) {
        for (const frame of page.frames())
            observe(frame, frame === page.mainFrame());
    }
    record('owned-page-selected');
    return {
        record,
        observeNavigationSession(session) {
            on(session, CDPSessionEvent.Disconnected, () =>
                record('navigation-session-detached'),
            );
            record('navigation-session-attached');
        },
        snapshot() {
            const failure = firstFailure?.sequence;
            const closure = firstClosure?.sequence;
            return {
                firstFailure,
                firstClosure,
                closureOrder:
                    closure === undefined
                        ? 'unobserved'
                        : failure === undefined
                          ? 'no-registration-failure'
                          : closure < failure
                            ? 'before-failure'
                            : 'after-failure',
                events: events.slice(),
            };
        },
        dispose() {
            for (const remove of cleanup.splice(0)) remove();
            for (const entry of sessions.values()) entry.dispose();
            sessions.clear();
        },
    };
}

module.exports = { bindingTrace };
