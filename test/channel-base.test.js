/*eslint-disable no-undef */
const WebSocket = require('ws')
const container = require('../domain/container')
const ChannelBase = require('../server/ws/channel-base')
const IncomingChannel = require('../server/ws/incoming-channel')
const MessageTypes = require('../server/ws/handlers/message-types')
const {makeFakeSocket} = require('./helpers/fake-socket')

const PUBKEY = 'GABCDEF'

describe('ChannelBase pending requests', () => {
    beforeEach(() => {
        jest.useFakeTimers()
        container.handlersManager = {handle: jest.fn(() => undefined)}
        container.connectionManager = {remove: jest.fn()}
    })

    afterEach(() => {
        jest.clearAllTimers()
        jest.useRealTimers()
    })

    test('rejects the pending request when the response handler throws', async () => {
        container.handlersManager.handle = jest.fn(() => {
            throw new Error('Invalid signature')
        })
        const ws = makeFakeSocket()
        const channel = new IncomingChannel(ws, PUBKEY, true)

        const pending = channel.send({type: MessageTypes.HANDSHAKE_REQUEST, data: {payload: channel.authPayload}})
        const {requestId} = JSON.parse(ws.send.mock.calls[0][0])
        ws.__emit('message', JSON.stringify({type: MessageTypes.HANDSHAKE_RESPONSE, responseId: requestId, data: {signature: '00'}}))

        await expect(pending).rejects.toThrow('Invalid signature')
        expect(channel.isValidated).toBe(false)
        channel.close(1000, 'test', true)
    })

    test('an ERROR answer becomes an error of at most 512 characters with a mark', async () => {
        const ws = makeFakeSocket()
        const channel = new IncomingChannel(ws, PUBKEY, true)

        const pending = channel.send({type: MessageTypes.HANDSHAKE_REQUEST, data: {payload: channel.authPayload}})
        const {requestId} = JSON.parse(ws.send.mock.calls[0][0])
        ws.__emit('message', JSON.stringify({type: MessageTypes.ERROR, responseId: requestId, error: 'y'.repeat(5000)}))

        const error = await pending.catch(e => e)
        expect(error.isPeerError).toBe(true)
        expect(error.message).toBe('y'.repeat(512) + ' [cut]')
        channel.close(1000, 'test', true)
    })

    test('a private key that straddles 512 characters in a node error leaves no body in the Error', async () => {
        const {generateKeyPairSync} = require('crypto')
        const key = generateKeyPairSync('rsa', {
            modulusLength: 2048,
            privateKeyEncoding: {type: 'pkcs1', format: 'pem'},
            publicKeyEncoding: {type: 'pkcs1', format: 'pem'}
        }).privateKey.trim()
        const ws = makeFakeSocket()
        const channel = new IncomingChannel(ws, PUBKEY, true)

        const pending = channel.send({type: MessageTypes.HANDSHAKE_REQUEST, data: {payload: channel.authPayload}})
        const {requestId} = JSON.parse(ws.send.mock.calls[0][0])
        ws.__emit('message', JSON.stringify({type: MessageTypes.ERROR, responseId: requestId, error: 'z'.repeat(400) + key + 'z'.repeat(2000)}))

        const error = await pending.catch(e => e)
        for (const line of key.split('\n').slice(1, -1))
            expect(error.message).not.toContain(line)
        expect(error.message.endsWith(' [cut]')).toBe(true)
        channel.close(1000, 'test', true)
    })

    test('a secret seed that straddles 512 characters leaves no 10-character run', () => {
        const {Keypair} = require('@stellar/stellar-sdk')
        const {cutPeerText} = require('../server/errors')
        const seed = Keypair.random().secret()
        const result = cutPeerText('a'.repeat(512 - 21) + ' ' + seed + ' ' + 'b'.repeat(600))
        for (let i = 0; i + 10 <= seed.length; i++)
            expect(result).not.toContain(seed.substring(i, i + 10))
        expect(cutPeerText(result)).toBe(result)
    })

    test('a seed that straddles 1,024 after a long URL path leaves no 10-character run', () => {
        const {Keypair} = require('@stellar/stellar-sdk')
        const {cutPeerText} = require('../server/errors')
        const seed = Keypair.random().secret()
        const head = 'https://h/' + 'p'.repeat(600) + ' '
        const result = cutPeerText(head + 'a'.repeat(1024 - head.length - 21) + ' ' + seed + ' ' + 'b'.repeat(200))
        for (let i = 0; i + 10 <= seed.length; i++)
            expect(result).not.toContain(seed.substring(i, i + 10))
    })

    test('a cut text of 513 to 517 characters passes through cutPeerText unchanged', () => {
        const {cutPeerText} = require('../server/errors')
        for (const length of [513, 515, 517]) {
            const text = 'q'.repeat(length - 6) + ' [cut]'
            expect(text.length).toBe(length)
            expect(cutPeerText(text)).toBe(text)
        }
    })

    test('cutPeerText stringifies, cuts and is idempotent', () => {
        const {cutPeerText, maxPeerErrorLength} = require('../server/errors')
        expect(maxPeerErrorLength).toBe(512)
        expect(cutPeerText(42)).toBe('42')
        expect(cutPeerText(undefined)).toBe('undefined')
        expect(cutPeerText('x'.repeat(512))).toBe('x'.repeat(512))
        const cut = cutPeerText('x'.repeat(513))
        expect(cut).toBe('x'.repeat(512) + ' [cut]')
        expect(cutPeerText(cut)).toBe(cut)
    })

    test('resolves the pending request when the response handler succeeds', async () => {
        container.handlersManager.handle = jest.fn((channel) => {
            channel.validated()
        })
        const ws = makeFakeSocket()
        const channel = new IncomingChannel(ws, PUBKEY, true)

        const pending = channel.send({type: MessageTypes.HANDSHAKE_REQUEST, data: {payload: channel.authPayload}})
        const {requestId} = JSON.parse(ws.send.mock.calls[0][0])
        ws.__emit('message', JSON.stringify({type: MessageTypes.HANDSHAKE_RESPONSE, responseId: requestId, data: {signature: 'aa'}}))

        await expect(pending).resolves.toBeUndefined()
        expect(channel.isValidated).toBe(true)
        channel.close(1000, 'test', true)
    })

    test('a timed-out request on one channel does not leave another channel\'s entry behind', async () => {
        const ws1 = makeFakeSocket()
        const ws2 = makeFakeSocket()
        const channel1 = new IncomingChannel(ws1, PUBKEY, true)
        const channel2 = new IncomingChannel(ws2, PUBKEY, true)
        const message = {type: MessageTypes.CONFIG, data: {}} //the same object, as notify() passes it

        const pending1 = channel1.send(message)
        const pending2 = channel2.send(message)
        pending1.catch(() => {})
        pending2.catch(() => {})
        expect(Object.keys(channel1.__requests)).toHaveLength(1)
        expect(Object.keys(channel2.__requests)).toHaveLength(1)

        jest.advanceTimersByTime(5000)

        await expect(pending1).rejects.toThrow('timed out')
        await expect(pending2).rejects.toThrow('timed out')
        expect(Object.keys(channel1.__requests)).toHaveLength(0)
        expect(Object.keys(channel2.__requests)).toHaveLength(0)
        channel1.close(1000, 'test', true)
        channel2.close(1000, 'test', true)
    })

    test('send honours an explicit timeout', async () => {
        const ws = makeFakeSocket()
        const channel = new IncomingChannel(ws, PUBKEY, true)

        const pending = channel.send({type: MessageTypes.HANDSHAKE_REQUEST, data: {}}, 100)
        pending.catch(() => {})
        jest.advanceTimersByTime(99)
        expect(Object.keys(channel.__requests)).toHaveLength(1)
        jest.advanceTimersByTime(1)

        await expect(pending).rejects.toThrow('Request timed out after 100')
        channel.close(1000, 'test', true)
    })
    describe('a request pending on a socket that goes away fails at once', () => {
        /**
         * @returns {{ws: object, channel: IncomingChannel, pending: Promise<Error>}} a channel with one request pending
         */
        function withPendingRequest() {
            const ws = makeFakeSocket()
            const channel = new IncomingChannel(ws, PUBKEY, true)
            const pending = channel.send({type: MessageTypes.LOGS_REQUEST, data: {}}).catch(e => e)
            expect(Object.keys(channel.__requests)).toHaveLength(1)
            return {ws, channel, pending}
        }

        test('when the orchestrator closes the channel', async () => {
            const {channel, pending} = withPendingRequest()

            channel.close(1001, 'Connection replaced', true)

            const error = await pending
            expect(error.message).toBe('Connection closed before the peer answered: 1001 Connection replaced. GABCDEF 2')
            expect(error.connectionClosed).toBe(true)
            expect(channel.__requests).toEqual({})
            expect(jest.getTimerCount()).toBe(2) //the channel's own ping and close timers; the 5 s send deadline is gone
        })

        test('when the socket reports its close', async () => {
            const {ws, channel, pending} = withPendingRequest()

            ws.readyState = WebSocket.CLOSED
            ws.__emit('close', 1006, Buffer.alloc(0))

            const error = await pending
            expect(error.message).toBe('Connection closed before the peer answered: 1006 abnormal. GABCDEF 2')
            expect(error.connectionClosed).toBe(true)
            expect(channel.__requests).toEqual({})
        })

        test('when ws reports a protocol error and has started closing, as for an oversized frame', async () => {
            const {ws, channel, pending} = withPendingRequest()

            ws.readyState = WebSocket.CLOSING
            ws.__emit('error', new RangeError('Max payload size exceeded'))

            const error = await pending
            expect(error.message).toBe('Connection closed before the peer answered: Max payload size exceeded. GABCDEF 2')
            expect(error.connectionClosed).toBe(true)
            expect(channel.__requests).toEqual({})
        })

        test('a request on a socket that is no longer open fails as not connected and leaves nothing pending', async () => {
            const ws = makeFakeSocket()
            const channel = new IncomingChannel(ws, PUBKEY, true)
            ws.readyState = WebSocket.CLOSED
            const timersBefore = jest.getTimerCount()

            const error = await channel.send({type: MessageTypes.LOGS_REQUEST, data: {}}).catch(e => e)

            expect(error.message).toBe('Connection is not open. GABCDEF 2')
            expect(error.notConnected).toBe(true)
            expect(channel.__requests).toEqual({})
            expect(jest.getTimerCount()).toBe(timersBefore)
            expect(ws.send).not.toHaveBeenCalled()
        })

        test('but not on an error that leaves the socket open, such as a frame that is not json', () => {
            const {ws, channel} = withPendingRequest()

            ws.__emit('message', 'not json')

            expect(Object.keys(channel.__requests)).toHaveLength(1)
            channel.close(1000, 'test', true)
        })
    })
})

