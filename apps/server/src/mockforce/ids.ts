import { randomBytes } from 'node:crypto'

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const CHECKSUM_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'

const STANDARD_PREFIXES: Readonly<Record<string, string>> = {
  Organization: '00D',
  Account: '001',
  Contact: '003',
  User: '005',
  Opportunity: '006',
  Lead: '00Q',
  Case: '500',
  Task: '00T',
  Event: '00U',
  RecordType: '012',
  PermissionSet: '0PS',
  PermissionSetGroup: '0PG',
  PermissionSetAssignment: '0Pa',
  Profile: '00e',
  SetupEntityAccess: '0J0',
  ExternalClientApplication: '0H4',
  CspTrustedSite: '0CS',
  RemoteProxy: '0rp',
  CorsWhitelistEntry: '0vy',
  ActiveScratchOrg: '2SR',
  ExternalCredential: '0pt',
  ExternalCredentialPrincipal: '0pu',
  NamedCredential: '0XA',
  ApexClass: '01p',
  ApexTrigger: '01q',
  ApexLog: '07L',
  Flow: '301',
  ConnectedApplication: '0H4',
  CustomObject: '01I',
  CustomField: '00N',
  ValidationRule: '03d',
  ObjectPermissions: '110',
  FieldPermissions: '01k',
  BulkJob: '750',
  ManagedEventSubscription: '18x',
}

/**
 * Generates an authentic 18-character case-insensitive Salesforce ID
 * (3-char key prefix + 12-char Base62 body + 3-char Salesforce checksum suffix).
 */
export function generateSalesforceId(prefix: string): string {
  const cleanPrefix = prefix.slice(0, 3).padEnd(3, '0')
  const bytes = randomBytes(12)
  let body = ''
  for (let i = 0; i < 12; i++) {
    body += BASE62[(bytes[i] ?? 0) % BASE62.length]
  }
  const id15 = `${cleanPrefix}${body}`
  return `${id15}${computeChecksumSuffix(id15)}`
}

export function prefixForObject(sobject: string): string {
  const direct = STANDARD_PREFIXES[sobject]
  if (direct !== undefined) return direct
  let hash = 0
  for (let i = 0; i < sobject.length; i++) {
    hash = (hash * 31 + sobject.charCodeAt(i)) >>> 0
  }
  const c1 = BASE62[hash % 36] ?? '0'
  const c2 = BASE62[(hash >>> 6) % 36] ?? '0'
  return `a${c1}${c2}`
}

export function computeChecksumSuffix(id15: string): string {
  let suffix = ''
  for (let chunk = 0; chunk < 3; chunk++) {
    let flags = 0
    for (let bit = 0; bit < 5; bit++) {
      const ch = id15.charAt(chunk * 5 + bit)
      if (ch >= 'A' && ch <= 'Z') {
        flags |= 1 << bit
      }
    }
    suffix += CHECKSUM_CHARS.charAt(flags)
  }
  return suffix
}
