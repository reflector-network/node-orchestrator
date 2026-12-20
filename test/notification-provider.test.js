/*eslint-disable no-undef */
jest.mock('../logger', () => ({error: jest.fn(), info: jest.fn(), debug: jest.fn(), warn: jest.fn()}))

const {Keypair} = require('@stellar/stellar-sdk')
const logger = require('../logger')
const container = require('../domain/container')
const notificationProvider = require('../domain/notification-provider')
const ChannelBase = require('../server/ws/channel-base')
const IncomingChannel = require('../server/ws/incoming-channel')
const ChannelTypes = require('../server/ws/channel-types')
const MessageTypes = require('../server/ws/handlers/message-types')
const {makeFakeSocket} = require('./helpers/fake-socket')

function makeChannel(isReady) {
    return {isReady, send: jest.fn((message) => Promise.resolve(message))}
}

describe('notificationProvider', () => {
    test('notify sends only to ready channels, each with its own message copy', async () => {
        const ready1 = makeChannel(true)
        const ready2 = makeChannel(true)
        const notReady = makeChannel(false)
        container.connectionManager = {all: jest.fn(() => [ready1, notReady, ready2])}
        const message = {type: 3, data: {x: 1}}

        await notificationProvider.notify(message, ChannelTypes.INCOMING)

        expect(container.connectionManager.all).toHaveBeenCalledWith(ChannelTypes.INCOMING)
        expect(notReady.send).not.toHaveBeenCalled()
        expect(ready1.send).toHaveBeenCalledTimes(1)
        expect(ready2.send).toHaveBeenCalledTimes(1)
        const sent1 = ready1.send.mock.calls[0][0]
        const sent2 = ready2.send.mock.calls[0][0]
        expect(sent1).toEqual(message)
        expect(sent1).not.toBe(message)
        expect(sent1).not.toBe(sent2)
    })

    test('notifyNode skips a node whose channel is not ready', async () => {
        const channel = makeChannel(false)
        container.connectionManager = {getNodeConnection: jest.fn(() => channel)}

        await notificationProvider.notifyNode({type: 3}, 'GA')

        expect(channel.send).not.toHaveBeenCalled()
    })

    test('notifyNode sends a copy to a ready node channel', async () => {
        const channel = makeChannel(true)
        container.connectionManager = {getNodeConnection: jest.fn(() => channel)}
        const message = {type: 3, data: {}}

        await notificationProvider.notifyNode(message, 'GA')

        expect(channel.send).toHaveBeenCalledTimes(1)
        expect(channel.send.mock.calls[0][0]).toEqual(message)
        expect(channel.send.mock.calls[0][0]).not.toBe(message)
    })
})

describe('notificationProvider and the send limit', () => {
    let channels

    beforeEach(() => {
        jest.useFakeTimers()
        channels = []
        logger.error.mockClear()
    })

    afterEach(() => {
        for (const channel of channels)
            channel.close(1000, 'test', true)
        jest.clearAllTimers()
        jest.useRealTimers()
    })

    /**
     * @param {number} bufferedAmount - bytes the socket holds unsent
     * @returns {IncomingChannel} a validated node channel
     */
    function openChannel(bufferedAmount) {
        const ws = makeFakeSocket()
        ws.bufferedAmount = bufferedAmount
        const channel = new IncomingChannel(ws, Keypair.random().publicKey(), true)
        channel.validated()
        channels.push(channel)
        return channel
    }

    test('a broadcast skips a socket over the limit and still reaches the others', async () => {
        const behind = openChannel(ChannelBase.maxUnsentBytes + 1)
        const reading = openChannel(0)
        container.connectionManager = {all: jest.fn(() => [behind, reading]), remove: jest.fn()}

        const done = notificationProvider.notify({type: MessageTypes.CONFIG, data: {}}, ChannelTypes.INCOMING)
        expect(behind.__ws.send).not.toHaveBeenCalled()
        expect(reading.__ws.send).toHaveBeenCalledTimes(1)
        const {requestId} = JSON.parse(reading.__ws.send.mock.calls[0][0])
        reading.__ws.__emit('message', JSON.stringify({type: MessageTypes.OK, responseId: requestId}))

        await expect(done).resolves.toBeUndefined()
    })

    test('notifyNode logs a message skipped for the limit and does not throw', async () => {
        const behind = openChannel(ChannelBase.maxUnsentBytes + 1)
        container.connectionManager = {getNodeConnection: jest.fn(() => behind), remove: jest.fn()}

        await expect(notificationProvider.notifyNode({type: MessageTypes.CONFIG, data: {}}, behind.pubkey)).resolves.toBeUndefined()

        expect(behind.__ws.send).not.toHaveBeenCalled()
        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Too much unsent data'))
    })
})
