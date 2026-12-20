/*eslint-disable no-undef */
//getSubscriptionEvents pages by the cursor of each answer.
//The SDK server is replaced by a stub that serves a fixed list of events in pages and records every request
//eslint-disable-next-line no-var
var mockPaging = {events: [], requests: [], cursorFor: null, dropCursor: false, echoCursor: false, honorStart: false}

jest.mock('../domain/container', () => ({appConfig: {getNetworkConfig: () => ({urls: ['http://rpc.example.com']})}}))
jest.mock('../logger', () => ({error: jest.fn(), info: jest.fn(), debug: jest.fn(), warn: jest.fn()}))
jest.mock('@reflector/reflector-shared', () => ({
    getSubscriptionsContractState: jest.fn(),
    getSubscriptions: jest.fn(),
    getSubscriptionById: jest.fn()
}))
jest.mock('@stellar/stellar-sdk', () => {
    const actual = jest.requireActual('@stellar/stellar-sdk')
    class FakeRpcServer extends actual.rpc.Server {
        constructor(url, options) {
            super(url, options)
            this.getLatestLedger = () => Promise.resolve({sequence: 5000})
            this.getEvents = async ({startLedger, limit, cursor}) => {
                mockPaging.requests.push({startLedger, cursor, limit})
                if (mockPaging.requests.length > 200)
                    throw new Error('request limit of the stub reached')
                let from = cursor ? Number(cursor) : 0
                if (!cursor && mockPaging.honorStart)
                    from = Math.max(0, mockPaging.events.findIndex(e => e.ledger >= startLedger))
                const events = mockPaging.events.slice(from, from + limit)
                let next = String(from + events.length)
                if (mockPaging.echoCursor && cursor)
                    next = cursor
                return {
                    events,
                    latestLedger: 5000,
                    oldestLedger: 1,
                    ...(mockPaging.dropCursor ? {} : {cursor: next})
                }
            }
        }
    }
    return {...actual, rpc: {...actual.rpc, Server: FakeRpcServer}}
})

const logger = require('../logger')
const {getSubscriptionEvents} = require('../utils/rpc-helper')

const makeEvents = count => Array.from({length: count}, (_, i) => ({id: `e${i}`, ledger: 3000 + i}))

beforeEach(() => {
    jest.clearAllMocks()
    mockPaging.events = []
    mockPaging.requests = []
    mockPaging.dropCursor = false
    mockPaging.echoCursor = false
    mockPaging.honorStart = false
})

describe('getSubscriptionEvents paging', () => {
    test('a full page then a short one: two requests, each event once', async () => {
        mockPaging.events = makeEvents(150)
        const {events, lastLedger} = await getSubscriptionEvents('CSUB', 2900, ['http://rpc.example.com'])
        expect(mockPaging.requests).toHaveLength(2)
        expect(mockPaging.requests[1].cursor).toBe('100')
        expect(events.map(e => e.id)).toEqual(mockPaging.events.map(e => e.id))
        expect(lastLedger).toBe(5000)
    })

    test('250 events give three pages', async () => {
        mockPaging.events = makeEvents(250)
        const {events} = await getSubscriptionEvents('CSUB', 2900, ['http://rpc.example.com'])
        expect(mockPaging.requests).toHaveLength(3)
        expect(events).toHaveLength(250)
    })

    test('full pages: the read stops at 50 pages with 5,000 events, the warning, lastLedger is the last event\'s ledger', async () => {
        mockPaging.events = makeEvents(20000)
        const {events, lastLedger} = await getSubscriptionEvents('CSUB', 2900, ['http://rpc.example.com'])
        expect(mockPaging.requests).toHaveLength(50)
        expect(events).toHaveLength(5000)
        expect(lastLedger).toBe(events[4999].ledger)
        expect(logger.warn).toHaveBeenCalledTimes(1)
        expect(logger.warn.mock.calls[0][0]).toContain('CSUB')
        expect(logger.warn.mock.calls[0][0]).toContain('Subscription events read stopped at the page cap; the next read continues from the last event read')
    })

    test('no cursor ends the read', async () => {
        mockPaging.events = makeEvents(300)
        mockPaging.dropCursor = true
        const {events, lastLedger} = await getSubscriptionEvents('CSUB', 2900, ['http://rpc.example.com'])
        expect(mockPaging.requests).toHaveLength(1)
        expect(events).toHaveLength(100)
        //the page was full, so events may wait after it: the next read starts at the last event's ledger
        expect(lastLedger).toBe(events[99].ledger)
    })

    test('the cursor that was sent ends the read', async () => {
        mockPaging.events = makeEvents(300)
        mockPaging.echoCursor = true
        const {events, lastLedger} = await getSubscriptionEvents('CSUB', 2900, ['http://rpc.example.com'])
        expect(mockPaging.requests).toHaveLength(2)
        expect(events).toHaveLength(200)
        expect(lastLedger).toBe(events[199].ledger)
    })

    test('8,000 events wait: the first read applies 5,000 at the cap, the next starts at the last event\'s ledger and reaches the rest', async () => {
        mockPaging.events = makeEvents(8000)
        mockPaging.honorStart = true
        const applied = new Set()
        const first = await getSubscriptionEvents('CSUB', 2900, ['http://rpc.example.com'])
        first.events.forEach(e => applied.add(e.id))
        expect(first.events).toHaveLength(5000)
        expect(logger.warn).toHaveBeenCalledTimes(1)
        expect(first.lastLedger).toBe(first.events[4999].ledger)

        mockPaging.requests = []
        const second = await getSubscriptionEvents('CSUB', first.lastLedger, ['http://rpc.example.com'])
        expect(mockPaging.requests[0].startLedger).toBe(first.lastLedger)
        second.events.forEach(e => applied.add(e.id))
        //the ledger of the cut is read again, so its events can come twice; none is skipped
        expect(applied.size).toBe(8000)
        for (const event of mockPaging.events)
            expect(applied.has(event.id)).toBe(true)
    })

    test('an empty first page: one request', async () => {
        const {events, lastLedger} = await getSubscriptionEvents('CSUB', 2900, ['http://rpc.example.com'])
        expect(mockPaging.requests).toHaveLength(1)
        expect(events).toEqual([])
        expect(lastLedger).toBe(5000)
    })
})
