// Admission: how a ticket holder becomes admitted. Each node runs a second libp2p host, separate
// from Helia's, that serves only /bitbreak/admit/0.4.0: the main host of a private colony connects
// only to members, so a ticket holder can't reach it before it is admitted, and letting it through
// would open every Helia protocol to it.
//
// One connection carries one JSON request and one JSON answer. The request proves two things: that
// its sender holds the ticket (a signature by the ticket key, whose public key the invitation
// records) and that it holds the member key it asks to admit (a signature by that key's OrbitDB
// identity). The requester dials from its own transport key, so Noise proves it holds the peer id it
// asks to bind. The admitter checks the invitation against its replayed state and its clock, then
// writes `member.admit` at once (automatic approval) or keeps the request until its operator admits
// or refuses it (manual approval). A pending requester sends the same request again until it is
// answered. Tickets, their secrets and signatures are never logged.
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { privateKeyFromRaw, publicKeyFromRaw } from '@libp2p/crypto/keys';
import { noise } from '@libp2p/noise';
import { tcp } from '@libp2p/tcp';
import { webSockets } from '@libp2p/websockets';
import { yamux } from '@libp2p/yamux';
import { multiaddr } from '@multiformats/multiaddr';
import { createLibp2p } from 'libp2p';
import type { MemberIdentityDoc } from './datadir.js';
import { isB64U32, isHash, isKey, type Hash, type Key } from './entries.js';
import { BitbreakError, type BitbreakErrorCode } from './errors.js';
import type { Logger } from './options.js';
import type { ColonyState, InvitationInfo } from './replay.js';
import type { Ticket } from './ticket.js';
import { PROTOCOL } from './version.js';

export const ADMIT_PROTOCOL = '/bitbreak/admit/0.4.0';
const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_ANSWER_BYTES = 16 * 1024;
const READ_TIMEOUT_MS = 10_000;
const MAX_CONNECTIONS = 16;
const DIAL_TIMEOUT_MS = 10_000;
/**
 * The most new connections a second the admission host accepts from one remote host (libp2p's
 * `inboundConnectionThreshold`, at its default). It protects an internet-facing host. Behind a tunnel
 * every connection arrives from the tunnel's local address, so the limit applies to all requesters
 * together, and a requester that is turned away tries again (UNREACHABLE_RETRY_MS).
 */
const INBOUND_CONNECTIONS_PER_SECOND = 5;
/**
 * How long a requester keeps trying when no admitter answers: a connection the admission host
 * refused for exceeding its limit on new connections, a reset or a timeout. Answers, refusals
 * included, are never retried. Waits double from RETRY_FIRST_MS up to RETRY_MAX_MS.
 */
const UNREACHABLE_RETRY_MS = 8_000;
const RETRY_FIRST_MS = 250;
const RETRY_MAX_MS = 2_000;

/** A member's OrbitDB identity as a request carries it: what verifying it needs. */
export type MemberIdentity = MemberIdentityDoc;

export interface AdmissionRequest {
  protocol: string;
  address: string;
  invitation: Hash;
  /** The admission host's peer id the request is for. */
  admitter: string;
  /** The member key to admit. */
  key: Key;
  /** The requester's main peer id. */
  peer: string;
  /** The requester's X25519 public key. */
  enc: string;
  name?: string;
  identity: MemberIdentity;
  /** Ed25519 signature by the ticket key over signedBytes(), base64url. */
  ticketSig: string;
  /** Signature by the member key's identity over signedBytes(), as OrbitDB writes it. */
  memberSig: string;
}

export type AdmissionAnswer =
  | { status: 'admitted'; entry: Hash }
  | { status: 'pending'; request: string }
  | { status: 'refused'; code: BitbreakErrorCode; rule: string; message: string };

/** A request waiting for its admitter's operator. */
export interface AdmissionRequestView {
  /** Its id: the first 12 hex characters of sha256(`<invitation>\n<key>`). */
  id: string;
  invitation: Hash;
  key: Key;
  peer: string;
  name: string | null;
  as: 'founding' | 'member';
  role: string | null;
  /** When it arrived, by this node's clock. */
  at: number;
}

