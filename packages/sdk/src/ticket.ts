// Invitation tickets: what an inviter passes to the person it invites, as one string. A ticket names
// the colony, the invitation it redeems, the inviter's admission endpoints (admitters) and nodes to
// dial once admitted (bootstrap), and holds the ticket's secret: the Ed25519 private key whose public
// key the invitation entry records. Whoever holds the ticket can redeem it, so it travels like a
// password: as a private file, never in a log. The inviter's node never keeps the secret.
import { isHash, isKey, type Hash, type Key } from './entries.js';
import { BitbreakError } from './errors.js';
import { PROTOCOL } from './version.js';

const PREFIX = 'bitbreak-invite:';
/** The most addresses a ticket's bootstrap list, its admitter list, or one admitter, holds. */
export const MAX_ADDRESSES = 32;
/** An Ed25519 private key as libp2p holds it, 64 bytes (seed and public key), in base64url. */
const SECRET = /^[A-Za-z0-9_-]{86}$/;

/** An inviter's admission endpoint: its admission host's peer id and the addresses it listens on. */
export interface Admitter {
  peer: string;
  addrs: string[];
}

export interface Ticket {
  /** The protocol version of the colony, `bitbreak/0.4`. */
  protocol: string;
  /** The colony log's OrbitDB address. */
  address: string;
  name: string;
  /** The founder's member key, which the log's name commits to. */
  founder: Key;
  /** Members only may connect to a private colony's nodes. */
  private: boolean;
  /** The member.invite entry this ticket redeems. */
  invitation: Hash;
  /** Where to ask for admission. */
  admitters: Admitter[];
  /** Addresses of colony nodes to dial once admitted, each ending in /p2p/<peer id>. */
  bootstrap: string[];
  /** The ticket key's Ed25519 private key, libp2p's 64 raw bytes as base64url. */
  secret: string;
}

const invalid = (why: string) =>
  new BitbreakError('bad_request', `this isn't an invitation ticket: ${why}`, { rule: 'invalid-ticket' });

const strings = (v: unknown, max: number): v is string[] =>
  Array.isArray(v) && v.length <= max && v.every((a) => typeof a === 'string' && a.length > 0 && a.length <= 1000);

/** Write a ticket as one string. */
export function formatTicket(t: Ticket): string {
  const out: Ticket = {
    protocol: t.protocol,
    address: t.address,
    name: t.name,
    founder: t.founder,
    private: t.private,
    invitation: t.invitation,
    admitters: t.admitters.map((a) => ({ peer: a.peer, addrs: [...a.addrs] })),
    bootstrap: [...t.bootstrap],
    secret: t.secret,
  };
  return PREFIX + Buffer.from(JSON.stringify(out), 'utf8').toString('base64url');
}

/**
 * Read a ticket from the string formatTicket wrote, with or without surrounding whitespace. Throws
 * `bad_request` (`invalid-ticket`) when it isn't a ticket, and `unsupported_protocol` when it is
 * another protocol version's. Error messages never quote the ticket.
 */
export function parseTicket(text: string): Ticket {
  if (typeof text !== 'string') throw invalid('expected a string');
  const s = text.trim();
  if (!s.startsWith(PREFIX)) throw invalid(`a ticket starts with "${PREFIX}"`);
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
  if (typeof d.private !== 'boolean') throw invalid('private must be true or false');
  if (!isHash(d.invitation)) throw invalid('no invitation');
  if (
    !Array.isArray(d.admitters) ||
    d.admitters.length === 0 ||
    d.admitters.length > MAX_ADDRESSES ||
    !d.admitters.every(
      (a: any) => typeof a === 'object' && a !== null && typeof a.peer === 'string' && strings(a.addrs, MAX_ADDRESSES),
    )
  )
    throw invalid('admitters must be a list of { peer, addrs }');
  if (!strings(d.bootstrap, MAX_ADDRESSES)) throw invalid('bootstrap must be a list of addresses');
  if (typeof d.secret !== 'string' || !SECRET.test(d.secret)) throw invalid('no ticket secret');
  return {
    protocol: d.protocol,
    address: d.address,
    name: d.name,
    founder: d.founder,
    private: d.private,
    invitation: d.invitation,
    admitters: d.admitters.map((a: any) => ({ peer: a.peer, addrs: [...a.addrs] })),
    bootstrap: [...d.bootstrap],
    secret: d.secret,
  };
}
