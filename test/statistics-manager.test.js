/*eslint-disable no-undef */
jest.useFakeTimers()
jest.mock('../domain/container', () => ({
    appConfig: {monitoringKey: 'GMONITOR'},
    configManager: {
        allNodePubkeys: () => ['GA', 'GB'],
        getCurrentConfigs: () => ({currentConfig: {hash: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', config: {config: {contracts: {C1: {type: 'oracle'}}}}}, pendingConfig: null})
    },
    connectionManager: {getNodeConnection: () => null},
    emailProvider: {sendToPubkey: jest.fn(), sendToAll: jest.fn()},
    notificationsManager: {report: jest.fn(), clear: jest.fn(), flush: jest.fn().mockResolvedValue(undefined)},
    txStatisticsManager: {recordSigners: jest.fn(), getTimelines: jest.fn().mockReturnValue({})}
}))
jest.mock('../persistence-layer/models/metrics-model', () => ({deleteMany: () => ({}), save: async () => {}, find: jest.fn()}))

const {BSON} = require('mongoose').mongo
const container = require('../domain/container')
const StatisticsManager = require('../domain/statistics/statistics-manager')
const statisticsManager = new StatisticsManager()

describe('StatisticsManager issue reporting via NotificationsManager', () => {
    beforeEach(() => {
        container.notificationsManager.report.mockClear()
        container.notificationsManager.clear.mockClear()
        container.notificationsManager.flush.mockClear()
        container.txStatisticsManager.recordSigners.mockClear()

        statisticsManager.__previousDedupKeys = new Set()
        statisticsManager.__issues.nodeIssues = {}
        statisticsManager.__issues.clusterIssues = {}
        statisticsManager.__issues.oracleIssues = {}
    })

    test('__reportIssues calls notificationsManager.report once per active issue with the correct dedupKey/recipient', () => {
        const merged = {
            nodeIssues: {GA: {NODE_UNAVAILABLE: {type: 'NODE_UNAVAILABLE', message: 'a down', timestamp: 1}}},
            clusterIssues: {NO_MAJORITY: {type: 'NO_MAJORITY', message: 'no maj', timestamp: 2}},
            oracleIssues: {ORACLE1: {PRICE_UPDATE_ISSUE: {type: 'PRICE_UPDATE_ISSUE', message: 'late', timestamp: 3}}}
        }
        statisticsManager.__issues = merged
        statisticsManager.__reportIssues()
        expect(container.notificationsManager.report).toHaveBeenCalledTimes(3)
        const calls = container.notificationsManager.report.mock.calls.map(c => c[0])
        expect(calls.find(c => c.dedupKey === 'node:GA:NODE_UNAVAILABLE').recipient).toEqual({kind: 'pubkey', pubkey: 'GA'})
        expect(calls.find(c => c.dedupKey === 'cluster:NO_MAJORITY').recipient).toEqual({kind: 'all'})
        expect(calls.find(c => c.dedupKey === 'oracle:ORACLE1:PRICE_UPDATE_ISSUE').recipient).toEqual({kind: 'all'})
    })

    test('__reportIssues calls clear() for issues that existed before but are gone now', () => {
        statisticsManager.__previousDedupKeys = new Set(['node:GA:NODE_UNAVAILABLE'])
        const prev = {
            nodeIssues: {GA: {NODE_UNAVAILABLE: {}}},
            clusterIssues: {},
            oracleIssues: {}
        }
        const curr = {
            nodeIssues: {},
            clusterIssues: {},
            oracleIssues: {}
        }
        statisticsManager.__issues = prev
        statisticsManager.__reportIssues() //seeds the snapshot
        container.notificationsManager.clear.mockClear()
        statisticsManager.__issues = curr
        statisticsManager.__reportIssues()
        expect(container.notificationsManager.clear).toHaveBeenCalledWith('node:GA:NODE_UNAVAILABLE')
    })

    test('__recordSignersForAllNodes calls recordSigners per (node, contract) with non-empty hashes', () => {
        const nodeStatistics = {
            GA: {processedHashes: {C1: ['H1', 'H2'], C2: ['H3']}},
            GB: {processedHashes: {C1: []}},
            GC: null
        }
        statisticsManager.__statistics = {nodeStatistics}
        statisticsManager.__recordSignersForAllNodes()
        expect(container.txStatisticsManager.recordSigners).toHaveBeenCalledWith('C1', 'GA', ['H1', 'H2'])
        expect(container.txStatisticsManager.recordSigners).toHaveBeenCalledWith('C2', 'GA', ['H3'])
        expect(container.txStatisticsManager.recordSigners).not.toHaveBeenCalledWith('C1', 'GB', [])
        expect(container.txStatisticsManager.recordSigners).not.toHaveBeenCalledWith(expect.anything(), 'GC', expect.anything())
    })
})

const {normalizeNodeStatistics} = require('../domain/statistics/statistics-manager')
const MessageTypes = require('../server/ws/handlers/message-types')
const ChannelBase = require('../server/ws/channel-base')
const {wsServerOptions} = require('../server/ws/connection-handler')
const {makeFakeSocket} = require('./helpers/fake-socket')

const unitContext = {nodeKeys: new Set(['GA', 'GB']), contracts: new Map([['C1', 'oracle'], ['S1', 'subscriptions'], ['D1', 'dao']])}
const normalize = statistics => normalizeNodeStatistics(statistics, unitContext)

describe('normalizeNodeStatistics', () => {
    const valid = {
        currentTime: 1700000000000,
        oracleStatistics: {C1: {lastOracleTimestamp: 1700000000000}},
        connectionIssues: ['peer down'],
        processedHashes: {C1: ['a'.repeat(64)]},
        currentConfigHash: 'hash',
        version: '0.13.0'
    }

    test('stamps the oracle id on each entry', () => {
        const result = normalize(structuredClone(valid))
        expect(result.oracleStatistics.C1.oracleId).toBe('C1')
    })

    test('rejects a response that is not an object', () => {
        for (const response of [null, undefined, 'statistics', 42, []])
            expect(normalize(response)).toBeNull()
    })

    test('rejects a response without a non-negative integer currentTime', () => {
        for (const currentTime of ['now', -1, 1.5, Infinity, NaN, undefined])
            expect(normalize({...valid, currentTime})).toBeNull()
    })

    test('drops an oracleStatistics that is not an object of objects, and keeps the rest of the record', () => {
        //a field the node did not send as an object is null, so the dashboard falls back to the other one
        expect(normalize({...valid, oracleStatistics: 'none'}).oracleStatistics).toBeNull()
        expect(normalize({...valid, oracleStatistics: null}).oracleStatistics).toBeNull()
        expect(normalize({...valid, oracleStatistics: [1]}).oracleStatistics).toBeNull()
        expect(normalize({...valid, oracleStatistics: {C1: 5}}).oracleStatistics).toEqual({})
    })

    test('a node without contractStatistics gives null there and keeps its oracleStatistics', () => {
        const result = normalize({currentTime: 1700000000000, oracleStatistics: {C1: {lastOracleTimestamp: 1700000000000}}})
        expect(result.contractStatistics).toBeNull()
        expect(result.oracleStatistics.C1.oracleId).toBe('C1')
        expect(normalize({currentTime: 1700000000000, contractStatistics: 'x'}).contractStatistics).toBeNull()
        expect(normalize({currentTime: 1700000000000, contractStatistics: {}}).contractStatistics).toEqual({})
    })

    test('tolerates a missing oracleStatistics', () => {
        const result = normalize({currentTime: 1700000000000})
        expect(result.oracleStatistics).toBeNull()
        expect(result.connectionIssues).toEqual([])
        expect(result.processedHashes).toEqual({})
    })

    test('bounds connection issues and drops non-string entries', () => {
        const result = normalize({...valid, connectionIssues: [...new Array(80).fill('x'), 5]})
        expect(result.connectionIssues).toHaveLength(50)
        expect(result.connectionIssues.every(issue => typeof issue === 'string')).toBe(true)
    })

    test('drops processed hashes that are not 64-character hex', () => {
        const result = normalize({...valid, processedHashes: {C1: ['nope', 'b'.repeat(64)], C2: 'x'}})
        expect(result.processedHashes).toEqual({C1: ['b'.repeat(64)]})
    })
})

describe('normalizeNodeStatistics keeps named fields only', () => {
    const now = 1700000000000
    const honest = {
        startTime: now - 1000,
        uptime: 1000,
        currentTime: now,
        lastProcessedTimestamp: now - 60000,
        totalProcessed: 12,
        submittedTransactions: 3,
        connectedNodes: ['GA', 'GB'],
        contractStatistics: {
            C1: {contractId: 'C1', type: 'oracle', lastProcessedTimestamp: now - 60000, totalProcessed: 5, submittedTransactions: 1, isInitialized: true, lastOracleTimestamp: now - 60000},
            S1: {contractId: 'S1', type: 'subscriptions', lastProcessedTimestamp: 1, totalProcessed: 2, submittedTransactions: 0, isInitialized: true, lastSubscriptionId: 7, syncDataHash: 'ab'.repeat(32), triggerTimestamp: now},
            D1: {contractId: 'D1', type: 'dao', lastProcessedTimestamp: 1, totalProcessed: 2, submittedTransactions: 0, isInitialized: false, lastBallotId: 4, lastUnlock: now}
        },
        processedHashes: {C1: ['a'.repeat(64)]},
        currentConfigHash: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
        pendingConfigHash: 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
        connectionIssues: ['peer down'],
        version: '0.14.0'
    }

    test('an honest answer is kept as it is, with its type and isInitialized', () => {
        const result = normalize({...honest, oracleStatistics: honest.contractStatistics})
        expect(result).toMatchObject(honest)
        expect(result.contractStatistics.C1.type).toBe('oracle')
        expect(result.contractStatistics.C1.isInitialized).toBe(true)
        expect(result.contractStatistics.D1.isInitialized).toBe(false)
        expect(result.oracleStatistics.S1).toMatchObject({...honest.contractStatistics.S1, oracleId: 'S1'})
        expect(result.currentConfigHash).toBe('cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc')
        expect(result.pendingConfigHash).toBe('dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd')
        expect(result.timeshift).toBe(0)
    })

    test('the type comes from the config, not from the node', () => {
        const answer = {...honest, contractStatistics: {C1: {...honest.contractStatistics.C1, type: 'dao'}}}
        expect(normalize(answer).contractStatistics.C1.type).toBe('oracle')
    })

    test('an answer with a 4 MiB extra field, no connectedNodes, connectedNodes as a number or with unknown keys, contractStatistics {"x": null}, a contract outside the config and a 1 KB version gives a record of named fields within their bounds', () => {
        const big = 'x'.repeat(4 * 1024 * 1024)
        const answers = [
            {...honest, extra: big},
            {...honest, connectedNodes: undefined},
            {...honest, connectedNodes: 5},
            {...honest, connectedNodes: ['GA', 'GZ', 'GA', 7, 'x'.repeat(1000)]},
            {...honest, contractStatistics: {x: null}, oracleStatistics: {x: null}},
            {...honest, contractStatistics: {...honest.contractStatistics, OUT: honest.contractStatistics.C1}},
            {...honest, version: 'v'.repeat(1024)},
            {...honest, contractStatistics: {S1: {...honest.contractStatistics.S1, syncDataHash: 'h'.repeat(1000), lastSubscriptionId: -1, extra: big, totalProcessed: 1.5}}}
        ]
        const allowed = new Set(['startTime', 'uptime', 'currentTime', 'lastProcessedTimestamp', 'totalProcessed', 'submittedTransactions',
            'connectedNodes', 'contractStatistics', 'oracleStatistics', 'processedHashes', 'currentConfigHash', 'pendingConfigHash',
            'connectionIssues', 'version', 'timeshift', 'dataFetch'])
        for (const answer of answers) {
            const result = normalize(answer)
            for (const key of Object.keys(result))
                expect(allowed.has(key)).toBe(true)
            expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(10 * 1024)
            const connected = result.connectedNodes || []
            expect(connected.every(key => unitContext.nodeKeys.has(key))).toBe(true)
            expect(new Set(connected).size).toBe(connected.length)
            expect(Object.keys(result.contractStatistics || {}).every(id => unitContext.contracts.has(id))).toBe(true)
            expect(typeof result.version === 'string' ? result.version.length : 0).toBeLessThanOrEqual(64)
        }
        expect(normalize({...honest, connectedNodes: undefined}).connectedNodes).toBeNull()
        expect(normalize({...honest, connectedNodes: 5}).connectedNodes).toBeNull()
        expect(normalize({...honest, connectedNodes: ['GA', 'GZ', 'GA', 7]}).connectedNodes).toEqual(['GA'])
        expect(normalize({...honest, contractStatistics: {x: null}}).contractStatistics).toEqual({})
        expect(normalize({...honest, version: 'v'.repeat(1024)}).version).toBeNull()
        const sub = normalize(answers[7]).contractStatistics.S1
        expect(sub.syncDataHash).toBeNull()
        expect(sub.lastSubscriptionId).toBeNull()
        expect(sub.totalProcessed).toBeNull()
        expect(sub.extra).toBeUndefined()
    })

    test('a 4 MiB field is not in the record, so not in its JSON', () => {
        const result = normalize({...honest, extra: 'x'.repeat(4 * 1024 * 1024)})
        expect(result.extra).toBeUndefined()
        expect(JSON.stringify(result)).not.toContain('xxxxxxxx')
    })

    test('config hashes are kept only as 64-character lowercase hex, and processed hashes only for contracts of the config', () => {
        const big = 'x'.repeat(4 * 1024 * 1024)
        const hash = 'a'.repeat(64)
        for (const bad of [big, 'CCH', 'A'.repeat(64), 'a'.repeat(63), 5, null]) {
            const result = normalize({...honest, currentConfigHash: bad, pendingConfigHash: bad})
            expect(result.currentConfigHash).toBeNull()
            expect(result.pendingConfigHash).toBeNull()
        }
        const kept = normalize({...honest, currentConfigHash: hash, pendingConfigHash: hash})
        expect([kept.currentConfigHash, kept.pendingConfigHash]).toEqual([hash, hash])
        const result = normalize({...honest, processedHashes: {C1: [hash], MADEUP: [hash], [big]: [hash]}})
        expect(result.processedHashes).toEqual({C1: [hash]})
        expect(normalize(honest).processedHashes).toEqual(honest.processedHashes)
    })

    test('a 4 MiB gatewaysMetrics gives a record without it', () => {
        const result = normalize({...honest, gatewaysMetrics: {info: 'x'.repeat(4 * 1024 * 1024)}})
        expect(Object.hasOwn(result, 'gatewaysMetrics')).toBe(false)
        expect(JSON.stringify(result)).not.toContain('xxxxxxxx')
    })

    test('counters that are not non-negative safe integers become null', () => {
        const result = normalize({...honest, startTime: -1, uptime: 1.5, totalProcessed: '5', submittedTransactions: Number.MAX_SAFE_INTEGER + 1, lastProcessedTimestamp: null})
        expect([result.startTime, result.uptime, result.totalProcessed, result.submittedTransactions, result.lastProcessedTimestamp]).toEqual([null, null, null, null, null])
    })

    test('a __proto__ contract key is not stored', () => {
        const result = normalize(JSON.parse('{"currentTime":1,"contractStatistics":{"__proto__":{"totalProcessed":1}}}'))
        expect(Object.keys(result.contractStatistics)).toEqual([])
    })
})

describe('normalizeNodeStatistics contract beyond the round', () => {
    const base = {currentTime: 1700000000000}

    test('omits a contract none of whose hashes are valid', () => {
        expect(normalize({...base, processedHashes: {C1: ['nope']}}).processedHashes).toEqual({})
    })

    test('replaces non-string config hashes and version with null', () => {
        const result = normalize({...base, currentConfigHash: 5, pendingConfigHash: {}, version: ['0.13.0']})
        expect(result.currentConfigHash).toBeNull()
        expect(result.pendingConfigHash).toBeNull()
        expect(result.version).toBeNull()
    })
})

describe('__requestStatistics isolation', () => {
    function channelReturning(statistics) {
        return {isReady: true, send: () => Promise.resolve(statistics)}
    }

    test('a malformed response drops one node, not the round', async () => {
        const channels = {
            GA: channelReturning('garbage'),
            GB: channelReturning({currentTime: Date.now(), oracleStatistics: {C1: {lastOracleTimestamp: Date.now()}}})
        }
        container.connectionManager.getNodeConnection = pubkey => channels[pubkey]

        await statisticsManager.__requestStatistics()

        const {nodeStatistics} = statisticsManager.__statistics
        expect(nodeStatistics.GA).toBeNull()
        expect(nodeStatistics.GB.oracleStatistics.C1.oracleId).toBe('C1')
        expect(statisticsManager.__statistics.currentTimestamp).toBeGreaterThan(0)
        expect(container.notificationsManager.flush).toHaveBeenCalled()
    })

    test('the last version a node reported is kept when it misses a round', async () => {
        const answering = {GA: channelReturning({currentTime: Date.now(), version: '0.14.0', oracleStatistics: {}}), GB: null}
        container.connectionManager.getNodeConnection = pubkey => answering[pubkey]
        await statisticsManager.__requestStatistics()
        answering.GA = null
        await statisticsManager.__requestStatistics()

        expect(statisticsManager.__statistics.nodeStatistics.GA).toBeNull()
        expect(statisticsManager.getLastNodeVersion('GA')).toBe('0.14.0')
        expect(statisticsManager.getLastNodeVersion('GB')).toBeUndefined()
    })

    test('a version that is not a string is not recorded', async () => {
        const channels = {GA: channelReturning({currentTime: Date.now(), version: 14, oracleStatistics: {}}), GB: channelReturning({currentTime: Date.now(), oracleStatistics: {}})}
        container.connectionManager.getNodeConnection = pubkey => channels[pubkey]
        statisticsManager.__lastNodeVersions.clear()
        await statisticsManager.__requestStatistics()

        expect(statisticsManager.getLastNodeVersion('GA')).toBeUndefined()
        expect(statisticsManager.getLastNodeVersion('GB')).toBeUndefined()
    })
})

//Every node below talks to the round through a real ChannelBase: the request goes out through send() with its 5 s
//deadline and the answer comes back as a raw frame through the same JSON.parse a node's frame goes through. GB is an
//honest node throughout, and whatever GA does, GB's contribution and the round itself must come through unchanged.
describe('one misbehaving node cannot delay, corrupt or empty the round', () => {
    const now = 1700000000000
    const honestHash = 'c'.repeat(64)
    const honestStatistics = {
        currentTime: now,
        oracleStatistics: {C1: {lastOracleTimestamp: now}},
        connectionIssues: [],
        processedHashes: {C1: [honestHash]},
        currentConfigHash: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
        version: '0.13.0'
    }

    class PeerChannel extends ChannelBase {
        type = 'peer'
    }

    /**
     * @param {string} pubkey - node pubkey
     * @param {function} respond - (requestId, reply, writeCallback) called for each frame the orchestrator sends
     * @returns {PeerChannel}
     */
    function peerChannel(pubkey, respond) {
        const socket = makeFakeSocket()
        const channel = new PeerChannel(socket, pubkey)
        channel.__assignListeners()
        channel.validated()
        socket.send.mockImplementation((raw, callback) =>
            respond(JSON.parse(raw).requestId, frame => socket.__emit('message', frame), callback))
        return channel
    }

    /**
     * @param {string} data - raw JSON the node puts in its response frame
     * @returns {function}
     */
    function answers(data) {
        return (requestId, reply, callback) => {
            callback()
            reply(`{"type":${MessageTypes.OK},"responseId":"${requestId}","data":${data}}`)
        }
    }

    function neverAnswers() {
        return (requestId, reply, callback) => callback()
    }

    /**
     * @param {object} channels - pubkey to channel
     */
    function useChannels(channels) {
        container.connectionManager.getNodeConnection = pubkey => channels[pubkey]
    }

    function honestNode() {
        return peerChannel('GB', answers(JSON.stringify(honestStatistics)))
    }

    function expectRoundCompletedWithHonestNodeIntact() {
        const {nodeStatistics, currentTimestamp} = statisticsManager.__statistics
        expect(currentTimestamp).toBe(Date.now())
        expect(nodeStatistics.GB).toMatchObject({
            ...honestStatistics,
            oracleStatistics: {C1: {lastOracleTimestamp: now, oracleId: 'C1'}},
            timeshift: 0
        })
        expect(container.txStatisticsManager.recordSigners).toHaveBeenCalledWith('C1', 'GB', [honestHash])
        expect(container.notificationsManager.flush).toHaveBeenCalledTimes(1)
    }

    beforeEach(() => {
        jest.clearAllTimers()
        jest.setSystemTime(now)
        container.notificationsManager.flush.mockClear()
        container.notificationsManager.report.mockClear()
        container.txStatisticsManager.recordSigners.mockClear()
        statisticsManager.__statistics = {}
        statisticsManager.__gatewaysMetrics = {}
    })

    test('two honest nodes complete a round', async () => {
        useChannels({GA: honestNode(), GB: honestNode()})
        await statisticsManager.__requestStatistics()
        expectRoundCompletedWithHonestNodeIntact()
    })

    test('a node that never answers delays the round by the 5 s request deadline and no more', async () => {
        const hanging = peerChannel('GA', neverAnswers())
        expect(hanging.isReady).toBe(true)
        useChannels({GA: hanging, GB: honestNode()})

        const round = statisticsManager.__requestStatistics()
        await jest.advanceTimersByTimeAsync(4999)
        expect(hanging.__ws.send).toHaveBeenCalledTimes(1)
        expect(container.notificationsManager.flush).not.toHaveBeenCalled()
        expect(statisticsManager.__statistics).toEqual({})
        await jest.advanceTimersByTimeAsync(1)
        expect(container.notificationsManager.flush).toHaveBeenCalledTimes(1)
        await round

        expect(statisticsManager.__statistics.nodeStatistics.GA).toBeNull()
        expectRoundCompletedWithHonestNodeIntact()
    })

    //the normalizer defaults timeshift to 0, so without this the round could stop measuring clock drift unnoticed
    test('a node whose clock is off still has its drift measured and reported', async () => {
        const drifting = JSON.stringify({...honestStatistics, currentTime: now - 7000})
        useChannels({GA: peerChannel('GA', answers(drifting)), GB: honestNode()})
        await statisticsManager.__requestStatistics()
        expectRoundCompletedWithHonestNodeIntact()
        expect(statisticsManager.__statistics.nodeStatistics.GA.timeshift).toBe(7000)
        expect(container.notificationsManager.report).toHaveBeenCalledWith(expect.objectContaining({dedupKey: 'node:GA:TIME_SHIFT'}))
    })

    test('a node\'s gateway metrics are not kept in its statistics nor for the metrics store', async () => {
        const gatewaysMetrics = {gateway1: {latency: 12}}
        useChannels({GA: peerChannel('GA', answers(JSON.stringify({...honestStatistics, gatewaysMetrics}))), GB: honestNode()})
        await statisticsManager.__requestStatistics()
        expectRoundCompletedWithHonestNodeIntact()
        expect(statisticsManager.__gatewaysMetrics.GA).toBeUndefined()
        expect(statisticsManager.__statistics.nodeStatistics.GA.gatewaysMetrics).toBeUndefined()
    })

    test('a node whose handler throws, or whose socket write fails, is dropped at once', async () => {
        const throwing = peerChannel('GA', (requestId, reply, callback) => {
            callback()
            reply(JSON.stringify({type: MessageTypes.ERROR, responseId: requestId, error: 'handler threw'}))
        })
        const unwritable = peerChannel('GA', (requestId, reply, callback) => callback(new Error('write EPIPE')))
        for (const failing of [throwing, unwritable]) {
            container.notificationsManager.flush.mockClear()
            container.txStatisticsManager.recordSigners.mockClear()
            useChannels({GA: failing, GB: honestNode()})
            await statisticsManager.__requestStatistics()
            expect(statisticsManager.__statistics.nodeStatistics.GA).toBeNull()
            expectRoundCompletedWithHonestNodeIntact()
        }
    })

    test.each([
        ['a string', '"garbage"', 'dropped'],
        ['an array', '[]', 'dropped'],
        ['a non-numeric currentTime', '{"currentTime":"now","oracleStatistics":{}}', 'dropped'],
        ['a currentTime that parses to Infinity', '{"currentTime":1e400,"oracleStatistics":{}}', 'dropped'],
        ['a string oracleStatistics', `{"currentTime":${now},"oracleStatistics":"none"}`, 'kept'],
        ['a numeric oracleStatistics', `{"currentTime":${now},"oracleStatistics":5}`, 'kept'],
        ['an array oracleStatistics', `{"currentTime":${now},"oracleStatistics":[{"lastOracleTimestamp":${now}}]}`, 'kept'],
        ['a numeric oracle entry', `{"currentTime":${now},"oracleStatistics":{"C1":5}}`, 'kept'],
        ['a null oracle entry', `{"currentTime":${now},"oracleStatistics":{"C1":null}}`, 'kept'],
        ['an array oracle entry', `{"currentTime":${now},"oracleStatistics":{"C1":[]}}`, 'kept'],
        ['no oracleStatistics', `{"currentTime":${now}}`, 'kept'],
        ['a string connectionIssues', `{"currentTime":${now},"oracleStatistics":{},"connectionIssues":"down"}`, 'kept'],
        ['a non-string connection issue', `{"currentTime":${now},"oracleStatistics":{},"connectionIssues":[5]}`, 'kept'],
        ['a null processedHashes', `{"currentTime":${now},"oracleStatistics":{},"processedHashes":null}`, 'kept'],
        ['an array processedHashes', `{"currentTime":${now},"oracleStatistics":{},"processedHashes":[["${honestHash}"]]}`, 'kept'],
        ['a string list of hashes', `{"currentTime":${now},"oracleStatistics":{},"processedHashes":{"C1":"${honestHash}"}}`, 'kept']
    ])('a node answering with %s leaves the round intact', async (_, data, outcome) => {
        useChannels({GA: peerChannel('GA', answers(data)), GB: honestNode()})
        await statisticsManager.__requestStatistics()
        expectRoundCompletedWithHonestNodeIntact()
        const contributed = statisticsManager.__statistics.nodeStatistics.GA
        if (outcome === 'dropped') {
            expect(contributed).toBeNull()
        } else {
            //an object that holds no usable entry gives {}; a field that is no object gives null
            const sent = JSON.parse(data).oracleStatistics
            const isObject = !!sent && typeof sent === 'object' && !Array.isArray(sent)
            expect(contributed.oracleStatistics).toEqual(isObject ? {} : null)
            expect(contributed.connectionIssues).toEqual([])
            expect(contributed.processedHashes).toEqual({})
        }
        expect(container.txStatisticsManager.recordSigners).not.toHaveBeenCalledWith(expect.anything(), 'GA', expect.anything())
    })

    test('a node answering with the largest frame the socket accepts contributes a bounded record', async () => {
        const enormous = JSON.stringify({
            currentTime: now,
            oracleStatistics: {C1: {lastOracleTimestamp: now}},
            connectionIssues: new Array(400).fill('i'.repeat(1200)),
            processedHashes: {C1: new Array(7000).fill('d'.repeat(64))}
        })
        const frameSize = Buffer.byteLength(enormous) + 100
        expect(frameSize).toBeGreaterThan(wsServerOptions.maxPayload * 0.9)
        expect(frameSize).toBeLessThanOrEqual(wsServerOptions.maxPayload)
        useChannels({GA: peerChannel('GA', answers(enormous)), GB: honestNode()})

        await statisticsManager.__requestStatistics()

        expectRoundCompletedWithHonestNodeIntact()
        const contributed = statisticsManager.__statistics.nodeStatistics.GA
        expect(contributed.connectionIssues).toHaveLength(50)
        expect(contributed.connectionIssues.every(issue => issue.length === 512)).toBe(true)
        expect(contributed.processedHashes.C1).toHaveLength(1000)
        expect(container.txStatisticsManager.recordSigners).toHaveBeenCalledWith('C1', 'GA', contributed.processedHashes.C1)
    })
})

//The price alert is decided per oracle from every node's lastOracleTimestamp. Every node answers through the same
//JSON.parse a node's frame goes through, so a string or 1e400 below arrives exactly as a peer would send it.
describe('one node cannot hide or invent a price alert', () => {
    const now = 1700000000000
    const timeframe = 5 * 60 * 1000
    const stale = now - 60 * 60 * 1000
    const fresh = now - 60 * 1000
    const year = 365 * 24 * 60 * 60 * 1000
    const {configManager} = container
    const {allNodePubkeys, getCurrentConfigs} = configManager
    const {getNodeConnection} = container.connectionManager

    /**
     * Run one round in which each node reports the given raw JSON as its lastOracleTimestamp for every contract.
     * @param {object} reports - pubkey to the raw JSON text of its lastOracleTimestamp
     * @param {object} [contracts] - contracts of the current config
     * @returns {Promise<string[]>} oracle ids PRICE_UPDATE_ISSUE was reported for
     */
    async function alertsAfterRound(reports, contracts = {C1: {type: 'oracle', timeframe}}) {
        const pubkeys = Object.keys(reports)
        configManager.allNodePubkeys = () => pubkeys
        configManager.getCurrentConfigs = () => ({currentConfig: {hash: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', config: {config: {contracts}}}, pendingConfig: null})
        container.connectionManager.getNodeConnection = pubkey => {
            const entries = Object.keys(contracts).map(id => `"${id}":{"lastOracleTimestamp":${reports[pubkey]}}`)
            return {isReady: true, send: () => Promise.resolve(JSON.parse(`{"currentTime":${now},"currentConfigHash":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","oracleStatistics":{${entries.join(',')}}}`))}
        }
        await statisticsManager.__requestStatistics()
        return container.notificationsManager.report.mock.calls
            .map(([issue]) => issue)
            .filter(issue => issue.type === 'PRICE_UPDATE_ISSUE')
            .map(issue => issue.scope)
    }

    beforeEach(() => {
        jest.clearAllTimers()
        jest.setSystemTime(now)
        container.notificationsManager.report.mockClear()
        statisticsManager.__previousDedupKeys = new Set()
        statisticsManager.__issues = {nodeIssues: {}, clusterIssues: {}, oracleIssues: {}}
    })

    afterAll(() => {
        configManager.allNodePubkeys = allNodePubkeys
        configManager.getCurrentConfigs = getCurrentConfigs
        container.connectionManager.getNodeConnection = getNodeConnection
    })

    test.each([
        ['every node sees C1 stale', true, {GA: stale, GB: stale, GC: stale}],
        ['every node sees C1 fresh', false, {GA: fresh, GB: fresh, GC: fresh}],
        ['every node reports an oracle that was never updated', true, {GA: 0, GB: 0, GC: 0}],
        ['GA reports the current time while GB and GC see C1 stale', true, {GA: now, GB: stale, GC: stale}],
        ['GA reports a time a year ahead while GB and GC see C1 stale', true, {GA: now + year, GB: stale, GC: stale}],
        ['GA reports a string while GB and GC see C1 stale', true, {GA: '"x"', GB: stale, GC: stale}],
        ['GA reports a fresh time as a numeric string while GB and GC see C1 stale', true, {GA: `"${fresh}"`, GB: stale, GC: stale}],
        ['GA reports 1e400 while GB and GC see C1 stale', true, {GA: '1e400', GB: stale, GC: stale}],
        ['GA alone reports C1 stale', false, {GA: stale, GB: fresh, GC: fresh}],
        ['two of three nodes see C1 stale', true, {GA: fresh, GB: stale, GC: stale}],
        ['the only two reporting nodes disagree', true, {GA: fresh, GB: stale}],
        ['the only two reporting nodes disagree, listed the other way round', true, {GA: stale, GB: fresh}]
    ])('%s: alert raised is %s', async (_, raised, reports) => {
        expect(await alertsAfterRound(reports)).toEqual(raised ? ['C1'] : [])
    })

    //GB fresh and GC stale split the honest vote, so each row shows whether GA's report was counted as a fresh vote
    test.each([
        ['a year ahead', now + year],
        ['one millisecond beyond the clock drift allowance', now + 5001],
        ['a fresh time sent as a string', `"${fresh}"`],
        ['a fractional time', fresh + 0.5],
        ['1e400', '1e400']
    ])('a report %s is discarded, not counted as a fresh vote', async (_, report) => {
        expect(await alertsAfterRound({GA: report, GB: fresh, GC: stale})).toEqual(['C1'])
    })

    //GB fresh alone is a majority of one, so each row shows whether GA's report was counted as a stale vote
    test.each([
        ['a negative time', -1],
        ['a string', '"x"'],
        ['null', 'null']
    ])('a report of %s is discarded, not counted as a stale vote', async (_, report) => {
        expect(await alertsAfterRound({GA: report, GB: fresh})).toEqual([])
    })

    test('a report within the clock drift allowance counts as a fresh vote', async () => {
        expect(await alertsAfterRound({GA: now + 5000, GB: now + 5000, GC: stale})).toEqual([])
    })

    //(timeframe + 20%) x 2, as before: a report exactly that old is still fresh, one millisecond older is stale
    test('the stale threshold keeps its boundary', async () => {
        const threshold = (timeframe + timeframe * .2) * 2
        expect(await alertsAfterRound({GA: now - threshold, GB: now - threshold, GC: now - threshold})).toEqual([])
        expect(await alertsAfterRound({GA: now - threshold - 1, GB: now - threshold - 1, GC: now - threshold - 1})).toEqual(['C1'])
    })

    //a legacy contract is serialised with oracleId and no type
    test('a legacy price oracle, which has no type, still raises it', async () => {
        expect(await alertsAfterRound({GA: stale, GB: stale, GC: stale}, {C1: {oracleId: 'C1', timeframe}})).toEqual(['C1'])
    })

    test('a legacy price oracle, which has no type, is served with the oracle type', async () => {
        await alertsAfterRound({GA: stale, GB: stale, GC: stale}, {C1: {oracleId: 'C1', timeframe}, B1: {type: 'oracle_beam', timeframe}})
        const {contractsInfo} = statisticsManager.__statistics
        expect(contractsInfo.C1.type).toBe('oracle')
        expect(contractsInfo.B1.type).toBe('oracle_beam')
    })

    test('contracts that are not price oracles never raise it', async () => {
        const contracts = {
            B1: {type: 'oracle_beam', timeframe},
            S1: {type: 'subscriptions'},
            D1: {type: 'dao'}
        }
        expect(await alertsAfterRound({GA: stale, GB: stale, GC: stale}, contracts)).toEqual([])
    })
})

//A price alert that flaps across the majority line - two reporting nodes that alternately disagree (a tie raises it)
//and agree the oracle is fresh - is cleared and raised again every other round. The mails go through the real
//NotificationsManager: clearing must not reset the 1 h throttle, or every re-raise mails every operator
describe('a price alert flapping across the majority line mails once per throttle window', () => {
    const NotificationsManager = require('../domain/notifications/notifications-manager')
    const start = 1700000000000
    const timeframe = 5 * 60 * 1000
    const {configManager} = container
    const {allNodePubkeys, getCurrentConfigs} = configManager
    const {getNodeConnection} = container.connectionManager
    const mockedNotifications = container.notificationsManager

    async function round(at, gbSeesFresh) {
        jest.setSystemTime(at)
        const fresh = at - 60 * 1000
        const stale = at - 60 * 60 * 1000
        const reports = {GA: fresh, GB: gbSeesFresh ? fresh : stale}
        container.connectionManager.getNodeConnection = pubkey => ({
            isReady: true,
            send: () => Promise.resolve({currentTime: at, currentConfigHash: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', oracleStatistics: {C1: {lastOracleTimestamp: reports[pubkey]}}})
        })
        await statisticsManager.__requestStatistics()
    }

    function priceAlertMails() {
        return container.emailProvider.sendToAll.mock.calls
            .filter(([, html]) => html.includes('Price update issue with oracle C1.'))
            .length
    }

    beforeAll(() => {
        configManager.allNodePubkeys = () => ['GA', 'GB']
        configManager.getCurrentConfigs = () => ({currentConfig: {hash: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', config: {config: {contracts: {C1: {type: 'oracle', timeframe}}}}}, pendingConfig: null})
        configManager.hasNode = pubkey => pubkey === 'GA' || pubkey === 'GB'
    })

    beforeEach(() => {
        jest.clearAllTimers()
        container.notificationsManager = new NotificationsManager()
        container.emailProvider.sendToAll.mockReset()
        container.emailProvider.sendToAll.mockResolvedValue(undefined)
        container.emailProvider.sendToPubkey.mockReset()
        container.emailProvider.sendToPubkey.mockResolvedValue(undefined)
        statisticsManager.__previousDedupKeys = new Set()
        statisticsManager.__issues = {nodeIssues: {}, clusterIssues: {}, oracleIssues: {}}
    })

    afterAll(() => {
        container.notificationsManager = mockedNotifications
        configManager.allNodePubkeys = allNodePubkeys
        configManager.getCurrentConfigs = getCurrentConfigs
        container.connectionManager.getNodeConnection = getNodeConnection
        delete configManager.hasNode
    })

    test('raised, cleared and raised again four times in eight minutes, it mails exactly once', async () => {
        for (let i = 0; i < 8; i++) {
            await round(start + i * 60 * 1000, i % 2 === 1)
            const raised = !!container.notificationsManager._peek('oracle:C1:PRICE_UPDATE_ISSUE')
            expect(raised && !container.notificationsManager._peek('oracle:C1:PRICE_UPDATE_ISSUE').cleared).toBe(i % 2 === 0)
        }

        expect(priceAlertMails()).toBe(1)
    })

    test('still flapping once the hour has passed, it mails a second time, and only then', async () => {
        for (let i = 0; i < 64; i++)
            await round(start + i * 60 * 1000, i % 2 === 1)

        expect(priceAlertMails()).toBe(2)
    })
})

describe('gateway metrics from one node cannot make the round\'s metrics document unsaveable', () => {
    const {isStorableGatewaysMetrics} = StatisticsManager
    const now = 1700000000000
    const nul = String.fromCharCode(0)
    //the shape nodes before v0.12.0-rc10 sent: host keys carry dots, and one error key is given a leading $ because
    //MongoDB stores that too
    const honestMetrics = {
        info: {gatewaysCount: 1, from: '2024-12-13T00:00:00.000Z', to: '2024-12-13T00:01:00.000Z'},
        metrics: [{
            totalCount: 2,
            slowResponseCount: 0,
            statusCodes: {200: 2},
            errors: {'$timeout of 5000ms exceeded.': 1},
            dataStreams: {
                'api.binance.com': {
                    urls: {'/api/v3/ticker/price?symbol=BTCUSDT': {count: 2, avgResponseTime: 312, slowResponseCount: 0, statusCodes: {200: 2}}},
                    statusCodes: {200: 2},
                    totalCount: 2,
                    slowResponseCount: 0
                }
            }
        }, 'n/a']
    }

    /**
     * @param {number} levels - how many objects deep the value is
     * @returns {object}
     */
    function nested(levels) {
        let value = 1
        for (let i = 0; i < levels; i++)
            value = {n: value}
        return value
    }

    /**
     * @param {number} bytes - BSON size the value must have where the round stores it
     * @returns {object}
     */
    function sized(bytes) {
        const overhead = BSON.calculateObjectSize({gatewaysMetrics: {pad: ''}})
        return {pad: 'x'.repeat(bytes - overhead)}
    }

    /**
     * @param {any} gatewaysMetrics - value the node sends
     * @returns {object}
     */
    function answering(gatewaysMetrics) {
        const frame = JSON.stringify({currentTime: now, oracleStatistics: {}, gatewaysMetrics})
        return {isReady: true, send: () => Promise.resolve(JSON.parse(frame))}
    }

    test('an honest node\'s metrics, dotted and $-prefixed keys included, and a node that sends none are storable', () => {
        expect(isStorableGatewaysMetrics(JSON.parse(JSON.stringify(honestMetrics)))).toBe(true)
        expect(isStorableGatewaysMetrics(undefined)).toBe(true)
    })

    test('a key holding a NUL byte is refused at any depth, a value holding one is not', () => {
        //a node's JSON.stringify escapes the byte, and the orchestrator's JSON.parse turns it back into a real NUL
        const topLevel = JSON.parse('{"gw\\u00001":1}')
        const deep = JSON.parse('{"metrics":[{"dataStreams":{"host\\u0000":1}}]}')
        expect(Object.keys(topLevel)).toEqual([`gw${nul}1`])
        expect(Object.keys(deep.metrics[0].dataStreams)).toEqual([`host${nul}`])
        expect(isStorableGatewaysMetrics(topLevel)).toBe(false)
        expect(isStorableGatewaysMetrics(deep)).toBe(false)
        expect(isStorableGatewaysMetrics(JSON.parse('{"value":"a\\u0000b"}'))).toBe(true)
    })

    test('16 levels of nesting are storable and 17 are not', () => {
        expect(isStorableGatewaysMetrics(nested(16))).toBe(true)
        expect(isStorableGatewaysMetrics(nested(17))).toBe(false)
        expect(isStorableGatewaysMetrics(JSON.parse('['.repeat(17) + ']'.repeat(17)))).toBe(false)
    })

    test('512 KiB of BSON is storable and one byte more is not', () => {
        expect(BSON.calculateObjectSize({gatewaysMetrics: sized(512 * 1024)})).toBe(512 * 1024)
        expect(isStorableGatewaysMetrics(sized(512 * 1024))).toBe(true)
        expect(isStorableGatewaysMetrics(sized(512 * 1024 + 1))).toBe(false)
    })

    test('a round keeps no metrics a node sends, honest or not', async () => {
        jest.clearAllTimers()
        jest.setSystemTime(now)
        container.connectionManager.getNodeConnection = pubkey => ({GA: answering({gw: 1}), GB: answering(honestMetrics)})[pubkey]
        await statisticsManager.__requestStatistics()
        expect(Object.values(statisticsManager.__gatewaysMetrics).every(value => value === undefined)).toBe(true)

        const poisoned = {isReady: true, send: () => Promise.resolve(JSON.parse(`{"currentTime":${now},"gatewaysMetrics":{"gw\\u0000":1}}`))}
        container.connectionManager.getNodeConnection = pubkey => ({GA: poisoned, GB: answering(honestMetrics)})[pubkey]
        await statisticsManager.__requestStatistics()
        expect(statisticsManager.__gatewaysMetrics.GA).toBeUndefined()
        expect(statisticsManager.__gatewaysMetrics.GB).toBeUndefined()
    })
})

//A key named "__proto__" in a node's frame is a real own property once JSON.parse has built it, and assigning it into a
//fresh object would run the prototype setter instead of storing it.
describe('a node\'s "__proto__" keys stay plain data', () => {
    const hash = 'e'.repeat(64)
    const frame = `{"currentTime":1700000000000,"oracleStatistics":{"__proto__":{"lastOracleTimestamp":5},"C1":{"lastOracleTimestamp":7}},"processedHashes":{"__proto__":["${hash}"],"C1":["${hash}"]}}`

    test('the fixture really carries own "__proto__" keys', () => {
        const parsed = JSON.parse(frame)
        expect(Object.keys(parsed.oracleStatistics)).toEqual(['__proto__', 'C1'])
        expect(Object.keys(parsed.processedHashes)).toEqual(['__proto__', 'C1'])
    })

    test('the normalizer keeps them as own entries and leaves the prototypes alone', () => {
        const {oracleStatistics, processedHashes} = normalizeNodeStatistics(JSON.parse(frame), {nodeKeys: new Set(), contracts: new Map([['__proto__', 'oracle'], ['C1', 'oracle']])})
        expect(Object.getPrototypeOf(oracleStatistics)).toBe(Object.prototype)
        expect(Object.getPrototypeOf(processedHashes)).toBe(Object.prototype)
        expect(Object.keys(oracleStatistics)).toEqual(['__proto__', 'C1'])
        expect(Object.keys(processedHashes)).toEqual(['__proto__', 'C1'])
        const enumerated = []
        //the same for...in __recordSignersForAllNodes runs, which also lists inherited keys
        //eslint-disable-next-line guard-for-in
        for (const contractId in processedHashes)
            enumerated.push(contractId)
        expect(enumerated).toEqual(['__proto__', 'C1'])
    })

    test('only a list of hashes ever reaches recordSigners', async () => {
        jest.clearAllTimers()
        jest.setSystemTime(1700000000000)
        container.txStatisticsManager.recordSigners.mockClear()
        container.connectionManager.getNodeConnection = pubkey => (pubkey === 'GA' ? {isReady: true, send: () => Promise.resolve(JSON.parse(frame))} : null)
        await statisticsManager.__requestStatistics()
        const calls = container.txStatisticsManager.recordSigners.mock.calls
        expect(calls.map(([contractId]) => contractId)).toEqual(['C1'])
        expect(calls.every(([, pubkey, hashes]) => pubkey === 'GA' && Array.isArray(hashes) && hashes[0] === hash)).toBe(true)
    })
})

describe('every contract type that has a timeline reaches getTimelines', () => {
    afterEach(() => {
        delete container.configManager.currentConfig
    })

    test('oracle, beam and subscriptions contracts are passed on, and a DAO is not', () => {
        container.txStatisticsManager.getTimelines.mockClear()
        const contracts = [
            {contractId: 'O1', type: 'oracle', timeframe: 300000},
            {contractId: 'B1', type: 'oracle_beam', timeframe: 60000},
            {contractId: 'S1', type: 'subscriptions'},
            {contractId: 'D1', type: 'dao'}
        ]
        container.configManager.currentConfig = {
            contracts: new Map(contracts.map(contract => [contract.contractId, contract])),
            priceHeartbeat: 3600000
        }

        statisticsManager.getStatistics()

        expect(container.txStatisticsManager.getTimelines).toHaveBeenCalledWith(contracts.slice(0, 3), {priceHeartbeat: 3600000})
    })
})

describe('getMetrics bounds its query parameters', () => {
    const MetricsModel = require('../persistence-layer/models/metrics-model')
    let cursor

    beforeEach(() => {
        //records what reaches Mongo: the chain getMetrics builds on MetricsModel.find()
        cursor = {sort: jest.fn(), limit: jest.fn(), skip: jest.fn()}
        cursor.sort.mockReturnValue(cursor)
        cursor.limit.mockReturnValue(cursor)
        cursor.skip.mockResolvedValue(['doc'])
        MetricsModel.find.mockReset()
        MetricsModel.find.mockReturnValue(cursor)
    })

    test('query strings are parsed, and the page size is capped at 100', async () => {
        expect(await statisticsManager.getMetrics({page: '3', limit: '1000000', sortOrder: 'asc'})).toEqual(['doc'])
        expect(cursor.sort).toHaveBeenCalledWith({_id: 1})
        expect(cursor.limit).toHaveBeenCalledWith(100)
        expect(cursor.skip).toHaveBeenCalledWith(200)
    })

    test('absent parameters fall back to the first page of ten, newest first', async () => {
        await statisticsManager.getMetrics({})
        expect(cursor.sort).toHaveBeenCalledWith({_id: -1})
        expect(cursor.limit).toHaveBeenCalledWith(10)
        expect(cursor.skip).toHaveBeenCalledWith(0)
    })

    test('a page below one is read as the first page', async () => {
        await statisticsManager.getMetrics({page: '-4', limit: '0'})
        expect(cursor.limit).toHaveBeenCalledWith(1)
        expect(cursor.skip).toHaveBeenCalledWith(0)
    })

    test('a parameter qs parsed into an object is refused before Mongo is queried', async () => {
        await expect(statisticsManager.getMetrics({limit: {$gt: 0}})).rejects.toThrow('Invalid pagination parameter')
        expect(MetricsModel.find).not.toHaveBeenCalled()
    })
})

describe('data fetch records in the statistics round', () => {
    const {DataFetchHistory} = require('../domain/statistics/data-fetch')
    const minute = 60 * 1000
    const now = 28_333_334 * minute + 30_000
    const {configManager, connectionManager} = container
    const {allNodePubkeys} = configManager
    const {getNodeConnection} = connectionManager
    const fetches = duration => [{source: 'exchanges', baseAsset: 'USD', records: [4, 3, 2, 1, 0].map(ago => ({timestamp: now - 30_000 - ago * minute, outcome: 'ok', duration}))}]
    const slowLine = 'exchanges: a fetch takes 45.0 s on this node and 6.0 s on the other nodes'
    const lateLine = 'exchanges: 5 of the last 5 fetches failed, were skipped or were late (0 failed, 0 skipped, 5 late)'
    const pointer = ' See Data fetch in the dashboard.'
    const fetchIssues = reported => reported.filter(issue => issue.type.startsWith('DATA_'))

    /**
     * Runs one round. Every answer goes through JSON, as a node's frame does
     * @param {Object<string, object>} answers - pubkey to the dataFetch field of its answer; undefined for a node on an older version
     * @param {Object<string, object>} [fields] - pubkey to other fields of its answer
     * @returns {Promise<object[]>} what the round reported to the notifications manager
     */
    async function round(answers, fields = {}) {
        configManager.allNodePubkeys = () => Object.keys(answers)
        connectionManager.getNodeConnection = pubkey => ({
            isReady: true,
            send: () => Promise.resolve(JSON.parse(JSON.stringify({currentTime: Date.now(), currentConfigHash: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', dataFetch: answers[pubkey], ...fields[pubkey]})))
        })
        container.notificationsManager.report.mockClear()
        await statisticsManager.__requestStatistics()
        return container.notificationsManager.report.mock.calls.map(([issue]) => issue)
    }

    beforeEach(() => {
        jest.clearAllTimers()
        jest.setSystemTime(now)
        statisticsManager.__previousDedupKeys = new Set()
        statisticsManager.__issues = {nodeIssues: {}, clusterIssues: {}, oracleIssues: {}}
        statisticsManager.__dataFetch = new DataFetchHistory()
    })

    afterAll(() => {
        configManager.allNodePubkeys = allNodePubkeys
        connectionManager.getNodeConnection = getNodeConnection
    })

    test('a node\'s answer is validated where its other fields are', () => {
        expect(normalize({currentTime: now, dataFetch: 'x'}).dataFetch).toBeNull()
        expect(normalize({currentTime: now}).dataFetch).toBeNull()
        const answer = {fetches: fetches(6000), gateways: {configured: 3, answering: 4}}
        expect(normalize({currentTime: now, dataFetch: answer}).dataFetch)
            .toEqual({fetches: fetches(6000), gateways: null})
    })

    test('the table is empty before the first round and is built by every round', async () => {
        expect(new StatisticsManager().getDataFetch()).toEqual({timestamp: 0, sections: []})
        jest.clearAllTimers() //the timers the new instance armed; clearing also puts the clock back
        jest.setSystemTime(now)
        await round({
            GA: {fetches: fetches(45_000), gateways: {configured: 3, answering: 1}},
            GB: {fetches: fetches(6000), gateways: null},
            GC: undefined
        })
        const rows = () => statisticsManager.getDataFetch().sections[0].rows.map(row => [row.pubkey, row.median, row.gateways])
        expect(statisticsManager.getDataFetch().timestamp).toBe(now)
        expect(rows()).toEqual([['GA', 45_000, {configured: 3, answering: 1}], ['GB', 6000, null], ['GC', null, null]])
        //the hour outlives a round in which a node sends nothing; its gateway numbers do not
        await round({GA: undefined, GB: undefined})
        expect(rows()).toEqual([['GA', 45_000, null], ['GB', 6000, null]])
    })

    test('the open statistics carry the issue lines and nothing else a node sent about its fetches; the mail names the gateways', async () => {
        const all = {configured: 3, answering: 3}
        const reported = await round({
            GA: {fetches: fetches(45_000), gateways: {configured: 3, answering: 1}},
            GB: {fetches: fetches(6000), gateways: all},
            GC: {fetches: fetches(6000), gateways: all},
            GD: undefined
        })
        const statistics = statisticsManager.getStatistics()
        expect(statistics.fetchIssues).toEqual({nodes: {GA: [slowLine, lateLine]}, cluster: []})
        for (const word of ['dataFetch', 'gateways', 'configured', 'answering', '"records"', '"duration"'])
            expect(JSON.stringify(statistics)).not.toContain(word)
        expect(Object.keys(statistics.nodeStatistics)).toEqual(['GA', 'GB', 'GC', 'GD'])
        expect(fetchIssues(reported)).toEqual([
            {
                category: 'node',
                scope: 'GA',
                type: 'DATA_FETCH_SLOW',
                dedupKey: 'node:GA:DATA_FETCH_SLOW',
                recipient: {kind: 'pubkey', pubkey: 'GA'},
                firstSeenAt: now,
                message: `Data fetch is slower than on the other nodes. ${slowLine}; gateways: 1 of 3 answering.${pointer}`
            },
            expect.objectContaining({dedupKey: 'node:GA:DATA_FETCH_FAILED', message: `Data fetches failed, were skipped or were late. ${lateLine}; gateways: 1 of 3 answering.${pointer}`})
        ])
    })

    test('a cluster fetch issue goes to every operator', async () => {
        const failing = {fetches: [{source: 'exchanges', baseAsset: 'USD', records: [{timestamp: now - 30_000, outcome: 'failed', duration: 90_000}]}], gateways: null}
        const line = 'exchanges: 2 of 3 reporting nodes had a failed, skipped or late fetch in the last 10 minutes'
        const reported = await round({GA: failing, GB: failing, GC: {fetches: fetches(6000), gateways: null}})
        expect(fetchIssues(reported)).toEqual([
            {category: 'cluster', type: 'DATA_SOURCE_FAILING', dedupKey: 'cluster:DATA_SOURCE_FAILING', recipient: {kind: 'all'}, firstSeenAt: now, message: `Data fetches fail on most nodes. ${line}.${pointer}`}
        ])
        expect(statisticsManager.getStatistics().fetchIssues).toEqual({nodes: {}, cluster: [line]})
    })

    test('an issue that stands keeps the time it was first seen and takes the newest text', async () => {
        const answers = duration => ({
            GA: {fetches: fetches(duration), gateways: null},
            GB: {fetches: fetches(6000), gateways: null},
            GC: {fetches: fetches(6000), gateways: null}
        })
        await round(answers(45_000))
        jest.setSystemTime(now + 20_000)
        const reported = await round(answers(50_000))
        expect(reported.find(issue => issue.dedupKey === 'node:GA:DATA_FETCH_SLOW')).toMatchObject({
            firstSeenAt: now,
            message: 'Data fetch is slower than on the other nodes. exchanges: a fetch takes 50.0 s on this node and 6.0 s on the other nodes.' + pointer
        })
    })

    test('nodes on an older version raise no fetch issue', async () => {
        expect(fetchIssues(await round({GA: undefined, GB: undefined}))).toEqual([])
        expect(statisticsManager.getStatistics().fetchIssues).toEqual({nodes: {}, cluster: []})
    })

    test('a round whose fetch judgement throws keeps the fetch issues, lines and table of the round before, and raises its other issues', async () => {
        const logger = require('../logger')
        const answers = {
            GA: {fetches: fetches(45_000), gateways: null},
            GB: {fetches: fetches(6000), gateways: null},
            GC: {fetches: fetches(6000), gateways: null}
        }
        const before = fetchIssues(await round(answers))
        const lines = statisticsManager.getStatistics().fetchIssues
        const table = statisticsManager.getDataFetch()
        expect(before.map(issue => issue.dedupKey)).toEqual(['node:GA:DATA_FETCH_SLOW', 'node:GA:DATA_FETCH_FAILED'])
        expect(lines.nodes.GA).toHaveLength(2)

        jest.setSystemTime(now + minute)
        const error = jest.spyOn(logger, 'error').mockImplementation(() => {})
        jest.spyOn(statisticsManager.__dataFetch, 'update').mockImplementationOnce(() => {
            throw new Error('history unusable')
        })
        try {
            //GB names a connection issue this round, which the fetch judgement has no part in
            const reported = await round({...answers, GA: {fetches: fetches(6000), gateways: null}}, {GB: {connectionIssues: ['peer down']}})
            expect(reported.map(issue => issue.dedupKey)).toContain('node:GB:CONNECTION_ISSUES')
            expect(fetchIssues(reported)).toEqual(before)
            expect(statisticsManager.getStatistics().fetchIssues).toEqual(lines)
            expect(statisticsManager.getDataFetch()).toEqual(table)
            expect(statisticsManager.getDataFetch().timestamp).toBe(now)
            expect(error).toHaveBeenCalledWith(expect.stringContaining('history unusable'))
            expect(container.notificationsManager.flush).toHaveBeenCalled()
        } finally {
            error.mockRestore()
        }
    })

    test('a node that left the config is gone from the lines and the table, and one that joined has a row without records', async () => {
        await round({
            GA: {fetches: fetches(45_000), gateways: null},
            GB: {fetches: fetches(6000), gateways: null},
            GC: {fetches: fetches(6000), gateways: null}
        })
        expect(Object.keys(statisticsManager.getStatistics().fetchIssues.nodes)).toEqual(['GA'])
        jest.setSystemTime(now + minute)
        await round({GB: {fetches: fetches(6000), gateways: null}, GC: {fetches: fetches(6000), gateways: null}, GD: undefined})
        expect(statisticsManager.getStatistics().fetchIssues).toEqual({nodes: {}, cluster: []})
        const [section] = statisticsManager.getDataFetch().sections
        expect(section.rows.map(row => row.pubkey)).toEqual(['GB', 'GC', 'GD'])
        expect(section.rows[2]).toEqual({pubkey: 'GD', last: null, median: null, slowest: null, failed: null, late: null, issue: false, gateways: null})
    })

    test('an empty config raises no fetch issue and builds an empty table', async () => {
        await round({GA: {fetches: fetches(6000), gateways: null}})
        jest.setSystemTime(now + minute)
        const reported = await round({})
        expect(fetchIssues(reported)).toEqual([])
        expect(statisticsManager.getStatistics().fetchIssues).toEqual({nodes: {}, cluster: []})
        expect(statisticsManager.getDataFetch()).toEqual({timestamp: now + minute, sections: []})
        expect(statisticsManager.__statistics.currentTimestamp).toBe(now + minute)
    })
})

//The failing rule has two forms: the cluster line while more than half of the reporting nodes are affected, and each
//affected node's own line otherwise. A node's failed issue stays alive while the cluster line covers it, so its
//first-seen time and its mail throttle survive the turns the two forms take. The mails go through the real
//NotificationsManager
describe('a failing fetch is mailed whichever form of the rule shows it', () => {
    const NotificationsManager = require('../domain/notifications/notifications-manager')
    const {DataFetchHistory} = require('../domain/statistics/data-fetch')
    const minute = 60 * 1000
    const start = 28_333_334 * minute + 30_000 //every round runs 30 s into its minute
    const seven = ['GA', 'GB', 'GC', 'GD', 'GE', 'GF', 'GG']
    const failedHeading = 'Data fetches failed, were skipped or were late.'
    const failingHeading = 'Data fetches fail on most nodes.'
    const fails = {outcome: 'failed', duration: 2000}
    const fine = {outcome: 'ok', duration: 6000}
    const late = {outcome: 'ok', duration: 30_000}
    const fiveOfSevenFail = pubkey => (['GA', 'GB', 'GC', 'GD', 'GE'].includes(pubkey) ? fails : fine)
    const {configManager, connectionManager} = container
    const {allNodePubkeys} = configManager
    const {getNodeConnection} = connectionManager
    const mockedNotifications = container.notificationsManager
    let mails

    /**
     * Runs the statistics round of one minute. Each node answers with the last five of its records, as a node does
     * @param {number} at - minutes since the first round
     * @param {function} outcome - (pubkey, minute) to the outcome and duration of that node's fetch in that minute
     * @returns {Promise<void>}
     */
    async function round(at, outcome) {
        const now = start + at * minute
        jest.setSystemTime(now)
        connectionManager.getNodeConnection = pubkey => ({
            isReady: true,
            send: () => {
                const records = []
                for (let m = Math.max(0, at - 4); m <= at; m++)
                    records.push({timestamp: start - 30_000 + m * minute, ...outcome(pubkey, m)})
                const dataFetch = {fetches: [{source: 'exchanges', baseAsset: 'USD', records}], gateways: null}
                return Promise.resolve(JSON.parse(JSON.stringify({currentTime: now, currentConfigHash: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', dataFetch})))
            }
        })
        await statisticsManager.__requestStatistics()
    }

    /**
     * @param {string} heading - the heading of the issue in the mail
     * @returns {Array<[string, number]>} recipient and minute of every mail that carries the issue
     */
    function mailed(heading) {
        return mails.filter(mail => mail.html.includes(heading)).map(({to, at}) => [to, at])
    }

    function recordMail(to, html) {
        mails.push({to, at: (Date.now() - start) / minute, html})
        return Promise.resolve()
    }

    beforeAll(() => {
        configManager.allNodePubkeys = () => seven
        configManager.hasNode = pubkey => seven.includes(pubkey)
    })

    beforeEach(() => {
        jest.clearAllTimers()
        mails = []
        container.notificationsManager = new NotificationsManager()
        container.emailProvider.sendToPubkey.mockReset()
        container.emailProvider.sendToPubkey.mockImplementation((pubkey, subject, html) => recordMail(pubkey, html))
        container.emailProvider.sendToAll.mockReset()
        container.emailProvider.sendToAll.mockImplementation((subject, html) => recordMail('all', html))
        statisticsManager.__previousDedupKeys = new Set()
        statisticsManager.__issues = {nodeIssues: {}, clusterIssues: {}, oracleIssues: {}}
        statisticsManager.__dataFetch = new DataFetchHistory()
    })

    afterAll(() => {
        container.notificationsManager = mockedNotifications
        configManager.allNodePubkeys = allNodePubkeys
        connectionManager.getNodeConnection = getNodeConnection
        delete configManager.hasNode
    })

    test('a node that fails all the time is mailed although the cluster form keeps taking its place', async () => {
        //GA, GB and GC fail every minute. GD to GG fetch in 6 s and are late once an hour each, 15 minutes apart, so
        //four of the seven nodes are affected for 10 minutes in every 15, and three for the other 5
        const lateAt = {GD: 0, GE: 15, GF: 30, GG: 45}
        const outcome = (pubkey, m) => {
            if (!(pubkey in lateAt))
                return fails
            return m % 60 === lateAt[pubkey] ? late : fine
        }
        const forms = []
        for (let at = 0; at < 180; at++) {
            await round(at, outcome)
            const {nodes, cluster} = statisticsManager.getStatistics().fetchIssues
            forms.push(cluster.length ? 'cluster' : Object.keys(nodes).join())
        }
        //the cluster line at minutes 0 to 9 of every quarter hour, the lines of GA, GB and GC at minutes 10 to 14
        const quarter = [...new Array(10).fill('cluster'), ...new Array(5).fill('GA,GB,GC')]
        expect(forms).toEqual(new Array(12).fill(quarter).flat())

        //once each, at the first minute their own line stands after an hour of being affected
        expect(mailed(failedHeading).sort()).toEqual([['GA', 70], ['GB', 70], ['GC', 70]])
        expect(mailed(failingHeading)).toEqual([])
    })

    test('a failing source is mailed once it has stood for an hour, and the nodes it covers are not mailed meanwhile', async () => {
        for (let at = 0; at < 90; at++)
            await round(at, fiveOfSevenFail)
        expect(mailed(failingHeading)).toEqual([['all', 60]])
        expect(mailed(failedHeading)).toEqual([])
    })

    test('when the source recovers for most nodes, a node that kept failing is mailed in the next round', async () => {
        //a node writes each record once: GB to GE recover from minute 90 on, and their earlier records stay failed
        const outcome = (pubkey, m) => (pubkey === 'GA' || m < 90 ? fiveOfSevenFail(pubkey) : fine)
        let ownLineFrom = null
        for (let at = 0; at < 120; at++) {
            await round(at, outcome)
            if (ownLineFrom === null && statisticsManager.getStatistics().fetchIssues.nodes.GA)
                ownLineFrom = at
        }
        //the last failed fetch of GB to GE, at minute 89, leaves the 10-minute window at minute 99
        expect(ownLineFrom).toBe(99)
        expect(mailed(failedHeading)).toEqual([['GA', 99]])
        expect(mailed(failingHeading)).toEqual([['all', 60]])
    })

    test('a covered issue is not in the open statistics', async () => {
        await round(0, fiveOfSevenFail)
        const statistics = statisticsManager.getStatistics()
        expect(statistics.fetchIssues).toEqual({
            nodes: {},
            cluster: ['exchanges: 5 of 7 reporting nodes had a failed, skipped or late fetch in the last 10 minutes']
        })
        expect(JSON.stringify(statistics)).not.toContain('DATA_FETCH_FAILED')
        //held to keep its clock, and handed to nobody
        expect(statisticsManager.__issues.nodeIssues.GA.DATA_FETCH_FAILED).toMatchObject({covered: true, timestamp: start})
        expect(container.notificationsManager._peek('node:GA:DATA_FETCH_FAILED')).toBeUndefined()
        expect(container.notificationsManager._peek('cluster:DATA_SOURCE_FAILING')).toBeDefined()
    })
})

afterAll(() => {
    jest.clearAllTimers()
})

describe('config issues follow the operator\'s approval', () => {
    const {collectIssues} = require('../domain/statistics/statistics-manager')
    const approved = pubkey => ({pubkey, rejected: false})
    const rejected = pubkey => ({pubkey, rejected: true})
    const runs = (currentConfigHash, pendingConfigHash = null) =>
        ({currentConfigHash, pendingConfigHash, connectionIssues: [], timeshift: 0, oracleStatistics: {}})

    /**
     * @param {object[]} currentSignatures - votes on the current config
     * @param {object[]} [pendingSignatures] - votes on the pending update; none when left out
     * @param {string} [pendingStatus] - status of the pending update
     * @returns {object} what configManager.getCurrentConfigs() returns
     */
    function configs(currentSignatures, pendingSignatures, pendingStatus = 'pending') {
        const entry = (hash, signatures, status) => ({hash, config: {config: {contracts: {}}, signatures, status, timestamp: Date.now()}})
        return {
            currentConfig: entry('CURRENT', currentSignatures, 'applied'),
            pendingConfig: pendingSignatures ? entry('NEXT', pendingSignatures, pendingStatus) : null
        }
    }

    const issuesOf = (stats, configData) => collectIssues({GA: stats}, configData).nodeIssues.GA

    test('a node behind whose operator has not approved the current config is asked to approve it', () => {
        for (const signatures of [[approved('GB')], [approved('GB'), rejected('GA')]]) {
            const issues = issuesOf(runs('OLD'), configs(signatures))
            expect(Object.keys(issues)).toEqual(['CONFIG_NOT_APPROVED'])
            expect(issues.CONFIG_NOT_APPROVED.message)
                .toBe('Node does not run the current config. Approve the current config in the dashboard; the node takes it only with your approval.')
        }
    })

    test('a node behind although its operator approved the current config is pointed at its log', () => {
        const issues = issuesOf(runs('OLD'), configs([approved('GB'), approved('GA')]))
        expect(Object.keys(issues)).toEqual(['WRONG_CONFIG'])
        expect(issues.WRONG_CONFIG.message)
            .toBe('Node does not run the current config although you approved it. Check the node log: it says why the node refused the config.')
    })

    test('a node on the current config raises neither, whether or not its operator approved it', () => {
        expect(issuesOf(runs('CURRENT'), configs([approved('GB')]))).toEqual({})
        expect(issuesOf(runs('CURRENT'), configs([approved('GB'), approved('GA')]))).toEqual({})
    })

    test('a pending update is an issue only for a node whose operator approved it and that does not hold it', () => {
        const current = [approved('GA'), approved('GB')]
        expect(issuesOf(runs('CURRENT'), configs(current, [approved('GB'), approved('GC')]))).toEqual({})
        expect(issuesOf(runs('CURRENT'), configs(current, [approved('GB'), approved('GC'), rejected('GA')]))).toEqual({})
        expect(issuesOf(runs('CURRENT', 'NEXT'), configs(current, [approved('GA'), approved('GB')]))).toEqual({})
        expect(issuesOf(runs('CURRENT'), configs(current, [approved('GA')], 'voting'))).toEqual({})

        const issues = issuesOf(runs('CURRENT'), configs(current, [approved('GA'), approved('GB')]))
        expect(Object.keys(issues)).toEqual(['WRONG_PENDING_CONFIG'])
        expect(issues.WRONG_PENDING_CONFIG.message)
            .toBe('Node does not hold the pending update although you approved it. Check the node log: it says why the node did not schedule the update.')
    })

    test('a current config without signatures asks the node that does not run it for an approval', () => {
        const configData = configs([])
        delete configData.currentConfig.config.signatures
        expect(Object.keys(issuesOf(runs('OLD'), configData))).toEqual(['CONFIG_NOT_APPROVED'])
        expect(issuesOf(runs('CURRENT'), configData)).toEqual({})
    })

    test('without a current config no config issue is raised', () => {
        const configData = {currentConfig: null, pendingConfig: null}
        expect(issuesOf(runs('OLD'), configData)).toEqual({})
        expect(collectIssues({GA: runs(null)}, configData).oracleIssues).toEqual({})
    })

    test('a pending config of null raises no pending issue', () => {
        const configData = configs([approved('GA')])
        expect(configData.pendingConfig).toBeNull()
        expect(issuesOf(runs('CURRENT'), configData)).toEqual({})
        expect(issuesOf(runs('CURRENT', 'NEXT'), configData)).toEqual({})
        expect(collectIssues({GA: runs('CURRENT', 'NEXT')}, configData).clusterIssues).toEqual({})
    })
})

describe('an approved update that is not applied after its switch time', () => {
    const {collectIssues} = require('../domain/statistics/statistics-manager')
    const realNow = Date.now()
    const switchTime = Date.UTC(2026, 11, 9, 14, 0)
    const expirationDate = Date.UTC(2026, 11, 16, 9, 30)

    /**
     * @param {string} status - status of the update
     * @returns {object} what configManager.getCurrentConfigs() returns while the update is open
     */
    function withUpdate(status) {
        return {
            currentConfig: {hash: 'CURRENT', config: {config: {contracts: {}}, signatures: [], status: 'applied', timestamp: 0}},
            pendingConfig: {hash: 'NEXT', config: {config: {contracts: {}}, signatures: [], status, timestamp: switchTime, expirationDate}}
        }
    }

    function clusterIssuesAt(time, configData) {
        jest.setSystemTime(time)
        return collectIssues({}, configData).clusterIssues
    }

    afterAll(() => jest.setSystemTime(realNow))

    test('is a cluster issue from its switch time on, with the switch time and the expiration date in its text', () => {
        expect(clusterIssuesAt(switchTime, withUpdate('pending'))).toEqual({})

        const issues = clusterIssuesAt(switchTime + 1, withUpdate('pending'))
        expect(Object.keys(issues)).toEqual(['CLUSTER_UPDATE_ISSUE'])
        expect(issues.CLUSTER_UPDATE_ISSUE.message).toBe('The approved update scheduled for 2026-12-09 14:00 UTC is still not applied. '
            + 'The cluster tries it again every 2 minutes until it expires at 2026-12-16 09:30 UTC. '
            + 'Check that the nodes of the operators who approved it are online: a node takes part only with its operator\'s approval.')
        expect(issues.CLUSTER_UPDATE_ISSUE.timestamp).toBe(switchTime + 1)
    })

    test('a proposal still in voting is none, however far behind its timestamp lies', () => {
        expect(clusterIssuesAt(switchTime + 24 * 60 * 60 * 1000, withUpdate('voting'))).toEqual({})
    })

    test('an expiration date that is not a number does not stop the round', () => {
        const configData = withUpdate('pending')
        configData.pendingConfig.config.expirationDate = String(expirationDate)
        expect(clusterIssuesAt(switchTime + 1, configData).CLUSTER_UPDATE_ISSUE.message).toContain('until it expires at 2026-12-16 09:30 UTC.')
        configData.pendingConfig.config.expirationDate = 'soon'
        expect(clusterIssuesAt(switchTime + 1, configData).CLUSTER_UPDATE_ISSUE.message).toContain('until it expires at soon.')
    })

    describe('when it allows early submission', () => {
        const approved = pubkey => ({pubkey, rejected: false})
        const rejected = pubkey => ({pubkey, rejected: true})
        const nodes = pubkeys => Object.fromEntries(pubkeys.map(pubkey => [pubkey, {pubkey}]))
        const twoDaysEarly = switchTime - 2 * 24 * 60 * 60 * 1000

        /**
         * @param {object[]} signatures - votes on the update
         * @param {{allowEarlySubmission: boolean, minDate: number}} [options] - what the update says about its time
         * @returns {object} a cluster of GA, GB and GC with an update open that removes GC and adds GD
         */
        function earlyUpdate(signatures, {allowEarlySubmission = true, minDate = 0} = {}) {
            const configData = withUpdate('pending')
            configData.currentConfig.config.config.nodes = nodes(['GA', 'GB', 'GC'])
            Object.assign(configData.pendingConfig.config, {signatures, allowEarlySubmission})
            Object.assign(configData.pendingConfig.config.config, {nodes: nodes(['GA', 'GB', 'GD']), minDate})
            return configData
        }

        test('it is a cluster issue before its switch time once every node that stays has signed, and the text says why', () => {
            const issues = clusterIssuesAt(twoDaysEarly, earlyUpdate([approved('GA'), approved('GB')]))
            expect(Object.keys(issues)).toEqual(['CLUSTER_UPDATE_ISSUE'])
            expect(issues.CLUSTER_UPDATE_ISSUE.message)
                .toBe('The update scheduled for 2026-12-09 14:00 UTC allows early submission and has every signature it needs, and it is still not applied. '
                    + 'The cluster tries it again every 2 minutes until it expires at 2026-12-16 09:30 UTC. '
                    + 'Check that the nodes of the operators who approved it are online: a node takes part only with its operator\'s approval.')
        })

        test('it is none before its switch time while a node that stays has not signed or has withdrawn', () => {
            expect(clusterIssuesAt(twoDaysEarly, earlyUpdate([approved('GA')]))).toEqual({})
            expect(clusterIssuesAt(twoDaysEarly, earlyUpdate([approved('GA'), rejected('GB')]))).toEqual({})
            //GC leaves with the update, so its signature does not stand in for GB's
            expect(clusterIssuesAt(twoDaysEarly, earlyUpdate([approved('GA'), approved('GC')]))).toEqual({})
        })

        test('it is none before the minimum date the operators signed', () => {
            const configData = earlyUpdate([approved('GA'), approved('GB')], {minDate: twoDaysEarly + 1000})
            expect(clusterIssuesAt(twoDaysEarly, configData)).toEqual({})
            expect(Object.keys(clusterIssuesAt(twoDaysEarly + 1000, configData))).toEqual(['CLUSTER_UPDATE_ISSUE'])
        })

        test('an update that does not allow it is none before its switch time, whoever signed', () => {
            const configData = earlyUpdate([approved('GA'), approved('GB')], {allowEarlySubmission: false})
            expect(clusterIssuesAt(twoDaysEarly, configData)).toEqual({})
        })

        test('past its switch time it reads as any update that is late', () => {
            const issues = clusterIssuesAt(switchTime + 1, earlyUpdate([approved('GA'), approved('GB')]))
            expect(issues.CLUSTER_UPDATE_ISSUE.message).toMatch(/^The approved update scheduled for 2026-12-09 14:00 UTC is still not applied\. /)
        })
    })
})
