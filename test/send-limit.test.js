/*eslint-disable no-undef */
//The send limit per socket: a node socket that reads nothing is skipped once it holds more than 1 MiB unsent and is
//closed after a minute above that; a node socket that reads gets every message, as before the limit.
jest.mock('../logger', () => ({error: jest.fn(), info: jest.fn(), debug: jest.fn(), warn: jest.fn(), trace: jest.fn()}))

const WebSocket = require('ws')
const container = require('../domain/container')
const notificationProvider = require('../domain/notification-provider')
const ChannelBase = require('../server/ws/channel-base')
const IncomingChannel = require('../server/ws/incoming-channel')
const ChannelTypes = require('../server/ws/channel-types')
const MessageTypes = require('../server/ws/handlers/message-types')
const {makeFakeSocket} = require('./helpers/fake-socket')

const PUBKEY = 'GABCDEF'

/**
 * A node socket as the orchestrator sees it. Each send adds its bytes to bufferedAmount; the node reads
 * `readBytesPerSecond` of them, every 100 ms, and acknowledges each request once it has read all of it (0: it reads
 * nothing). It answers each ping with the ping's payload 50 ms later, so the keep-alive never closes it and only the
 * send limit can.
 * @param {number} readBytesPerSecond - how fast the node reads its socket
 * @returns {object} fake socket; `maxBufferedAmount` is the most it ever held unsent
 */
function nodeSocket(readBytesPerSecond) {
    const ws = makeFakeSocket()
    const unread = []
    ws.bufferedAmount = 0
    ws.maxBufferedAmount = 0
    ws.send = jest.fn(data => {
        const bytes = Buffer.byteLength(data)
        ws.bufferedAmount += bytes
        ws.maxBufferedAmount = Math.max(ws.maxBufferedAmount, ws.bufferedAmount)
        unread.push({bytes, requestId: JSON.parse(data).requestId})
    })
    ws.ping = jest.fn(payload => setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN)
            ws.__emit('pong', payload)
    }, 50))
    if (readBytesPerSecond > 0) {
        setInterval(() => {
            let budget = readBytesPerSecond / 10
            while (unread.length > 0 && budget > 0) {
                const next = unread[0]
                const read = Math.min(next.bytes, budget)
                next.bytes -= read
                budget -= read
                ws.bufferedAmount -= read
                if (next.bytes > 0)
                    break
                unread.shift()
                if (next.requestId && ws.readyState === WebSocket.OPEN)
                    ws.__emit('message', JSON.stringify({type: MessageTypes.OK, responseId: next.requestId}))
            }
        }, 100)
    }
    return ws
}

/**
 * @param {object} ws - socket
 * @returns {IncomingChannel} a validated node channel on it, the only one broadcasts go to
 */
function openNodeChannel(ws) {
    const channel = new IncomingChannel(ws, PUBKEY, true)
    channel.validated()
    container.connectionManager = {all: jest.fn(() => [channel]), remove: jest.fn()}
    return channel
}

/**
 * @param {number} bytes - payload size
 * @returns {object} a broadcast of about that size
 */
function broadcastOf(bytes) {
    return {type: MessageTypes.CONFIG, data: {config: 'x'.repeat(bytes)}}
}

describe('a node socket that reads nothing', () => {
    const message = broadcastOf(10 * 1024)
    const frameBytes = Buffer.byteLength(JSON.stringify({...message, requestId: '00000000-0000-4000-8000-000000000000'}))
    let ws
    let channel
    let closedAt

    beforeEach(() => {
        jest.useFakeTimers()
        ws = nodeSocket(0)
        closedAt = null
        ws.close.mockImplementation(function () {
            closedAt = closedAt || Date.now()
            this.readyState = WebSocket.CLOSED
        })
        channel = openNodeChannel(ws)
    })

    afterEach(() => {
        ws.__emit('close', 1006, Buffer.alloc(0)) //stops the channel's keep-alive
        jest.clearAllTimers()
        jest.useRealTimers()
    })

    test('holds at most 1 MiB and one message through 1,000 broadcasts of 10 KiB, and the keep-alive closes it with 1008 after a minute above that', () => {
        for (let i = 0; i < 1000; i++) {
            notificationProvider.notify(message, ChannelTypes.INCOMING)
            jest.advanceTimersByTime(1)
        }

        expect(ws.maxBufferedAmount).toBeLessThanOrEqual(ChannelBase.maxUnsentBytes + frameBytes)
        expect(ws.send).toHaveBeenCalledTimes(Math.floor(ChannelBase.maxUnsentBytes / frameBytes) + 1)
        const wentOver = channel.__overLimitSince
        expect(wentOver).not.toBeNull()

        //nothing more is sent to it; only the keep-alive looks at it now
        jest.advanceTimersByTime(wentOver + ChannelBase.overLimitCloseAfter - Date.now())
        expect(ws.close).not.toHaveBeenCalled()
        expect(channel.__missedPongs).toBe(0)

        jest.advanceTimersByTime(15000) //the next keep-alive round
        expect(ws.close.mock.calls[0]).toEqual([1008, 'Too much unsent data'])
        expect(closedAt - wentOver).toBeGreaterThan(ChannelBase.overLimitCloseAfter)
    })

    test('a broadcast that finds it above the limit for over a minute closes it with 1008', () => {
        let wentOver = null
        for (let i = 0; i < 1000; i++) {
            notificationProvider.notify(message, ChannelTypes.INCOMING)
            wentOver = wentOver || channel.__overLimitSince
            jest.advanceTimersByTime(100)
        }

        expect(ws.maxBufferedAmount).toBeLessThanOrEqual(ChannelBase.maxUnsentBytes + frameBytes)
        expect(ws.close.mock.calls[0]).toEqual([1008, 'Too much unsent data'])
        expect(closedAt - wentOver).toBeGreaterThan(ChannelBase.overLimitCloseAfter)
        expect(closedAt - wentOver).toBeLessThanOrEqual(ChannelBase.overLimitCloseAfter + 100)
    })
})

