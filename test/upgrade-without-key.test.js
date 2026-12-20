/*eslint-disable no-undef */
//Real sockets end to end: the orchestrator's WebSocket takes node keys only. An upgrade without a pubkey header gets
//HTTP 401 before any ws or channel exists.
const net = require('net')
const {randomBytes} = require('crypto')
const {WebSocket} = require('ws')
const {Keypair} = require('@stellar/stellar-sdk')

jest.mock('../logger', () => ({error: jest.fn(), info: jest.fn(), debug: jest.fn(), warn: jest.fn(), trace: jest.fn()}))

const container = require('../domain/container')
const ConnectionManager = require('../domain/connections-manager')
const HandlersManager = require('../server/ws/handlers/handlers-manager')
const {LogTokenProvider} = require('../domain/log-token-provider')
const MessageTypes = require('../server/ws/handlers/message-types')
const Server = require('../server')

const nodeKeypair = Keypair.random()
const pubkey = nodeKeypair.publicKey()

async function waitFor(predicate, timeout = 3000) {
    const started = Date.now()
    while (!predicate()) {
        if (Date.now() - started > timeout)
            throw new Error('condition not met in time')
        await new Promise(resolve => setTimeout(resolve, 10))
    }
}

/**
 * Sends a WebSocket upgrade by hand and collects every byte the server answers with
 * @param {number} port - server port
 * @param {object} headers - extra upgrade headers
 * @returns {Promise<string>} the bytes received until the server closed the connection
 */
function rawUpgrade(port, headers = {}) {
    return new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1')
        const chunks = []
        socket.on('error', reject)
        socket.on('data', chunk => chunks.push(chunk))
        socket.on('close', () => resolve(Buffer.concat(chunks).toString('latin1')))
        const lines = ['GET / HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
            `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`, 'Sec-WebSocket-Version: 13',
            ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`)]
        socket.write(lines.join('\r\n') + '\r\n\r\n')
    })
}

describe('an upgrade without a node key', () => {
    let server
    let port
    let clients = []

    beforeAll(async () => {
        container.appConfig = {whitelist: ['*']}
        container.configManager = {hasNode: key => key === pubkey, notifyNodeAboutUpdate: jest.fn()}
        container.connectionManager = new ConnectionManager()
        container.handlersManager = new HandlersManager()
        container.logTokenProvider = new LogTokenProvider()
        server = new Server()
        server.init(0)
        await new Promise(resolve => server.server.once('listening', resolve))
        port = server.server.address().port
    })

    afterEach(async () => {
        for (const client of clients)
            client.terminate()
        clients = []
        await waitFor(() => container.connectionManager.all().length === 0)
    })

    afterAll(async () => {
        await new Promise(resolve => server.server.close(resolve))
    })

    test('100 upgrades without a pubkey each get 401, nothing is registered and nothing else is sent', async () => {
        const answers = await Promise.all(Array.from({length: 100}, () => rawUpgrade(port)))

        for (const answer of answers) {
            expect(answer.startsWith('HTTP/1.1 401 Unauthorized')).toBe(true)
            expect(answer).not.toContain('101 Switching Protocols')
            expect(answer.endsWith('\r\n\r\n')).toBe(true) //the status and its headers, no body and no frame
        }
        expect(container.connectionManager.all()).toEqual([])
    })

    test('an empty pubkey header is refused the same way', async () => {
        const answer = await rawUpgrade(port, {pubkey: ''})

        expect(answer.startsWith('HTTP/1.1 401 Unauthorized')).toBe(true)
        expect(container.connectionManager.all()).toEqual([])
    })

    test('a ws client without a key is refused with 401 and never opens', async () => {
        const client = new WebSocket(`ws://127.0.0.1:${port}`)
        const opened = jest.fn()
        client.on('open', opened)
        const error = await new Promise(resolve => client.once('error', resolve))

        expect(error.message).toContain('401')
        expect(opened).not.toHaveBeenCalled()
        expect(container.connectionManager.all()).toEqual([])
    })

    test('a claim for an unknown key is still refused with 1008 after the upgrade', async () => {
        const client = new WebSocket(`ws://127.0.0.1:${port}`, {headers: {pubkey: Keypair.random().publicKey(), app: 'node'}})
        clients.push(client)
        client.on('error', () => {})

        const code = await new Promise(resolve => client.once('close', resolve))

        expect(code).toBe(1008)
    })

    test('a node key still connects', async () => {
        const node = new WebSocket(`ws://127.0.0.1:${port}`, {headers: {pubkey, app: 'node'}})
        clients.push(node)
        node.on('error', () => {})
        node.on('message', raw => {
            const message = JSON.parse(raw)
            if (message.type !== MessageTypes.HANDSHAKE_REQUEST)
                return
            const signature = Buffer.from(nodeKeypair.sign(Buffer.from(message.data.payload))).toString('hex')
            node.send(JSON.stringify({type: MessageTypes.HANDSHAKE_RESPONSE, responseId: message.requestId, data: {signature}}))
        })

        await waitFor(() => container.connectionManager.getNodeConnection(pubkey)?.isReady)

        expect(container.connectionManager.all()).toHaveLength(1)
    })
})
