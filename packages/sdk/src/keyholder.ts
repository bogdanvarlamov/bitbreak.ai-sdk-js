// The keyholder runtime: what a keyholder's node does about content keys on its own. After every
// replay, when its member is an active keyholder (the charter's `keys` set) of a private colony, it
// writes the key entries keyDuties() asks for: the first epoch, a new epoch when a current one
// wraps a removed member, and grants of every epoch it holds to admitted keys and members that lack
// it. Passes run one at a time, a short while after the replays that call for them. It never logs
// a content key or a wrap.
import { keyDuties } from './content.js';
import type { Key } from './entries.js';
import type { ColonyLog } from './log.js';
import type { Logger } from './options.js';
import type { Writer } from './writer.js';

const DEBOUNCE_MS = 50;

export interface KeyRuntimeOptions {
  log: ColonyLog;
  writer: Writer;
  me: Key;
  logger: Logger;
}

export class KeyRuntime {
  private readonly offReplay: () => void;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private again = false;
  private stopped = false;

  constructor(private readonly o: KeyRuntimeOptions) {
    this.offReplay = o.log.onReplay(() => this.schedule());
    this.schedule();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.offReplay();
  }

  private schedule() {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.run();
    }, DEBOUNCE_MS);
  }

  private run() {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    this.pass()
      .catch((err) => {
        if (!this.stopped)
          this.o.logger.warn(`⚠️  the keyholder runtime could not check the content keys: ${err.message}`);
      })
      .finally(() => {
        this.running = false;
        if (this.again) {
          this.again = false;
          this.schedule();
        }
      });
  }

  private async pass() {
    const { log, writer, me, logger } = this.o;
    const st = await log.refresh();
    if (this.stopped) return;
    for (const draft of keyDuties(st, log.graph, me, log.keyring, log.address)) {
      if (this.stopped) return;
      const what = draft.kind === 'key.epoch' ? 'a new content-key epoch' : 'a content key to new members';
      try {
        await writer.write(draft);
        logger.info(`🔑 wrote ${what}`);
      } catch (err: any) {
        if (!this.stopped) logger.warn(`⚠️  could not write ${what}: ${err.rule ?? err.message}`);
      }
    }
  }
}
