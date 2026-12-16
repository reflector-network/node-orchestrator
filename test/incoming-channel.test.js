/*eslint-disable no-undef */
const {Keypair} = require('@stellar/stellar-sdk')
const IncomingChannel = require('../server/ws/incoming-channel')
const {makeFakeSocket} = require('./helpers/fake-socket')

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe('IncomingChannel challenge', () => {
    const pubkey = Keypair.random().publicKey()
    const channels = []

    beforeEach(() => {
        jest.useFakeTimers()
    })

    afterEach(() => {
        for (const channel of channels.splice(0))
            channel.close(1000, 'test', true)
        jest.clearAllTimers()
        jest.useRealTimers()
    })

    /**
     * @returns {IncomingChannel} a node connection, as the connection handler opens it
     */
    function connect() {
        const channel = new IncomingChannel(makeFakeSocket(), pubkey, true)
        channels.push(channel)
        return channel
    }

    test('the challenge names the orchestrator', () => {
        const {authPayload} = connect()
        expect(authPayload).toMatch(/^reflector-node:orchestrator:[0-9a-f-]{36}$/)
        expect(authPayload.slice('reflector-node:orchestrator:'.length)).toMatch(uuidPattern)
    })

    test('every connection gets its own challenge', () => {
        expect(connect().authPayload).not.toBe(connect().authPayload)
    })

    test('the challenge starts with the prefix a 0.13 node takes', () => {
        expect(connect().authPayload.startsWith('reflector-node')).toBe(true)
    })
})
