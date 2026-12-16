/*eslint-disable no-undef */
jest.mock('../logger', () => ({info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), trace: jest.fn()}))
jest.mock('../domain/container', () => ({
    appConfig: {monitoringKey: 'GMONITOR'},
    configManager: {allNodePubkeys: () => ['GA'], getCurrentConfigs: () => ({currentConfig: null, pendingConfig: null})},
    connectionManager: {getNodeConnection: jest.fn(), remove: jest.fn()},
    handlersManager: {handle: jest.fn()},
    emailProvider: {sendToPubkey: jest.fn(), sendToAll: jest.fn()},
    notificationsManager: {report: jest.fn(), clear: jest.fn(), flush: jest.fn().mockResolvedValue(undefined)},
    txStatisticsManager: {recordSigners: jest.fn(), getTimelines: jest.fn().mockReturnValue({})}
}))
jest.mock('../persistence-layer/models/metrics-model', () => ({deleteMany: () => ({}), save: async () => {}, find: jest.fn()}))

const container = require('../domain/container')
const StatisticsManager = require('../domain/statistics/statistics-manager')

describe('the config hash each node reports', () => {
    let manager
    let answer
    beforeEach(() => {
        jest.useFakeTimers({doNotFake: ['setImmediate', 'nextTick']})
        jest.setSystemTime(1800000000000)
        container.connectionManager.getNodeConnection.mockReturnValue({isReady: true, send: jest.fn(() => answer())})
        manager = new StatisticsManager()
    })
    afterEach(() => {
        jest.clearAllTimers() //the manager and each round arm the next one
        jest.useRealTimers()
    })

    const valid = hash => () => Promise.resolve({currentTime: Date.now(), currentConfigHash: hash})

    test('a valid answer sets the report with its arrival time', async () => {
        answer = valid('1'.repeat(64))
        await manager.__requestStatistics()

        expect(manager.getConfigHashReports().get('GA')).toEqual({currentConfigHash: '1'.repeat(64), receivedAt: 1800000000000})
    })

    test('an invalid answer does not replace the previous report', async () => {
        answer = valid('1'.repeat(64))
        await manager.__requestStatistics()
        jest.setSystemTime(1800000060000)
        answer = () => Promise.resolve({currentConfigHash: '2'.repeat(64)}) //no current time
        await manager.__requestStatistics()

        expect(manager.getConfigHashReports().get('GA')).toEqual({currentConfigHash: '1'.repeat(64), receivedAt: 1800000000000})
    })

    test('a node that does not answer keeps its last report', async () => {
        answer = valid('1'.repeat(64))
        await manager.__requestStatistics()
        jest.setSystemTime(1800000060000)
        container.connectionManager.getNodeConnection.mockReturnValue(null)
        await manager.__requestStatistics()

        expect(manager.getConfigHashReports().get('GA')).toEqual({currentConfigHash: '1'.repeat(64), receivedAt: 1800000000000})
    })
})