/** What both signatures sign: UTF-8 JSON of these fields, in this order, `name` null when absent. */
export function signedBytes(r: Omit<AdmissionRequest, 'identity' | 'ticketSig' | 'memberSig'>): Uint8Array {
  const { protocol, address, invitation, admitter, key, peer, enc } = r;
  const name = r.name ?? null;
  return new TextEncoder().encode(JSON.stringify({ protocol, address, invitation, admitter, key, peer, enc, name }));
}

export function requestId(invitation: Hash, key: Key): string {
  return createHash('sha256').update(`${invitation}\n${key}`, 'utf8').digest('hex').slice(0, 12);
}

/** Sign a request's bytes with the ticket's secret. */
export async function ticketSignature(secret: string, bytes: Uint8Array): Promise<string> {
  const key = privateKeyFromRaw(Buffer.from(secret, 'base64url'));
  return Buffer.from(await key.sign(bytes)).toString('base64url');
}

// ---- the admission host ------------------------------------------------------------------------

export interface AdmissionHost {
  /** The admission host's peer id. */
  peerId: string;
  /** Its listen addresses, each ending in /p2p/<peer id>. */
  addresses(): string[];
  stop(): Promise<void>;
}

export interface AdmissionHostOptions {
  privateKey: any;
  listen: string[];
  onRequest: (request: unknown, remotePeer: string) => Promise<AdmissionAnswer>;
  logger: Logger;
}

