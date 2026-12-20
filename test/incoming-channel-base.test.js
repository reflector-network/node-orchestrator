/*eslint-disable no-undef */
const {randomBytes} = require('crypto')
const WebSocket = require('ws')
const container = require('../domain/container')
const IncomingChannel = require('../server/ws/incoming-channel')

function makeFakeSocket() {
    const listeners = {}
    return {
        readyState: WebSocket.OPEN,
        ping: jest.fn(),
        close: jest.fn(),
        terminate: jest.fn(),
        send: jest.fn((_, cb) => cb && cb()),
        addListener: jest.fn(function (event, fn) {
            listeners[event] = (listeners[event] || []).concat(fn)
            return this
        }),
        on: jest.fn(function (event, fn) {
            listeners[event] = (listeners[event] || []).concat(fn)
            return this
        }),
        removeAllListeners: jest.fn(),
        __emit(event, ...args) {
            for (const fn of (listeners[event] || []))
                fn(...args)
        },
        __listeners: listeners
    }
}

/**
 * @param {object} ws - fake socket
 * @returns {Buffer} the payload of the last ping the channel sent on it
 */
function lastPing(ws) {
    return ws.ping.mock.calls[ws.ping.mock.calls.length - 1][0]
}

describe('IncomingChannelBase keepalive', () => {
    beforeEach(() => {
        jest.useFakeTimers()
    })
    afterEach(() => {
        jest.useRealTimers()
    })

    test('survives 2 missed pongs and stays open', () => {
        const ws = makeFakeSocket()
        const channel = new IncomingChannel(ws, 'GABCDEF', true)

        //first pong attempt sent on construction
        expect(ws.ping).toHaveBeenCalledTimes(1)

        //miss 1 → re-arm, no close
        jest.advanceTimersByTime(4000)
        expect(ws.ping).toHaveBeenCalledTimes(2)
        expect(ws.close).not.toHaveBeenCalled()

        //miss 2 → re-arm, no close
        jest.advanceTimersByTime(4000)
        expect(ws.ping).toHaveBeenCalledTimes(3)
        expect(ws.close).not.toHaveBeenCalled()

        //a pong that answers the last ping recovers — counter resets
        ws.__emit('pong', lastPing(ws))
        expect(channel.__missedPongs).toBe(0)
        //next ping cycle will start after 10s scheduling delay
        jest.advanceTimersByTime(10_000)
        expect(ws.close).not.toHaveBeenCalled()

        channel.close(1000, 'test', true)
    })

    test('closes after 3 consecutive missed pongs', () => {
        const ws = makeFakeSocket()
        const channel = new IncomingChannel(ws, 'GABCDEF', true)

        jest.advanceTimersByTime(4000) //miss 1
        jest.advanceTimersByTime(4000) //miss 2
        jest.advanceTimersByTime(4000) //miss 3 → close

        expect(ws.close).toHaveBeenCalledWith(1001, expect.stringContaining('missed pongs'))
        channel.close(1000, 'test', true)
    })

    test('an inbound message is no proof of life: the third missed pong closes the socket all the same', async () => {
        const ws = makeFakeSocket()
        const channel = new IncomingChannel(ws, 'GABCDEF', true)

        //2 misses bring us close to the close threshold
        jest.advanceTimersByTime(4000)
        jest.advanceTimersByTime(4000)

        //a message arrives, but no pong that answers the ping
        ws.__emit('message', JSON.stringify({type: 200}))
        await Promise.resolve() //let the async handler flush
        expect(channel.__missedPongs).toBe(2)
        expect(channel.isFresh(1000)).toBe(false)
        expect(ws.close).not.toHaveBeenCalled()

        jest.advanceTimersByTime(4000) //miss 3
        expect(ws.close).toHaveBeenCalledWith(1001, expect.stringContaining('3 missed pongs'))

        channel.close(1000, 'test', true)
    })

    test('isFresh returns false past the threshold', () => {
        const ws = makeFakeSocket()
        const channel = new IncomingChannel(ws, 'GABCDEF', true)

        ws.__emit('pong', lastPing(ws)) //an answered ping stamps lastMessageAt
        jest.advanceTimersByTime(2000)
        expect(channel.isFresh(1500)).toBe(false)
        expect(channel.isFresh(2500)).toBe(true)

        channel.close(1000, 'test', true)
    })

    test('each ping carries 16 fresh random bytes', () => {
        const ws = makeFakeSocket()
        const channel = new IncomingChannel(ws, 'GABCDEF', true)

        jest.advanceTimersByTime(4000) //miss 1, second ping
        jest.advanceTimersByTime(4000) //miss 2, third ping

        const payloads = ws.ping.mock.calls.map(([payload]) => payload)
        expect(payloads).toHaveLength(3)
        for (const payload of payloads) {
            expect(Buffer.isBuffer(payload)).toBe(true)
            expect(payload).toHaveLength(16)
        }
        expect(payloads[0].equals(payloads[1])).toBe(false)
        expect(payloads[1].equals(payloads[2])).toBe(false)
        expect(channel.__lastPingPayload).toBe(payloads[2])

        channel.close(1000, 'test', true)
    })

    test('a pong without the last ping\'s payload does not count: unasked, empty or carrying an older payload', () => {
        const ws = makeFakeSocket()
        const channel = new IncomingChannel(ws, 'GABCDEF', true)
        const first = lastPing(ws)

        jest.advanceTimersByTime(4000) //miss 1, second ping
        ws.__emit('pong') //an unasked pong
        ws.__emit('pong', Buffer.alloc(0))
        ws.__emit('pong', randomBytes(16))
        ws.__emit('pong', first) //the previous ping's payload
        expect(channel.__missedPongs).toBe(1)

        const second = lastPing(ws)
        jest.advanceTimersByTime(4000) //miss 2, third ping
        ws.__emit('pong', first)
        ws.__emit('pong', second)
        expect(channel.__missedPongs).toBe(2)
        expect(ws.close).not.toHaveBeenCalled()

        jest.advanceTimersByTime(4000) //miss 3
        expect(ws.close).toHaveBeenCalledWith(1001, expect.stringContaining('3 missed pongs'))

        channel.close(1000, 'test', true)
    })

    test('a pong while no ping waits for its answer does not count', () => {
        const ws = makeFakeSocket()
        const channel = new IncomingChannel(ws, 'GABCDEF', true)
        const payload = lastPing(ws)

        ws.__emit('pong', payload) //answers the ping
        expect(channel.isFresh(0)).toBe(true)

        jest.advanceTimersByTime(5000) //half way to the next ping
        ws.__emit('pong', payload) //the same answer again
        expect(channel.isFresh(1000)).toBe(false)

        channel.close(1000, 'test', true)
    })

    test('a socket that answers each ping with its payload stays open for 20 rounds', () => {
        const ws = makeFakeSocket()
        ws.ping.mockImplementation(payload => setTimeout(() => ws.__emit('pong', payload), 100))
        const channel = new IncomingChannel(ws, 'GABCDEF', true)

        for (let round = 0; round < 20; round++)
            jest.advanceTimersByTime(10_100) //the answer 100 ms after the ping, the next ping 10 s after the answer

        expect(ws.ping).toHaveBeenCalledTimes(21)
        expect(channel.__missedPongs).toBe(0)
        expect(ws.close).not.toHaveBeenCalled()

        channel.close(1000, 'test', true)
    })
})

