/*eslint-disable no-undef */
jest.mock('../logger', () => ({info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), trace: jest.fn()}))
jest.mock('../domain/container', () => ({
    appConfig: {monitoringKey: 'GMONITOR'},
    configManager: {allNodePubkeys: () => ['GA'], getCurrentConfigs: () => ({currentConfig: null, pendingConfig: null})},
    connectionManager: {getNodeConnection: () => null, remove: jest.fn()},
    handlersManager: {handle: jest.fn()},
    emailProvider: {sendToPubkey: jest.fn(), sendToAll: jest.fn()},
    notificationsManager: {report: jest.fn(), clear: jest.fn(), flush: jest.fn().mockResolvedValue(undefined)},
    txStatisticsManager: {recordSigners: jest.fn(), getTimelines: jest.fn().mockReturnValue({})}
}))
jest.mock('../persistence-layer/models/metrics-model', () => ({deleteMany: () => ({}), save: async () => {}, find: jest.fn()}))

const logger = require('../logger')
const container = require('../domain/container')
const StatisticsManager = require('../domain/statistics/statistics-manager')
const IncomingChannel = require('../server/ws/incoming-channel')
const MessageTypes = require('../server/ws/handlers/message-types')
const {makeFakeSocket} = require('./helpers/fake-socket')

describe('a node error text is cut in the log', () => {
    beforeEach(() => jest.useFakeTimers({doNotFake: ['setImmediate', 'nextTick']}))
    afterEach(() => {
        jest.clearAllTimers() //the round arms the next one
        jest.useRealTimers()
    })

    test('one log line carries the node text cut to 512 characters with the mark', async () => {
        const ws = makeFakeSocket()
        const channel = new IncomingChannel(ws, 'GA', true)
        channel.validated()
        container.connectionManager.getNodeConnection = () => channel
        const manager = new StatisticsManager()

        const round = manager.__requestStatistics()
        await new Promise(resolve => setImmediate(resolve))
        const {requestId} = JSON.parse(ws.send.mock.calls[0][0])
        const longText = 'x'.repeat(5000)
        ws.__emit('message', JSON.stringify({type: MessageTypes.ERROR, responseId: requestId, error: longText}))
        await round

        expect(logger.error).toHaveBeenCalledTimes(1)
        const line = logger.error.mock.calls[0][0]
        const prefix = 'Error requesting statistics from node GA: '
        expect(line.startsWith(prefix)).toBe(true)
        const nodeText = line.slice(prefix.length)
        expect(nodeText.length).toBeLessThanOrEqual(512 + ' [cut]'.length)
        expect(nodeText.endsWith(' [cut]')).toBe(true)
        channel.close(1000, 'test', true)
    })
})
