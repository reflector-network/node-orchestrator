/*eslint-disable no-undef */
const {Keypair} = require('@stellar/stellar-sdk')
const HandshakeResponseHandler = require('../server/ws/handlers/handshake-response-handler')
const IncomingChannel = require('../server/ws/incoming-channel')
const {makeFakeSocket} = require('./helpers/fake-socket')

describe('HandshakeResponseHandler', () => {
    const keypair = Keypair.random()
    let challenge
    let channel
    let handler

    /**
     * @param {string} text - signed text
     * @returns {string} hex signature by the node's key
     */
    function sign(text) {
        return Buffer.from(keypair.sign(Buffer.from(text))).toString('hex')
    }

    beforeAll(() => {
        jest.useFakeTimers()
        //the challenge the orchestrator sends to a node connection
        const connection = new IncomingChannel(makeFakeSocket(), keypair.publicKey(), true)
        challenge = connection.authPayload
        connection.close(1000, 'test', true)
        jest.clearAllTimers()
        jest.useRealTimers()
    })

    beforeEach(() => {
        handler = new HandshakeResponseHandler()
        channel = {
            pubkey: keypair.publicKey(),
            authPayload: challenge,
            close: jest.fn(),
            validated: jest.fn()
        }
    })

    test('the challenge is the orchestrator text', () => {
        expect(challenge).toMatch(/^reflector-node:orchestrator:[0-9a-f-]{36}$/)
    })

    test('valid signature validates the channel', async () => {
        await handler.handle(channel, {data: {signature: sign(challenge)}})
        expect(channel.validated).toHaveBeenCalled()
        expect(channel.close).not.toHaveBeenCalled()
    })

    test('invalid signature closes the channel and throws', async () => {
        await expect(handler.handle(channel, {data: {signature: '00'}})).rejects.toThrow('Invalid signature')
        expect(channel.close).toHaveBeenCalledWith(1008, 'Invalid signature', true)
        expect(channel.validated).not.toHaveBeenCalled()
    })

    test('signature over a different payload is rejected', async () => {
        await expect(handler.handle(channel, {data: {signature: sign('some-other-payload')}})).rejects.toThrow('Invalid signature')
        expect(channel.validated).not.toHaveBeenCalled()
    })

    test.each([
        ['the old shape', id => 'reflector-node' + id],
        ['a peer text', id => `reflector-node:peer:${keypair.publicKey()}:${keypair.publicKey()}:${id}`],
        ['the reflector-orchestrator text', id => `reflector-orchestrator:${id}`]
    ])('a signature over %s with the same id is rejected: the answer is checked over exactly the challenge', async (_name, textOf) => {
        const text = textOf(challenge.slice(-36))
        expect(text).not.toBe(challenge)
        await expect(handler.handle(channel, {data: {signature: sign(text)}})).rejects.toThrow('Invalid signature')
        expect(channel.close).toHaveBeenCalledWith(1008, 'Invalid signature', true)
        expect(channel.validated).not.toHaveBeenCalled()
    })

    test('missing data closes the channel and throws', async () => {
        await expect(handler.handle(channel, {})).rejects.toThrow('Signature is required')
        expect(channel.close).toHaveBeenCalledWith(1008, 'Invalid signature', true)
        expect(channel.validated).not.toHaveBeenCalled()
    })
})