describe('IncomingChannelBase keepalive with a real ws client', () => {
    let wss
    let client
    let serverSide

    beforeEach(async () => {
        container.connectionManager = {remove: jest.fn()}
        wss = new WebSocket.WebSocketServer({host: '127.0.0.1', port: 0, perMessageDeflate: false})
        await new Promise(resolve => wss.once('listening', resolve))
        const accepted = new Promise(resolve => wss.once('connection', resolve))
        client = new WebSocket(`ws://127.0.0.1:${wss.address().port}`, {perMessageDeflate: false})
        client.on('error', () => {})
        await new Promise(resolve => client.once('open', resolve))
        serverSide = await accepted
    })

    afterEach(async () => {
        jest.clearAllTimers()
        jest.useRealTimers()
        if (serverSide.readyState !== WebSocket.CLOSED) {
            const closed = new Promise(resolve => serverSide.once('close', resolve))
            client.terminate()
            await closed
        }
        await new Promise(resolve => wss.close(resolve))
    })

    test('its automatic pongs carry the ping payload, so it stays connected across 5 ping rounds', async () => {
        //only the channel's timers are fake; the sockets still need real ticks and immediates
        jest.useFakeTimers({doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask']})
        const pingsAtClient = []
        client.on('ping', data => pingsAtClient.push(data))
        const nextPong = () => new Promise(resolve => serverSide.once('pong', resolve))

        const channel = new IncomingChannel(serverSide, 'GABCDEF', true) //the first ping goes out here
        for (let round = 1; round <= 5; round++) {
            await nextPong() //the channel's own listener ran first
            expect(channel.__missedPongs).toBe(0)
            expect(channel.__pongTimeout).toBeNull()
            jest.advanceTimersByTime(10_000) //the next ping; a pong that did not count would show here as a miss
        }

        await nextPong()
        expect(pingsAtClient).toHaveLength(6)
        expect(pingsAtClient.every(payload => payload.length === 16)).toBe(true)
        expect(channel.__missedPongs).toBe(0)
        expect(serverSide.readyState).toBe(WebSocket.OPEN)
        expect(client.readyState).toBe(WebSocket.OPEN)
    }, 10000)
})