describe('ChannelBase send limit', () => {
    let channels

    beforeEach(() => {
        jest.useFakeTimers()
        channels = []
        container.handlersManager = {handle: jest.fn(() => undefined)}
        container.connectionManager = {remove: jest.fn()}
    })

    afterEach(() => {
        for (const channel of channels)
            channel.close(1000, 'test', true)
        jest.clearAllTimers()
        jest.useRealTimers()
    })

    /**
     * @param {number} bufferedAmount - bytes the socket holds unsent
     * @returns {{ws: object, channel: IncomingChannel}}
     */
    function open(bufferedAmount) {
        const ws = makeFakeSocket()
        ws.bufferedAmount = bufferedAmount
        const channel = new IncomingChannel(ws, PUBKEY, true)
        channels.push(channel)
        return {ws, channel}
    }

    test('the limit is 1 MiB unsent, and a socket above it for a minute is closed', () => {
        expect(ChannelBase.maxUnsentBytes).toBe(1024 * 1024)
        expect(ChannelBase.overLimitCloseAfter).toBe(60000)
    })

    test('a socket at the limit still gets its message', () => {
        const {ws, channel} = open(ChannelBase.maxUnsentBytes)

        const pending = channel.send({type: MessageTypes.CONFIG, data: {}})
        pending.catch(() => {})

        expect(ws.send).toHaveBeenCalledTimes(1)
        expect(channel.__overLimitSince).toBeNull()
    })

    test('a request to a socket over the limit is not sent and fails at once, leaving nothing pending', async () => {
        const {ws, channel} = open(ChannelBase.maxUnsentBytes + 1)
        const timersBefore = jest.getTimerCount()

        const error = await channel.send({type: MessageTypes.CONFIG, data: {}}).catch(e => e)

        expect(error.overLimit).toBe(true)
        expect(error.message).toBe(`Too much unsent data (${ChannelBase.maxUnsentBytes + 1} bytes): message ${MessageTypes.CONFIG} not sent. GABCDEF 2`)
        expect(ws.send).not.toHaveBeenCalled()
        expect(channel.__requests).toEqual({})
        expect(jest.getTimerCount()).toBe(timersBefore)
        expect(ws.close).not.toHaveBeenCalled()
    })

    test('a reply to a socket over the limit is not sent', async () => {
        container.handlersManager.handle = jest.fn(() => ({type: MessageTypes.OK, data: 'answer'}))
        const {ws, channel} = open(ChannelBase.maxUnsentBytes + 1)

        await channel.__onMessage(JSON.stringify({type: MessageTypes.STATISTICS_REQUEST, requestId: 'first'}))
        expect(container.handlersManager.handle).toHaveBeenCalledTimes(1)
        expect(ws.send).not.toHaveBeenCalled()

        ws.bufferedAmount = 0
        await channel.__onMessage(JSON.stringify({type: MessageTypes.STATISTICS_REQUEST, requestId: 'second'}))
        expect(ws.send).toHaveBeenCalledTimes(1)
        expect(JSON.parse(ws.send.mock.calls[0][0]).responseId).toBe('second')
    })

    test('the time a socket went over the limit is kept until a send finds it under the limit again', async () => {
        const {ws, channel} = open(ChannelBase.maxUnsentBytes + 1)
        const wentOver = Date.now()

        await channel.send({type: MessageTypes.CONFIG, data: {}}).catch(() => {})
        expect(channel.__overLimitSince).toBe(wentOver)

        jest.advanceTimersByTime(1000)
        await channel.send({type: MessageTypes.CONFIG, data: {}}).catch(() => {})
        expect(channel.__overLimitSince).toBe(wentOver) //the first time is kept

        ws.bufferedAmount = 1000
        const pending = channel.send({type: MessageTypes.CONFIG, data: {}})
        pending.catch(() => {})
        expect(channel.__overLimitSince).toBeNull()
        expect(ws.send).toHaveBeenCalledTimes(1)
    })
})
