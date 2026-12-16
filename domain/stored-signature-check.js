const {verifySignature, getMajority} = require('@reflector/reflector-shared')

/**
 * Checks a stored config item against the signatures stored with it.
 * @param {{envelope: {config: {getSignaturePayloadHash: Function}, signatures: Array}}} configItem - the loaded config item
 * @param {string[]|null} [votingSet] - node keys whose approvals must reach a majority, or null to skip that check
 * @returns {string|null} null when the stored form matches, else the reason
 */
function findSignatureMismatch(configItem, votingSet = null) {
    const {config, signatures} = configItem.envelope
    const failing = []
    const verifiedApprovers = new Set()
    for (const {pubkey, nonce, rejected, signature} of signatures) {
        let verified = false
        try {
            const hash = config.getSignaturePayloadHash(pubkey, nonce, rejected)
            verified = verifySignature(pubkey, signature, hash)
        } catch (e) {
            verified = false
        }
        if (!verified)
            failing.push(pubkey)
        else if (!rejected)
            verifiedApprovers.add(pubkey)
    }
    if (failing.length > 0)
        return `${failing.length} of ${signatures.length} stored signatures do not verify: ${failing.join(', ')}`
    if (votingSet) {
        const approvals = votingSet.filter(key => verifiedApprovers.has(key)).length
        const majority = getMajority(votingSet.length)
        if (approvals < majority)
            return `${approvals} verifying approvals from the ${votingSet.length} current nodes, ${majority} needed`
    }
    return null
}

module.exports = {findSignatureMismatch}
