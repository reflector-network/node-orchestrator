/*eslint-disable no-undef */
const {SessionProvider, sessionLifetime, maxSessionsPerKey} = require('../domain/session-provider')

const start = 1_700_000_000_000

describe('SessionProvider', () => {
    beforeEach(() => jest.useFakeTimers({now: start}))
    afterEach(() => jest.useRealTimers())

    test('a session is a 64-character hex token that lasts one hour', () => {
        const provider = new SessionProvider()
        const {token, expiresAt} = provider.issue('GA')
        expect(token).toMatch(/^[0-9a-f]{64}$/)
        expect([sessionLifetime, expiresAt]).toEqual([3_600_000, start + 3_600_000])
        expect(provider.verify(token)).toBe('GA')
    })

    test('use does not extend a session', () => {
        const provider = new SessionProvider()
        const {token} = provider.issue('GA')
        jest.setSystemTime(start + sessionLifetime)
        expect(provider.verify(token)).toBe('GA')
        jest.setSystemTime(start + sessionLifetime + 1)
        expect(provider.verify(token)).toBeNull()
    })

    test('unknown, malformed and missing tokens are refused', () => {
        const provider = new SessionProvider()
        provider.issue('GA')
        for (const token of ['0'.repeat(64), 'abc', '', undefined, null, 42, {}])
            expect(provider.verify(token)).toBeNull()
    })

    test('an ended session is refused; ending an unknown one changes nothing', () => {
        const provider = new SessionProvider()
        const a = provider.issue('GA').token
        const b = provider.issue('GA').token
        provider.end(a)
        provider.end('0'.repeat(64))
        provider.end(undefined)
        expect([provider.verify(a), provider.verify(b), provider.size]).toEqual([null, 'GA', 1])
    })

    test('the eleventh session of a key ends its oldest and leaves other keys alone', () => {
        const provider = new SessionProvider()
        const other = provider.issue('GB').token
        const tokens = []
        for (let i = 0; i < maxSessionsPerKey + 1; i++)
            tokens.push(provider.issue('GA').token)
        expect(maxSessionsPerKey).toBe(10)
        expect(provider.verify(tokens[0])).toBeNull()
        expect(tokens.slice(1).map(token => provider.verify(token))).toEqual(Array(10).fill('GA'))
        expect([provider.verify(other), provider.size]).toEqual(['GB', 11])
    })

    test('expired sessions are dropped when a session is issued', () => {
        const provider = new SessionProvider()
        provider.issue('GA')
        provider.issue('GB')
        jest.setSystemTime(start + sessionLifetime + 1)
        provider.issue('GC')
        expect(provider.size).toBe(1)
    })
})
