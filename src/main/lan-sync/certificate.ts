// tsyringe, used by @peculiar/x509, needs this polyfill to be loaded first.
import 'reflect-metadata'
import { createHash, KeyObject, randomBytes, webcrypto, X509Certificate } from 'node:crypto'
import * as x509 from '@peculiar/x509'

export interface LanSyncCertificate {
  /** PEM */
  cert: string
  /** PEM, PKCS#8 */
  key: string
}

const ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' } as const

/** A self-signed ECDSA P-256 certificate. The name says nothing about the PC or its owner. */
export async function generateCertificate(): Promise<LanSyncCertificate> {
  x509.cryptoProvider.set(webcrypto as unknown as Crypto)
  const keys = await webcrypto.subtle.generateKey(ALGORITHM, true, ['sign', 'verify'])
  const serial = randomBytes(16)
  serial[0] = (serial[0] & 0x7f) | 0x01
  const certificate = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: serial.toString('hex'),
    name: 'CN=Chatbox LAN sync',
    notBefore: new Date(Date.now() - 24 * 60 * 60 * 1000),
    notAfter: new Date('2049-01-01T00:00:00Z'),
    signingAlgorithm: ALGORITHM,
    keys: keys as unknown as CryptoKeyPair,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
    ],
  })
  const key = KeyObject.from(keys.privateKey).export({ type: 'pkcs8', format: 'pem' }) as string
  return { cert: certificate.toString('pem'), key }
}

/** base64url SHA-256 of the DER certificate: the pin in the pairing text. */
export function certificateFingerprint(certPem: string): string {
  // A copy, because the Node typings of this repository do not accept a Buffer here.
  return createHash('sha256')
    .update(new Uint8Array(new X509Certificate(certPem).raw))
    .digest('base64url')
}