describe('a socket back under the limit', () => {
    beforeEach(() => {
        jest.useFakeTimers()
    })

    afterEach(() => {
        jest.clearAllTimers()
        jest.useRealTimers()
    })

    test('is not closed when the keep-alive finds it under the limit a minute after it went over', async () => {
        const ws = nodeSocket(0)
        const channel = openNodeChannel(ws)
        ws.bufferedAmount = ChannelBase.maxUnsentBytes + 1
        await channel.send(broadcastOf(10)).catch(() => {})
        expect(channel.__overLimitSince).not.toBeNull()

        ws.bufferedAmount = 0 //the node read it all; nothing more is sent to it
        jest.advanceTimersByTime(ChannelBase.overLimitCloseAfter + 30000)

        expect(ws.close).not.toHaveBeenCalled()
        expect(channel.__overLimitSince).toBeNull()
        ws.__emit('close', 1000, Buffer.alloc(0))
    })
})

describe('a node socket that reads gets every message', () => {
    describe('during an open proposal', () => {
        beforeEach(() => {
            jest.useFakeTimers()
        })

        afterEach(() => {
            jest.clearAllTimers()
            jest.useRealTimers()
        })

        test('200 CONFIG-sized messages of 64 KB, 5 s apart, on a slow link of 64 KiB/s: none is skipped', async () => {
            const ws = nodeSocket(64 * 1024)
            const channel = openNodeChannel(ws)
            const send = jest.spyOn(channel, 'send')

            for (let i = 0; i < 200; i++) {
                notificationProvider.notify(broadcastOf(64 * 1000), ChannelTypes.INCOMING)
                jest.advanceTimersByTime(5000)
            }

            const results = await Promise.allSettled(send.mock.results.map(result => result.value))
            expect(results).toHaveLength(200)
            expect(results.every(result => result.status === 'fulfilled')).toBe(true)
            expect(ws.send).toHaveBeenCalledTimes(200)
            expect(ws.maxBufferedAmount).toBeLessThan(ChannelBase.maxUnsentBytes / 10)
            expect(ws.close).not.toHaveBeenCalled()
            ws.__emit('close', 1000, Buffer.alloc(0))
        })
    })

    describe('over a real socket', () => {
        let wss
        let client
        let channel
        let received

        beforeEach(async () => {
            wss = new WebSocket.WebSocketServer({host: '127.0.0.1', port: 0, perMessageDeflate: false})
            await new Promise(resolve => wss.once('listening', resolve))
            const accepted = new Promise(resolve => wss.once('connection', resolve))
            client = new WebSocket(`ws://127.0.0.1:${wss.address().port}`, {perMessageDeflate: false})
            client.on('error', () => {})
            received = 0
            client.on('message', raw => { //the node acknowledges every request, as it does today
                const {requestId} = JSON.parse(raw)
                received++
                client.send(JSON.stringify({type: MessageTypes.OK, responseId: requestId}))
            })
            await new Promise(resolve => client.once('open', resolve))
            channel = openNodeChannel(await accepted)
        })

        afterEach(async () => {
            const closed = new Promise(resolve => channel.__ws ? channel.__ws.once('close', resolve) : resolve())
            client.terminate()
            await closed
            await new Promise(resolve => wss.close(resolve))
        })

        test('1,000 broadcasts of 10 KiB, in bursts of 50, all arrive', async () => {
            const send = jest.spyOn(channel, 'send')

            for (let burst = 0; burst < 20; burst++) {
                await Promise.all(Array.from({length: 50},
                    () => notificationProvider.notify(broadcastOf(10 * 1024), ChannelTypes.INCOMING)))
            }

            const results = await Promise.allSettled(send.mock.results.map(result => result.value))
            expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1000)
            expect(received).toBe(1000)
            expect(channel.__overLimitSince).toBeNull()
        }, 15000)
    })
})
