/*eslint-disable no-undef */
const http = require('http')
const {createHash} = require('crypto')
const express = require('express')
const {Keypair} = require('@stellar/stellar-sdk')

const mockOperators = new Set()
const mockTable = {
    timestamp: 1700000070000,
    sections: [{source: 'exchanges', baseAsset: 'USD', label: 'exchanges', clusterMedian: 6000, rows: []}]
}
const mockNonces = new Map()
/*eslint-disable require-await */
jest.mock('../domain/nonce-provider', () => ({
    get: async (pubkey) => mockNonces.get(pubkey) || 0,
    tryConsume: async (pubkey, nonce) => {
        if ((mockNonces.get(pubkey) || 0) >= nonce)
            return false
        mockNonces.set(pubkey, nonce)
        return true
    }
}))
/*eslint-enable require-await */
jest.mock('../domain/container', () => ({
    configManager: {hasNode: pubkey => mockOperators.has(pubkey)},
    appConfig: {whitelist: ['*']},
    statisticsManager: {
        getStatistics: () => ({nodeStatistics: {}, fetchIssues: {nodes: {}, cluster: []}}),
        getDataFetch: () => mockTable
    }
}))
jest.mock('../logger', () => ({error: jest.fn(), info: jest.fn(), debug: jest.fn(), warn: jest.fn()}))

const statisticsRoutes = require('../server/routes/statistics-routes')

const operator = Keypair.random()
const stranger = Keypair.random()
mockOperators.add(operator.publicKey())
let nonce = Date.now()
let server

/**
 * Signs a GET the way admin-dashboard's api/interface.js does
 * @param {Keypair} keypair - signer
 * @param {string} route - the route the signature is made for, without the leading slash
 * @returns {{authorization: string}}
 */
function signed(keypair, route) {
    nonce += 1
    const payload = JSON.stringify(`${route}?nonce=${nonce}`)
    const messageHash = createHash('sha256').update(`${keypair.publicKey()}:${payload}`, 'utf8').digest()
    return {authorization: `${keypair.publicKey()}.${Buffer.from(keypair.sign(messageHash)).toString('hex')}.${nonce}`}
}

function get(path, headers = {}) {
    return new Promise((resolve, reject) => {
        http.get({host: '127.0.0.1', port: server.address().port, path, headers}, res => {
            let data = ''
            res.on('data', chunk => {
                data += chunk
            })
            res.on('end', () => resolve({status: res.statusCode, body: res.headers['content-type']?.includes('json') ? JSON.parse(data) : data}))
        }).on('error', reject)
    })
}

beforeAll(async () => {
    const app = express()
    statisticsRoutes(app)
    //eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => res.status(err.code || 500).json({error: err.message}))
    server = await new Promise(resolve => {
        const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
    })
})

afterAll(() => new Promise(resolve => server.close(resolve)))

describe('who may read the data fetch table', () => {
    test('a signed request from a cluster operator gets the table', async () => {
        expect(await get('/statistics/data-fetch', signed(operator, 'statistics/data-fetch'))).toEqual({status: 200, body: mockTable})
    })

    test('a request without a signature, or signed by a key outside the cluster, is refused', async () => {
        expect(await get('/statistics/data-fetch'))
            .toEqual({status: 401, body: {error: 'Unauthorized. Authorization header is required'}})
        expect(await get('/statistics/data-fetch', signed(stranger, 'statistics/data-fetch')))
            .toEqual({status: 401, body: {error: 'Unauthorized. Pubkey is not registered'}})
    })

    test('a signature made for the open statistics route does not open the table', async () => {
        expect(await get('/statistics/data-fetch', signed(operator, 'statistics')))
            .toEqual({status: 401, body: {error: 'Unauthorized. Invalid signature'}})
    })

    test('the open statistics route still answers without a signature', async () => {
        const {status, body} = await get('/statistics')
        expect([status, body.fetchIssues, body.sections]).toEqual([200, {nodes: {}, cluster: []}, undefined])
    })
})
