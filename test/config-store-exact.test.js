/*eslint-disable no-undef */
const {StrKey} = require('@stellar/stellar-sdk')
const {Config, ConfigEnvelope} = require('@reflector/reflector-shared')
const ConfigManager = require('../domain/config-manager')
const ConfigEnvelopeModel = require('../persistence-layer/models/contract-config')
const {connect, dropDatabase, disconnect} = require('../persistence-layer')
const logger = require('../logger')
const {getNodeKeypairs, buildConfig, FAR_FUTURE} = require('./helpers/config-manager-harness')

//a proposal's transaction would need the network, so its build check passes here
jest.mock('../domain/blockchain-data-provider', () => ({
    ...jest.requireActual('../domain/blockchain-data-provider'),
    checkUpdateBuilds: jest.fn(() => Promise.resolve())
}))

jest.mock('../logger', () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    trace: jest.fn()
}))

//ConfigManager.init re-arms a timer for the life of the process; teardown clears the ones armed here
const realSetTimeout = global.setTimeout
const armedTimers = new Set()
let tornDown = false
const setTimeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation((fn, delay, ...args) => {
    if (tornDown)
        return undefined
    const timer = realSetTimeout((...callbackArgs) => {
        armedTimers.delete(timer)
        fn(...callbackArgs)
    }, delay, ...args)
    armedTimers.add(timer)
    return timer
})

const nodeKps = getNodeKeypairs(5)
const nodeKeys = nodeKps.map(kp => kp.publicKey())
const mismatchText = 'The stored config no longer matches its signatures'
let nonceCounter = Date.now()

function buildExactConfig() {
    const raw = buildConfig(nodeKps)
    raw.baseAssets = {}
    const daoId = StrKey.encodeContract(Buffer.alloc(32, 7))
    raw.contracts[daoId] = {
        type: 'dao',
        contractId: daoId,
        admin: nodeKeys[0],
        developer: nodeKeys[0],
        token: StrKey.encodeContract(Buffer.alloc(32, 9)),
        fee: 10000,
        initAmount: 1000,
        startDate: 1700000000000,
        depositParams: {}
    }
    return raw
}

//signs over the canonical form of the shared model, the one a node checks
function sign(config, kp, rejected = false) {
    const pubkey = kp.publicKey()
    const nonce = ++nonceCounter
    const hash = config.getSignaturePayloadHash(pubkey, nonce, rejected)
    return {pubkey, nonce, rejected, signature: Buffer.from(kp.sign(Buffer.from(hash, 'hex'))).toString('hex')}
}

function buildDoc(status, signers, rejectedSigners = []) {
    const config = new Config(buildExactConfig())
    expect(config.isValid).toBe(true)
    return {
        config: config.toPlainObject(),
        signatures: [
            ...signers.map(kp => sign(config, kp)),
            ...rejectedSigners.map(kp => sign(config, kp, true))
        ],
        timestamp: 0,
        expirationDate: FAR_FUTURE,
        status
    }
}

async function startOrchestrator() {
    const container = require('../domain/container')
    container.configManager = new ConfigManager()
    await container.configManager.init(nodeKeys)
}

function mismatchCalls() {
    return logger.error.mock.calls.filter(([entry]) => entry && entry.msg === mismatchText)
}

beforeAll(async () => {
    await connect('mongodb://127.0.0.1:27017/reflector-orchestrator-test-config-store-exact')
})

beforeEach(async () => {
    logger.error.mockClear()
    await ConfigEnvelopeModel.deleteMany({})
})

afterAll(async () => {
    tornDown = true
    for (const timer of armedTimers)
        clearTimeout(timer)
    await dropDatabase()
    await disconnect()
    setTimeoutSpy.mockRestore()
})

test('a config with baseAssets {} and a DAO depositParams {} keeps its hash and its signatures through a save and a reload', async () => {
    const original = new ConfigEnvelope(buildDoc('applied', nodeKps.slice(0, 3)))
    expect(original.config.toPlainObject().baseAssets).toEqual({})

    const saved = await new ConfigEnvelopeModel({...original.toPlainObject(), status: 'applied', expirationDate: FAR_FUTURE}).save()
    const reloaded = await ConfigEnvelopeModel.findById(saved._id)
    const envelope = new ConfigEnvelope(reloaded.toPlainObject())

    expect(envelope.config.isValid).toBe(true)
    expect(envelope.config.getHash()).toBe(original.config.getHash())
    expect(envelope.verifySignatures(nodeKeys).valid).toBe(true)
})

test('a stored config edited after signing is named at start, and the orchestrator starts', async () => {
    const doc = await ConfigEnvelopeModel.create(buildDoc('applied', nodeKps.slice(0, 3)))
    const contractId = Object.keys(doc.config.contracts).find(id => doc.config.contracts[id].type !== 'dao')
    await ConfigEnvelopeModel.updateOne({_id: doc._id}, {$set: {[`config.contracts.${contractId}.decimals`]: 3}})

    await expect(startOrchestrator()).resolves.toBeUndefined()

    const calls = mismatchCalls()
    expect(calls).toHaveLength(1)
    const logged = calls[0][0]
    expect(logged.id).toBe(doc._id.toString())
    expect(logged.status).toBe('applied')
    const stored = await ConfigEnvelopeModel.findById(doc._id)
    expect(logged.hash).toBe(new ConfigEnvelope(stored.toPlainObject()).config.getHash())
    expect(typeof logged.reason).toBe('string')
})

test('a stored config that verifies gives no line', async () => {
    await ConfigEnvelopeModel.create(buildDoc('applied', nodeKps.slice(0, 3)))
    await ConfigEnvelopeModel.create(buildDoc('voting', nodeKps.slice(0, 1)))

    await startOrchestrator()

    expect(mismatchCalls()).toHaveLength(0)
})

test('an open PENDING proposal with fewer verifying approvals than the majority of the current node set is named', async () => {
    await ConfigEnvelopeModel.create(buildDoc('applied', nodeKps.slice(0, 3)))
    //2 approvals and a rejection: 2 of 5 nodes approve, the majority is 3
    const proposal = await ConfigEnvelopeModel.create(buildDoc('pending', nodeKps.slice(0, 2), nodeKps.slice(2, 3)))

    await startOrchestrator()

    const calls = mismatchCalls()
    expect(calls).toHaveLength(1)
    expect(calls[0][0].id).toBe(proposal._id.toString())
    expect(calls[0][0].status).toBe('pending')
})
