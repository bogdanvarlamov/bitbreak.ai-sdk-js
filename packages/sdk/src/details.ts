// Colony details: what an inviter passes to an invitee so that its node can open the colony. They
// hold the log's address, the colony's name and founder, addresses of nodes to dial, and for a
// private colony its network key, and for a colony with a password the password. The SDK reads and
// writes them as one string, so they can travel as a file or a link. A private colony's details are
// secret: they let their holder onto the colony's network and read its log.
import { isKey, type Key } from './entries.js';
import { BitbreakError } from './errors.js';
import { PROTOCOL } from './version.js';

const PREFIX = 'bitbreak-colony:';
const NETWORK_KEY = /^[0-9a-fA-F]{64}$/;

export interface ColonyDetails {
  /** The protocol version of the colony, `bitbreak/0.2`. */
  protocol: string;
  /** The colony log's OrbitDB address. */
  address: string;
  name: string;
  /** The founder's member key, which the log's name commits to. */
  founder: Key;
  /** Addresses of the inviter's node, and of other nodes it knows, to dial first. */
  bootstrap: string[];
  /** A private colony's network key. */
  networkKey?: string;
  /** The colony's password, when it has one. */
  password?: string;
}

const invalid = (why: string) =>
  new BitbreakError('bad_request', `these aren't colony details: ${why}`, { rule: 'invalid-details' });

/** Write colony details as one string. */
export function formatColonyDetails(d: ColonyDetails): string {
  const out: ColonyDetails = {
    protocol: d.protocol,
    address: d.address,
    name: d.name,
    founder: d.founder,
    bootstrap: [...d.bootstrap],
  };
  if (d.networkKey) out.networkKey = d.networkKey;
  if (d.password) out.password = d.password;
  return PREFIX + Buffer.from(JSON.stringify(out), 'utf8').toString('base64url');
}

/**
 * Read colony details from the string formatColonyDetails wrote, with or without surrounding
 * whitespace. Throws `bad_request` when they aren't colony details, and `unsupported_protocol` when
 * they are another protocol version's.
 */
export function parseColonyDetails(text: string): ColonyDetails {
  if (typeof text !== 'string') throw invalid('expected a string');
  const s = text.trim();
  if (!s.startsWith(PREFIX)) throw invalid(`they start with "${PREFIX}"`);
  let d: any;
  try {
    d = JSON.parse(Buffer.from(s.slice(PREFIX.length), 'base64url').toString('utf8'));
  } catch {
    throw invalid('the text after the prefix is not valid');
  }
  if (typeof d !== 'object' || d === null || Array.isArray(d)) throw invalid('expected an object');
  if (typeof d.protocol !== 'string') throw invalid('no protocol');
  if (d.protocol !== PROTOCOL)
    throw new BitbreakError(
      'unsupported_protocol',
      `the colony uses protocol ${d.protocol}, and this SDK implements ${PROTOCOL}`,
      { rule: 'unsupported-protocol', details: { found: d.protocol } },
    );
  if (typeof d.address !== 'string' || !d.address) throw invalid('no address');
  if (typeof d.name !== 'string') throw invalid('no name');
  if (!isKey(d.founder)) throw invalid('no founder key');
  if (!Array.isArray(d.bootstrap) || !d.bootstrap.every((a: unknown) => typeof a === 'string'))
    throw invalid('bootstrap must be a list of addresses');
  if (d.networkKey !== undefined && (typeof d.networkKey !== 'string' || !NETWORK_KEY.test(d.networkKey)))
    throw invalid('a network key is 64 hex characters');
  if (d.password !== undefined && (typeof d.password !== 'string' || !d.password))
    throw invalid('a password is a non-empty string');
  const out: ColonyDetails = {
    protocol: d.protocol,
    address: d.address,
    name: d.name,
    founder: d.founder,
    bootstrap: d.bootstrap,
  };
  if (d.networkKey !== undefined) out.networkKey = d.networkKey;
  if (d.password !== undefined) out.password = d.password;
  return out;
}
