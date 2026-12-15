/**
 * 手填 token 凭证自测：`node src/desktop-auth.test.mjs`
 */

import assert from 'node:assert/strict'
import { manualCredential, looksLikeJwt } from './desktop-auth.js'

const results = []
let failures = 0

function test(name, body) {
  try {
    body()
    results.push(`PASS  ${name}`)
  } catch (error) {
    failures += 1
    results.push(`FAIL  ${name}\n        ${error instanceof Error ? error.message : String(error)}`)
  }
}

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt = [
  encode({ alg: 'HS256', typ: 'JWT' }),
  encode({ sub: 'u-1', username: 'bugu', email: 'bugu@example.test', exp: 4_000_000_000 }),
  'signature-not-verified',
].join('.')

test('manualCredential reads identity and expiry from the JWT claims', () => {
  assert.equal(looksLikeJwt(jwt), true)
  const credential = manualCredential(jwt, 'settings')
  assert.equal(credential.token, jwt)
  assert.equal(credential.source, 'settings')
  assert.equal(credential.authorization(), `Bearer ${jwt}`)
  assert.equal(credential.displayName, 'bugu')
  assert.equal(credential.isExpired(1_000), false)
  assert.equal(credential.isExpired(4_000_000_000_001), true)
})

test('manualCredential describe() never leaks the token', () => {
  const described = manualCredential(jwt, 'env').describe()
  assert.equal(described.source, 'env')
  assert.equal(described.tokenBytes, jwt.length)
  assert.ok(!JSON.stringify(described).includes(jwt))
  assert.equal(described.loginMethod, 'env')
})

test('manualCredential tolerates any non-empty string', () => {
  const credential = manualCredential('  opaque-token  ', 'settings')
  assert.equal(credential.token, 'opaque-token')
  assert.equal(credential.displayName, '')
  assert.equal(credential.expiresAtMs, undefined)
  assert.equal(credential.isExpired(), false)
})

for (const line of results) console.log(line)
if (failures > 0) {
  console.error(`desktop-auth: ${failures} of ${results.length} cases FAILED`)
  process.exit(1)
}
console.log(`desktop-auth: all ${results.length} cases passed`)
