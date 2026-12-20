/*eslint-disable no-undef */
const {generateKeyPairSync} = require('crypto')
const {
    getNodeKeypairs,
    buildConfig,
    changedConfig,
    getSignedEnvelope,
    makeDoc,
    acceptedSignature,
    submit,
    loadConfigManager
} = require('./helpers/config-manager-harness')

afterEach(() => {
    jest.clearAllTimers()
    jest.useRealTimers()
})

/**
 * Loads a manager that runs an applied config and returns a proposal by a node of that set, changed by the given edit
 * @param {function(object): void} edit - changes the proposed config
 * @returns {Promise<{configManager: object, model: object, envelope: object, before: object[]}>}
 */
async function proposalWith(edit) {
    const nodeKps = getNodeKeypairs(3)
    const config = buildConfig(nodeKps)
    const docs = [makeDoc({id: 'applied-1', config, signatures: [acceptedSignature(nodeKps[0]), acceptedSignature(nodeKps[1])], status: 'applied'})]
    const {configManager, model} = await loadConfigManager({docs, nodeKps})
    const proposed = changedConfig(config)
    edit(proposed, nodeKps)
    const envelope = getSignedEnvelope(proposed, nodeKps[0], {timestamp: Date.now() + 3_600_000})
    return {configManager, model, envelope, before: structuredClone(model.__all())}
}

describe('a new proposal by a node of the current set must be a config the nodes can use', () => {
    test.each([
        ['without a ws or wss scheme', 'host:30347'],
        ['with an IP address and no scheme', '8.8.8.8:9000'],
        ['with a port out of range', 'ws://host:99999'],
        ['with the http scheme', 'http://host:30347']
    ])('a node URL %s is refused and nothing is stored', async (_, url) => {
        const {configManager, model, envelope, before} = await proposalWith((proposed, nodeKps) => {
            proposed.nodes[nodeKps[0].publicKey()].url = url
        })

        const error = await submit(configManager, envelope).catch(e => e)

        expect(error.constructor.name).toBe('ValidationError')
        expect(error.message.startsWith('Invalid config. ')).toBe(true)
        expect(error.message).toContain('nodes.')
        expect(model.__all()).toEqual(before)
    })

    const publicKey = generateKeyPairSync('rsa', {modulusLength: 2048}).publicKey.export({type: 'spki', format: 'der'}).toString('base64')
    const smallKey = generateKeyPairSync('rsa', {modulusLength: 1024}).privateKey.export({type: 'pkcs8', format: 'der'}).toString('base64')

    test.each([
        ['an SPKI public key', publicKey],
        ['a 1024-bit private key', smallKey],
        ['text that is not base64', 'not base64']
    ])('a cluster key that is %s is refused, without its value in the message, and nothing is stored', async (_, key) => {
        const {configManager, model, envelope, before} = await proposalWith(proposed => {
            proposed.clusterSecret = key
        })

        const error = await submit(configManager, envelope).catch(e => e)

        expect(error.constructor.name).toBe('ValidationError')
        expect(error.message.startsWith('Invalid config. ')).toBe(true)
        expect(error.message).not.toContain(key)
        expect(model.__all()).toEqual(before)
    })
})
