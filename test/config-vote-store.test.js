/*eslint-disable no-undef */
const ConfigManager = require('../domain/config-manager')
const AppConfig = require('../domain/app-config')
const nonceProvider = require('../domain/nonce-provider')
const ConfigEnvelopeModel = require('../persistence-layer/models/contract-config')
const {connect, dropDatabase, disconnect} = require('../persistence-layer')
const HandlersManager = require('../server/ws/handlers/handlers-manager')
const ConnectionManager = require('../domain/connections-manager')
const NodeSettingsManager = require('../domain/node-settings-manager')
const constants = require('./constants')
const {getNodeKeypairs, buildConfig, changedConfig, getSignedEnvelope, submit} = require('./helpers/config-manager-harness')

//a proposal's transaction would need the network, so its build check passes here
jest.mock('../domain/blockchain-data-provider', () => ({
    ...jest.requireActual('../domain/blockchain-data-provider'),
    checkUpdateBuilds: jest.fn(() => Promise.resolve())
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
const baseConfig = buildConfig(nodeKps)
const proposed = changedConfig(baseConfig)
const storedKeys = ['nonce', 'pubkey', 'rejected', 'signature']
const ruleText = 'Invalid signature object: only pubkey, signature, nonce and rejected are allowed'
let configManager

beforeAll(async () => {
    const container = require('../domain/container')
    container.configManager = new ConfigManager()
    container.handlersManager = new HandlersManager()
    container.connectionManager = new ConnectionManager()
    container.nodeSettingsManager = new NodeSettingsManager()
    configManager = container.configManager

    const appConfig = new AppConfig({
        ...constants,
        dbConnectionString: 'mongodb://127.0.0.1:27017/reflector-orchestrator-test-config-vote-store',
        defaultNodes: nodeKps.map(kp => kp.publicKey())
    })
    await connect(appConfig.dbConnectionString)
    await configManager.init(appConfig.defaultNodes)
    //the first config is applied once a majority (3 of 5) signed it
    for (const kp of nodeKps.slice(0, 3))
        await submit(configManager, getSignedEnvelope(baseConfig, kp))
})

afterAll(async () => {
    tornDown = true
    for (const timer of armedTimers)
        clearTimeout(timer)
    setTimeoutSpy.mockRestore()
    await dropDatabase()
    await disconnect()
})

function storedProposal() {
    return ConfigEnvelopeModel.findOne({status: {$in: ['voting', 'pending', 'rejected']}}).sort({createdAt: -1}).lean().exec()
}

function sortedKeys(entry) {
    return Object.keys(entry).sort()
}

test('a new proposal whose signature carries an extra key is refused and nothing is stored', async () => {
    const other = structuredClone(baseConfig)
    other.contracts[Object.keys(other.contracts)[0]].period = 7777777
    const initiator = nodeKps[4]
    const nonceBefore = await nonceProvider.getSignatureNonce(initiator.publicKey())
    const countBefore = await ConfigEnvelopeModel.countDocuments()

    const envelope = getSignedEnvelope(other, initiator)
    envelope.signatures[0].extra = 1
    await expect(submit(configManager, envelope)).rejects.toThrow(ruleText)

    expect(await ConfigEnvelopeModel.countDocuments()).toBe(countBefore)
    expect(await nonceProvider.getSignatureNonce(initiator.publicKey())).toBe(nonceBefore)
})

test('a new proposal and its votes store exactly the checked fields', async () => {
    await submit(configManager, getSignedEnvelope(proposed, nodeKps[0]))
    const created = await storedProposal()
    expect(created.status).toBe('voting')
    expect(created.signatures).toHaveLength(1)
    expect(sortedKeys(created.signatures[0])).toEqual(storedKeys)

    //a new vote
    const approval = getSignedEnvelope(proposed, nodeKps[1])
    await submit(configManager, approval)
    let stored = await storedProposal()
    expect(stored.signatures).toHaveLength(2)
    const newVote = stored.signatures[1]
    expect(sortedKeys(newVote)).toEqual(storedKeys)
    expect(newVote).toEqual({...approval.signatures[0], rejected: false})

    //a changed vote
    const rejection = getSignedEnvelope(proposed, nodeKps[1], {rejected: true})
    await submit(configManager, rejection)
    stored = await storedProposal()
    expect(stored.signatures).toHaveLength(2)
    expect(sortedKeys(stored.signatures[1])).toEqual(storedKeys)
    expect(stored.signatures[1]).toEqual(rejection.signatures[0])
})

test.each([
    ['an extra key', () => ({extra: 1})],
    ['two extra keys', () => ({extra: 1, other: 2})]
])('a vote carrying %s is refused and nothing changes', async (name, buildExtra) => {
    const voter = nodeKps[2]
    const voterKey = voter.publicKey()
    const before = await storedProposal()
    const nonceBefore = await nonceProvider.getSignatureNonce(voterKey)

    const envelope = getSignedEnvelope(proposed, voter)
    Object.assign(envelope.signatures[0], buildExtra(voterKey))
    await expect(submit(configManager, envelope)).rejects.toThrow(ruleText)

    const after = await storedProposal()
    expect(after.signatures).toEqual(before.signatures)
    expect(after.status).toBe(before.status)
    expect(await nonceProvider.getSignatureNonce(voterKey)).toBe(nonceBefore)
})

test.each([
    ['without rejected', undefined],
    ['with rejected false', false]
])('a vote %s is stored with rejected false', async (name, rejected) => {
    const voter = nodeKps[3]
    const envelope = getSignedEnvelope(proposed, voter)
    if (rejected === undefined)
        delete envelope.signatures[0].rejected
    else
        envelope.signatures[0].rejected = rejected
    await submit(configManager, envelope)

    const stored = await storedProposal()
    const entry = stored.signatures.find(s => s.pubkey === voter.publicKey())
    expect(sortedKeys(entry)).toEqual(storedKeys)
    expect(entry.rejected).toBe(false)
    expect(entry.nonce).toBe(envelope.signatures[0].nonce)
})