export async function startAdmissionHost(o: AdmissionHostOptions): Promise<AdmissionHost> {
  const node: any = await createLibp2p({
    privateKey: o.privateKey,
    addresses: { listen: o.listen },
    transports: [tcp(), webSockets()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    connectionManager: { maxConnections: MAX_CONNECTIONS, inboundConnectionThreshold: INBOUND_CONNECTIONS_PER_SECOND },
  } as any);
  await node.handle(
    ADMIT_PROTOCOL,
    async (stream: any, connection: any) => {
      let answer: AdmissionAnswer;
      try {
        const text = new TextDecoder().decode(await readAll(stream, MAX_REQUEST_BYTES, READ_TIMEOUT_MS));
        answer = await o.onRequest(JSON.parse(text), connection.remotePeer.toString());
      } catch (err: any) {
        answer = refused('bad_request', 'bad-ticket', `the request can't be read: ${err.message}`);
      }
      try {
        stream.send(new TextEncoder().encode(JSON.stringify(answer)));
        await stream.close();
      } catch {
        // The requester went away; it sends the request again.
      }
      await connection.close().catch(() => {});
    },
    { maxInboundStreams: 1 },
  );
  await node.start();
  const peerId = node.peerId.toString();
  return {
    peerId,
    addresses: () =>
      node.getMultiaddrs().map((a: any) => {
        const s = a.toString();
        return s.includes('/p2p/') ? s : `${s}/p2p/${peerId}`;
      }),
    stop: () => node.stop(),
  };
}

async function readAll(stream: any, max: number, timeoutMs: number, signal?: AbortSignal): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let n = 0;
  const timer = setTimeout(() => stream.abort?.(new Error('timed out reading')), timeoutMs);
  const onAbort = () => stream.abort?.(new Error('aborted'));
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for await (const c of stream) {
      const bytes: Uint8Array = c.subarray();
      n += bytes.length;
      if (n > max) throw new Error(`more than ${max} bytes`);
      chunks.push(bytes);
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  return Buffer.concat(chunks);
}

const refused = (code: BitbreakErrorCode, rule: string, message: string): AdmissionAnswer => ({
  status: 'refused',
  code,
  rule,
  message,
});

// ---- the requester ----------------------------------------------------------------------------

export interface RequestAdmissionOptions {
  /** This node's transport key: the admitter checks that the connection comes from `request.peer`. */
  privateKey: any;
  ticket: Ticket;
  /** The request for each admitter peer id in the ticket. */
  requests: Map<string, AdmissionRequest>;
  signal?: AbortSignal;
}

/**
 * Ask the ticket's admitters, one address after another, until one answers. When a whole pass gets
 * no answer, it tries again after a growing wait, for up to UNREACHABLE_RETRY_MS: an admission host
 * turns away new connections from one host past INBOUND_CONNECTIONS_PER_SECOND, and that clears
 * within a second. The attempts use a short-lived libp2p client that is stopped afterwards. Throws
 * `block_not_found` (`admitter-unreachable`) when none answers in that time.
 */
export async function requestAdmission(o: RequestAdmissionOptions): Promise<AdmissionAnswer> {
  const client: any = await createLibp2p({
    privateKey: o.privateKey,
    addresses: { listen: [] },
    transports: [tcp(), webSockets()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
  } as any);
  let errors: string[];
  const giveUpAt = Date.now() + UNREACHABLE_RETRY_MS;
  let wait = RETRY_FIRST_MS;
  try {
    for (;;) {
      errors = [];
      for (const admitter of o.ticket.admitters) {
        const request = o.requests.get(admitter.peer);
        if (!request) continue;
        for (const addr of admitter.addrs) {
          if (o.signal?.aborted) break;
          try {
            const ma = multiaddr(addr.includes('/p2p/') ? addr : `${addr}/p2p/${admitter.peer}`);
            const signal = o.signal
              ? AbortSignal.any([o.signal, AbortSignal.timeout(DIAL_TIMEOUT_MS)])
              : AbortSignal.timeout(DIAL_TIMEOUT_MS);
            const stream = await client.dialProtocol(ma, ADMIT_PROTOCOL, { signal });
            stream.send(new TextEncoder().encode(JSON.stringify(request)));
            await stream.close();
            const answer = JSON.parse(
              new TextDecoder().decode(await readAll(stream, MAX_ANSWER_BYTES, READ_TIMEOUT_MS, o.signal)),
            );
            if (isAnswer(answer)) return answer;
            errors.push(`${addr}: not an admission answer`);
          } catch (err: any) {
            errors.push(`${addr}: ${err.message}`);
          } finally {
            await client.hangUp(multiaddr(addr)).catch(() => {});
          }
        }
      }
      if (o.signal?.aborted || errors.length === 0 || Date.now() + wait > giveUpAt) break;
      await sleep(wait, undefined, { signal: o.signal }).catch(() => {});
      wait = Math.min(wait * 2, RETRY_MAX_MS);
    }
  } finally {
    await client.stop().catch(() => {});
  }
  throw new BitbreakError(
    'block_not_found',
    `no admitter named in the ticket answered: ${errors.join('; ') || 'no address to dial'}`,
    { rule: 'admitter-unreachable' },
  );
}

function isAnswer(a: any): a is AdmissionAnswer {
  if (typeof a !== 'object' || a === null) return false;
  if (a.status === 'admitted') return isHash(a.entry);
  if (a.status === 'pending') return typeof a.request === 'string';
  return a.status === 'refused' && typeof a.code === 'string' && typeof a.rule === 'string';
}

// ---- the desk ---------------------------------------------------------------------------------

export interface AdmissionDeskOptions {
  /** The colony's state, replayed from everything the log holds now. */
  state: () => Promise<ColonyState>;
  /** This node's member key: the desk answers for this member's invitations only. */
  me: Key;
  /** This node's admission host's peer id. */
  admitPeerId: string;
  /** The colony log's address. */
  address: string;
  /** Write `member.admit` for a request, and resolve with its hash. */
  writeAdmit: (r: AdmissionRequest) => Promise<Hash>;
  /** Verify a signature by an OrbitDB identity's key (orbitdb.identities.verify). */
  verify: (signature: string, publicKey: string, data: string | Uint8Array) => Promise<boolean>;
  logger: Logger;
  clock?: () => number;
}

interface Pending {
  view: AdmissionRequestView;
  request: AdmissionRequest;
}

/** Rules of the Writer's check on `member.admit` that no later attempt at the same request can pass. */
const FINAL_RULES = new Set(['invitation-used', 'invitation-revoked', 'already-member', 'peer-taken', 'removed-key']);

/**
 * The admitter's side: answers requests against the state, and holds requests for manual approval.
 * Pending requests live in memory only: after a restart the requester's next resend makes them again.
 */
export class AdmissionDesk {
  private readonly pending = new Map<string, Pending>();
  /** Requests that were refused, by the operator or by the Writer, with the answer to resends. */
  private readonly refusals = new Map<string, AdmissionAnswer>();

  constructor(private readonly o: AdmissionDeskOptions) {}

  private now(): number {
    return (this.o.clock ?? Date.now)();
  }

  /** Answer one request that arrived from `remotePeer`. */
  async handle(raw: unknown, remotePeer: string): Promise<AdmissionAnswer> {
    const r = raw as AdmissionRequest;
    const bad = (why: string) => refused('not_allowed', 'bad-ticket', why);
    if (!isRequest(r)) return refused('bad_request', 'bad-ticket', 'the request is not an admission request');
    if (r.protocol !== PROTOCOL)
      return refused('unsupported_protocol', 'unsupported-protocol', `this node implements ${PROTOCOL}`);
    if (r.address !== this.o.address || r.admitter !== this.o.admitPeerId)
      return refused('invalid_reference', 'unknown-invitation', 'the request is for another colony or admitter');
    if (remotePeer !== r.peer) return bad('the request does not come from the peer id it names');
    const st = await this.o.state();
    const inv = st.invitations.get(r.invitation);
    if (!inv || inv.by !== this.o.me)
      return refused('invalid_reference', 'unknown-invitation', 'this admitter has no such invitation');
    const bytes = signedBytes(r);
    if (!(await verifyTicket(inv.ticket, r.ticketSig, bytes))) return bad("the request isn't signed by the ticket");
    if (!(await this.verifyMember(r, bytes))) return bad("the request isn't signed by the key it names");

    const id = requestId(r.invitation, r.key);
    const m = st.members.get(r.key);
    // Admitted already under this invitation: the answer to an earlier request was lost, or the
    // operator admitted it while the requester waited.
    if (m && (m.state === 'admitted' || m.state === 'member') && m.invitation === inv.hash && m.peer === r.peer) {
      this.pending.delete(id);
      return { status: 'admitted', entry: m.admittedAt };
    }
    if (m?.state === 'removed') return refused('not_allowed', 'removed-key', 'the key was removed from the colony');
    // Checked before a pending request is answered, so a request waits only while it can be admitted.
    const closed = this.closed(inv);
    if (closed) {
      this.pending.delete(id);
      return closed;
    }
    const earlier = this.refusals.get(id);
    if (earlier) return earlier;
    if (this.pending.has(id)) return { status: 'pending', request: id };
    if (this.now() >= inv.expires) return refused('wrong_state', 'ticket-expired', 'the ticket has expired');
    if (m && (m.state === 'admitted' || m.state === 'member'))
      return refused('wrong_state', 'already-member', 'the key is already admitted or a member');

    if (inv.approval === 'auto') return this.admitNow(r);
    this.pending.set(id, {
      request: r,
      view: {
        id,
        invitation: inv.hash,
        key: r.key,
        peer: r.peer,
        name: r.name ?? null,
        as: inv.as,
        role: inv.role,
        at: this.now(),
      },
    });
    this.o.logger.info(`🎟️  admission request ${id} waits for approval`);
    return { status: 'pending', request: id };
  }

  /** The requests waiting for approval, oldest first. */
  list(): AdmissionRequestView[] {
    return [...this.pending.values()].map((p) => ({ ...p.view }));
  }

  /** Admit a pending request: write its `member.admit`. Resolves with the entry's hash. */
  async admit(id: string): Promise<Hash> {
    const p = this.take(id);
    const inv = (await this.o.state()).invitations.get(p.request.invitation);
    const closed = inv && this.closed(inv);
    if (closed?.status === 'refused') {
      this.refusals.set(id, closed);
      throw new BitbreakError(closed.code, closed.message, { rule: closed.rule });
    }
    try {
      return await this.o.writeAdmit(p.request);
    } catch (err) {
      // A request the Writer can never admit is refused, so its requester stops waiting.
      if (err instanceof BitbreakError && FINAL_RULES.has(err.rule ?? ''))
        this.refusals.set(id, refused(err.code, err.rule!, err.message));
      else this.pending.set(id, p);
      throw err;
    }
  }

  /** Refuse a pending request. The requester's next resend is refused with `admission-refused`. */
  refuse(id: string): void {
    this.take(id);
    this.refusals.set(id, refused('not_allowed', 'admission-refused', 'the inviter refused the request'));
  }

  /**
   * Why the invitation admits nobody more, whoever asks: revoked, out of uses, or past the end of
   * the memberships it gives (`until` counts from the invitation), which would end the moment it
   * began. Null while it can admit.
   */
  private closed(inv: InvitationInfo): AdmissionAnswer | null {
    if (inv.revoked) return refused('wrong_state', 'invitation-revoked', 'the invitation was revoked');
    if (inv.admissions.length >= inv.uses)
      return refused('wrong_state', 'invitation-used', 'the invitation has no uses left');
    if (inv.until !== null && this.now() >= inv.until)
      return refused('wrong_state', 'membership-ended', 'the membership the invitation gives has already ended');
    return null;
  }

  private take(id: string): Pending {
    const p = this.pending.get(id);
    if (!p)
      throw new BitbreakError('not_found', `no admission request ${id} is waiting`, {
        rule: 'unknown-request',
      });
    this.pending.delete(id);
    return p;
  }

  private async admitNow(r: AdmissionRequest): Promise<AdmissionAnswer> {
    try {
      return { status: 'admitted', entry: await this.o.writeAdmit(r) };
    } catch (err: any) {
      if (err instanceof BitbreakError) return refused(err.code, err.rule ?? 'admission-refused', err.message);
      throw err;
    }
  }

  private async verifyMember(r: AdmissionRequest, bytes: Uint8Array): Promise<boolean> {
    const { id, publicKey, signatures, type } = r.identity;
    if (type !== 'publickey' || id !== r.key) return false;
    try {
      // What OrbitDB's verifyIdentity checks for the publickey provider: the identity's key signed
      // its id, and the id's key signed the identity's key. Then the request's own signature.
      return (
        (await this.o.verify(signatures.id, publicKey, id)) &&
        (await this.o.verify(signatures.publicKey, id, publicKey + signatures.id)) &&
        (await this.o.verify(r.memberSig, publicKey, bytes))
      );
    } catch {
      return false;
    }
  }
}

async function verifyTicket(ticket: string, sig: string, bytes: Uint8Array): Promise<boolean> {
  try {
    return await publicKeyFromRaw(Buffer.from(ticket, 'base64url')).verify(bytes, Buffer.from(sig, 'base64url'));
  } catch {
    return false;
  }
}

const str = (v: unknown, max = 1000) => typeof v === 'string' && v.length > 0 && v.length <= max;

function isRequest(r: any): r is AdmissionRequest {
  if (typeof r !== 'object' || r === null) return false;
  const id = r.identity;
  return (
    str(r.protocol, 64) &&
    str(r.address) &&
    isHash(r.invitation) &&
    str(r.admitter, 200) &&
    isKey(r.key) &&
    str(r.peer, 200) &&
    isB64U32(r.enc) &&
    (r.name === undefined || str(r.name, 200)) &&
    typeof id === 'object' &&
    id !== null &&
    str(id.id) &&
    str(id.publicKey) &&
    typeof id.signatures === 'object' &&
    id.signatures !== null &&
    str(id.signatures.id) &&
    str(id.signatures.publicKey) &&
    str(id.type, 64) &&
    str(r.ticketSig) &&
    str(r.memberSig)
  );
}
