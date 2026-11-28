/**
 * CLI transport parallelism: different conversations overlap, one conversation
 * stays serial, and the ACP transport keeps its single global lock.
 *
 * No real Cursor process. A turn is held open inside the pool callback; the
 * CLI session object does not spawn until `prompt`, which these tests never
 * call. ACP and replay use an in-process peer.
 */
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { CliSession } from '../lib/cli-runner.js';
import { UnavailablePool } from '../lib/index.js';
import { SessionPool } from '../lib/session-pool.js';
import { cursorCodeTool } from '../lib/tool.js';
import { CursorSession } from '../lib/cursor-session.js';

function deferred() {
    let resolve;
    const promise = new Promise(yes => { resolve = yes; });
    return { promise, resolve };
}

/** Let every already-queued microtask run. A blocked gate stays blocked. */
function settled() {
    return new Promise(resolve => setImmediate(resolve));
}

function acpHandle() {
    const toChild = new PassThrough();
    const fromChild = new PassThrough();
    const stderr = new PassThrough();
    let buffer = '';
    let settledDone = false;
    let resolveDone;
    const done = new Promise(resolve => { resolveDone = resolve; });
    const finish = () => {
        if (settledDone)
            return;
        settledDone = true;
        resolveDone({ exitCode: 0, signal: null });
    };
    const roster = [
        { value: 'default[]', name: 'Auto' },
        { value: 'composer-2.5[fast=true]', name: 'composer-2.5' },
    ];
    const modelOption = () => ({
        id: 'model', name: 'Model', type: 'select', currentValue: 'composer-2.5[fast=true]', options: roster,
    });
    const payload = sessionId => ({
        sessionId,
        modes: { currentModeId: 'agent', availableModes: [{ id: 'agent', name: 'Agent' }] },
        configOptions: [modelOption()],
        models: {
            currentModelId: 'composer-2.5[fast=true]',
            availableModels: roster.map(entry => ({ modelId: entry.value, name: entry.name })),
        },
    });
    const write = message => fromChild.write(`${JSON.stringify(message)}\n`);
    let sessions = 0;
    const handleRequest = request => {
        const { id, method, params } = request;
        if (method === 'initialize')
            return write({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        if (method === 'session/new')
            return write({ jsonrpc: '2.0', id, result: payload(`stub-${++sessions}`) });
        if (method === 'session/load')
            return write({ jsonrpc: '2.0', id, result: payload(params.sessionId) });
        if (method === 'session/set_config_option')
            return write({ jsonrpc: '2.0', id, result: { configOptions: [modelOption()] } });
        if (method === 'session/prompt')
            return write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
        if (method === 'session/set_mode')
            return write({ jsonrpc: '2.0', id, result: {} });
        return write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    };
    toChild.on('data', chunk => {
        buffer += String(chunk);
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            if (line.trim() === '')
                continue;
            try {
                handleRequest(JSON.parse(line));
            }
            catch {
                // A malformed line is the caller's bug; the next request shows it.
            }
        }
    });
    return {
        stdin: toChild,
        stdout: fromChild,
        stderr,
        done,
        terminate() { finish(); fromChild.end(); stderr.end(); },
        stop() { finish(); fromChild.end(); stderr.end(); },
    };
}

function acpServer() {
    const handles = [];
    return {
        spawn() {
            const handle = acpHandle();
            handles.push(handle);
            return handle;
        },
        stop() {
            for (const handle of handles)
                handle.stop();
        },
        get count() { return handles.length; },
    };
}

function openPool(extra = {}) {
    const peers = acpServer();
    const pool = new SessionPool({
        resolved: { command: 'stub', entry: undefined },
        env: {},
        spawn: peers.spawn,
        maxConcurrentRuns: 4,
        ...extra,
    }, () => {});
    return { pool, peers };
}

function closePool(opened) {
    opened.pool.dispose();
    opened.peers.stop();
}

test('two CLI conversations overlap', { timeout: 5000 }, async () => {
    const opened = openPool({ transport: 'cli' });
    const cwd = tmpdir();
    const releaseA = deferred();
    const releaseB = deferred();
    const enteredA = deferred();
    const enteredB = deferred();
    try {
        const first = opened.pool.run({ key: 'p::a#1', cwd }, async () => {
            enteredA.resolve();
            await releaseA.promise;
        });
        const second = opened.pool.run({ key: 'p::b#1', cwd }, async () => {
            enteredB.resolve();
            await releaseB.promise;
        });
        await enteredA.promise;
        await enteredB.promise;
        const running = new Set(opened.pool.snapshot().filter(row => row.running).map(row => row.key));
        assert.deepEqual(running, new Set(['p::a#1', 'p::b#1']));
        releaseA.resolve();
        releaseB.resolve();
        await first;
        await second;
    }
    finally {
        releaseA.resolve();
        releaseB.resolve();
        closePool(opened);
    }
});

test('two generations of one CLI conversation do not overlap', { timeout: 5000 }, async () => {
    const opened = openPool({ transport: 'cli' });
    const cwd = tmpdir();
    const release = deferred();
    const entered = deferred();
    let secondStarted = false;
    try {
        const first = opened.pool.run({ key: 'p::a#1', cwd }, async () => {
            entered.resolve();
            await release.promise;
        });
        await entered.promise;
        const secondEntered = deferred();
        const second = opened.pool.run({ key: 'p::a#2', cwd }, async () => {
            secondStarted = true;
            secondEntered.resolve();
        });
        await settled();
        assert.equal(secondStarted, false);
        assert.ok(opened.pool.queued >= 1);
        release.resolve();
        await first;
        await secondEntered.promise;
        await second;
        assert.equal(secondStarted, true);
    }
    finally {
        release.resolve();
        closePool(opened);
    }
});

test('the CLI cap holds a third conversation until a slot frees', { timeout: 5000 }, async () => {
    const opened = openPool({ transport: 'cli', maxConcurrentRuns: 2 });
    const cwd = tmpdir();
    const releaseA = deferred();
    const releaseB = deferred();
    const releaseC = deferred();
    const enteredA = deferred();
    const enteredB = deferred();
    let thirdStarted = false;
    try {
        const first = opened.pool.run({ key: 'p::a#1', cwd }, async () => {
            enteredA.resolve();
            await releaseA.promise;
        });
        const second = opened.pool.run({ key: 'p::b#1', cwd }, async () => {
            enteredB.resolve();
            await releaseB.promise;
        });
        await enteredA.promise;
        await enteredB.promise;
        const thirdEntered = deferred();
        const third = opened.pool.run({ key: 'p::c#1', cwd }, async () => {
            thirdStarted = true;
            thirdEntered.resolve();
            await releaseC.promise;
        });
        await settled();
        assert.equal(thirdStarted, false);
        assert.ok(opened.pool.queued >= 1);
        releaseA.resolve();
        await thirdEntered.promise;
        assert.equal(thirdStarted, true);
        releaseB.resolve();
        releaseC.resolve();
        await Promise.all([first, second, third]);
    }
    finally {
        releaseA.resolve();
        releaseB.resolve();
        releaseC.resolve();
        closePool(opened);
    }
});

test('ACP still serializes different conversations', { timeout: 5000 }, async () => {
    const opened = openPool();
    const cwd = tmpdir();
    const release = deferred();
    const entered = deferred();
    let secondStarted = false;
    try {
        assert.equal(opened.pool.concurrencySafe(), false);
        const first = opened.pool.run({ key: 'p::a#1', cwd }, async () => {
            entered.resolve();
            await release.promise;
        });
        await entered.promise;
        const second = opened.pool.run({ key: 'p::b#1', cwd }, async () => {
            secondStarted = true;
        });
        await settled();
        assert.equal(secondStarted, false);
        assert.ok(opened.pool.queued >= 1);
        release.resolve();
        await first;
        await second;
        assert.equal(secondStarted, true);
    }
    finally {
        release.resolve();
        closePool(opened);
    }
});

test('concurrency flags follow the transport', () => {
    const cli = openPool({ transport: 'cli' });
    const acp = openPool();
    try {
        assert.equal(cli.pool.concurrencySafe(), true);
        assert.equal(acp.pool.concurrencySafe(), false);
        assert.equal(new UnavailablePool().concurrencySafe(), false);
        const tool = cursorCodeTool({ pool: cli.pool, journal: { timeline() { return []; } } });
        assert.equal(tool.isConcurrencySafe(), true);
        assert.equal(tool.isConcurrencySafe({ task: 'x' }), true);
    }
    finally {
        closePool(cli);
        closePool(acp);
    }
});

test('a full live-session cap does not evict an in-flight CLI turn', { timeout: 5000 }, async () => {
    const opened = openPool({ transport: 'cli', maxLiveSessions: 1, maxConcurrentRuns: 3 });
    const cwd = tmpdir();
    const release = deferred();
    const entered = deferred();
    let firstSession;
    try {
        const first = opened.pool.run({ key: 'p::a#1', cwd }, async lease => {
            firstSession = lease.session;
            entered.resolve();
            await release.promise;
            assert.equal(lease.session.alive, true);
        });
        await entered.promise;
        const secondEntered = deferred();
        const second = opened.pool.run({ key: 'p::b#1', cwd }, async () => {
            assert.equal(firstSession.alive, true);
            secondEntered.resolve();
        });
        await secondEntered.promise;
        assert.equal(firstSession.alive, true);
        assert.ok(firstSession instanceof CliSession);
        release.resolve();
        await first;
        await second;
    }
    finally {
        release.resolve();
        closePool(opened);
    }
});

test('aborting a queued CLI waiter keeps FIFO for the rest', { timeout: 5000 }, async () => {
    const opened = openPool({ transport: 'cli' });
    const cwd = tmpdir();
    const release = deferred();
    const entered = deferred();
    const order = [];
    try {
        const first = opened.pool.run({ key: 'p::a#1', cwd }, async () => {
            order.push('first');
            entered.resolve();
            await release.promise;
        });
        await entered.promise;
        const abort = new AbortController();
        const second = opened.pool.run({ key: 'p::a#2', cwd, signal: abort.signal }, async () => {
            order.push('second');
        });
        const thirdEntered = deferred();
        const third = opened.pool.run({ key: 'p::a#3', cwd }, async () => {
            order.push('third');
            thirdEntered.resolve();
        });
        abort.abort(new Error('cursor: queued run cancelled'));
        await assert.rejects(second, /queued run cancelled/);
        let fourthStarted = false;
        const fourthEntered = deferred();
        const fourth = opened.pool.run({ key: 'p::a#4', cwd }, async () => {
            fourthStarted = true;
            order.push('fourth');
            fourthEntered.resolve();
        });
        await settled();
        assert.equal(fourthStarted, false);
        assert.deepEqual(order, ['first']);
        release.resolve();
        await first;
        await thirdEntered.promise;
        await fourthEntered.promise;
        await third;
        await fourth;
        assert.deepEqual(order, ['first', 'third', 'fourth']);
    }
    finally {
        release.resolve();
        closePool(opened);
    }
});

test('a CLI replay waits until the in-flight run finishes', { timeout: 5000 }, async () => {
    const opened = openPool({ transport: 'cli' });
    const cwd = tmpdir();
    const release = deferred();
    const entered = deferred();
    const order = [];
    try {
        const running = opened.pool.run({ key: 'p::a#1', cwd }, async () => {
            order.push('run');
            entered.resolve();
            await release.promise;
        });
        await entered.promise;
        let replayStarted = false;
        const replayed = opened.pool.replay({ sessionId: 'old-session', cwd }, async () => {
            replayStarted = true;
            order.push('replay');
        });
        await settled();
        assert.equal(replayStarted, false);
        assert.equal(opened.peers.count, 0, 'replay must not spawn while a CLI turn holds a slot');
        release.resolve();
        await running;
        await replayed;
        assert.deepEqual(order, ['run', 'replay']);
        assert.equal(opened.peers.count, 1);
    }
    finally {
        release.resolve();
        closePool(opened);
    }
});

test('an ACP replay defers a switch to CLI until the replay and the submitted run exit', { timeout: 5000 }, async () => {
    const opened = openPool();
    const cwd = tmpdir();
    const release = deferred();
    const entered = deferred();
    let runStarted = false;
    let queuedKind;
    try {
        const replayed = opened.pool.replay({ sessionId: 'old-session', cwd }, async () => {
            entered.resolve();
            await release.promise;
        });
        await entered.promise;
        const spawns = opened.peers.count;
        assert.ok(spawns >= 1, 'the replay has the single-writer session open');
        opened.pool.setTransport('cli');
        const queued = opened.pool.run({ key: 'p::a#1', cwd }, async lease => {
            runStarted = true;
            queuedKind = lease.session instanceof CliSession ? 'cli' : 'acp';
        });
        await settled();
        assert.equal(runStarted, false, 'a CLI run must not start while the ACP replay holds the gate');
        assert.equal(opened.peers.count, spawns, 'no new session is spawned during the replay');
        assert.equal(opened.pool.concurrencySafe(), false, 'the switch stays pending for the replay');
        release.resolve();
        await replayed;
        await queued;
        assert.equal(runStarted, true);
        assert.equal(queuedKind, 'acp', 'this run entered under ACP and must finish before the switch');
        assert.equal(opened.pool.concurrencySafe(), true, 'the pending CLI switch applies after both leave');
        let followup;
        await opened.pool.run({ key: 'p::b#1', cwd }, async lease => {
            followup = lease.session;
        });
        assert.ok(followup instanceof CliSession);
    }
    finally {
        release.resolve();
        closePool(opened);
    }
});

test('reapIdle skips an in-flight CLI session and still drops an idle one', { timeout: 5000 }, async () => {
    const opened = openPool({ transport: 'cli', sessionIdleMinutes: -1 });
    const cwd = tmpdir();
    const release = deferred();
    const entered = deferred();
    let idleSession;
    let liveSession;
    try {
        await opened.pool.run({ key: 'p::idle#1', cwd }, async lease => {
            idleSession = lease.session;
        });
        assert.equal(idleSession.alive, true);
        const running = opened.pool.run({ key: 'p::live#1', cwd }, async lease => {
            liveSession = lease.session;
            entered.resolve();
            await release.promise;
        });
        await entered.promise;
        opened.pool.reapIdle();
        assert.equal(liveSession.alive, true, 'the idle timer must not kill the turn that is running');
        assert.equal(opened.pool.snapshot().some(row => row.key === 'p::live#1'), true);
        assert.equal(idleSession.alive, false, 'a finished session is still eligible for reap');
        assert.equal(opened.pool.snapshot().some(row => row.key === 'p::idle#1'), false);
        release.resolve();
        await running;
    }
    finally {
        release.resolve();
        closePool(opened);
    }
});

test('a transport switch waits for a queued CLI run', { timeout: 5000 }, async () => {
    const opened = openPool({ transport: 'cli', maxConcurrentRuns: 1 });
    const cwd = tmpdir();
    const release = deferred();
    const entered = deferred();
    let activeSession;
    try {
        const active = opened.pool.run({ key: 'p::a#1', cwd }, async lease => {
            activeSession = lease.session;
            entered.resolve();
            await release.promise;
        });
        await entered.promise;
        let queuedIsCli = false;
        const queuedEntered = deferred();
        const queued = opened.pool.run({ key: 'p::b#1', cwd }, async lease => {
            queuedIsCli = lease.session instanceof CliSession;
            assert.equal(opened.pool.concurrencySafe(), true, 'the switch is still deferred while this queued turn runs');
            assert.equal(activeSession.alive, true, 'finishing the previous turn must not evict sessions before this one');
            queuedEntered.resolve();
        });
        await settled();
        assert.equal(opened.pool.queued >= 1, true);
        opened.pool.setTransport('acp');
        await settled();
        assert.equal(activeSession.alive, true, 'setTransport must not drop the active CLI turn');
        release.resolve();
        await active;
        await queuedEntered.promise;
        await queued;
        assert.equal(queuedIsCli, true, 'the queued turn keeps the CLI gates it already took');
        assert.equal(opened.pool.concurrencySafe(), false, 'the deferred switch applies once the last run leaves');
        let followup;
        await opened.pool.run({ key: 'p::c#1', cwd }, async lease => {
            followup = lease.session;
        });
        assert.ok(followup instanceof CursorSession);
    }
    finally {
        release.resolve();
        closePool(opened);
    }
});
