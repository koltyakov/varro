import type { LocalServerAccount } from './process-inspection';
import { ProcessInspectionTimeoutError } from './process-inspection-error';
import { ConnectionDeclinedError } from './server-crash';

/**
 * `trust` also accepts later listeners with the same owner at this endpoint.
 * `unavailable` blocks the connection without recording a refusal, because nobody was asked.
 */
export type ServerConnectionConsent = 'cancel' | 'connect' | 'trust' | 'unavailable';

/** Coordinates consent; process management remains governed by the ownership lease. */
export class ServerConnectionAdmission {
  private generation = 0;
  private consentVersion = 0;
  private admitted: { url: string; account: LocalServerAccount; managed: boolean } | null = null;
  private operation: Promise<void> | null = null;
  private checkedAt = 0;
  private external = false;
  private streamOpened = false;
  private requiresConsent = false;
  private declinedUrl: string | undefined;

  constructor(
    private readonly getUrl: () => string,
    private readonly inspect: () => Promise<LocalServerAccount>,
    private readonly confirm: (
      account: LocalServerAccount,
      url: string
    ) => Promise<ServerConnectionConsent>,
    private readonly verifyManagedConnection: () => Promise<boolean> = async () => false,
    private readonly isTrusted: (url: string, account: LocalServerAccount) => boolean = () => false,
    private readonly trust: (url: string, account: LocalServerAccount) => void = () => {}
  ) {}

  get isExternal(): boolean {
    return this.external;
  }

  get confirmedAccount(): LocalServerAccount | undefined {
    return this.admitted?.url === this.getUrl() ? this.admitted.account : undefined;
  }

  /** Whether the user refused this endpoint and has not retried since. */
  get isDeclined(): boolean {
    return this.declinedUrl === this.getUrl();
  }

  /** The user asked to connect again, so the next check may prompt. */
  allowPrompt() {
    this.declinedUrl = undefined;
  }

  get verificationExpiresAt(): number {
    return this.admitted ? this.checkedAt + 1000 : 0;
  }

  reset() {
    this.generation += 1;
    this.consentVersion += 1;
    this.admitted = null;
    this.checkedAt = 0;
    this.external = false;
    this.streamOpened = false;
    this.requiresConsent = false;
    this.declinedUrl = undefined;
    this.operation = null;
  }

  invalidateConsent() {
    this.consentVersion += 1;
    this.requiresConsent = true;
    this.checkedAt = 0;
    this.streamOpened = true;
  }

  async admit() {
    if (this.operation) return this.operation;
    const generation = this.generation;
    let consentVersion = this.consentVersion;
    const url = this.getUrl();
    const assertCurrent = () => {
      if (generation !== this.generation || url !== this.getUrl())
        throw new Error('OpenCode connection changed during verification');
    };
    const operation = (async () => {
      // A supplied Authorization header does not prove the server enforces it.
      let account = await this.inspect();
      assertCurrent();
      const previous = this.admitted?.url === url ? this.admitted : undefined;
      // Managed provenance is not uncertainty consent. Revalidate it on every
      // strict admission instead of transferring approval to an unregistered listener.
      const previousAccount = previous?.managed ? undefined : previous?.account;
      const approvedAccount = this.requiresConsent ? undefined : previousAccount;
      if (
        account.kind === 'unknown' &&
        !(approvedAccount?.kind === 'unknown' && approvedAccount.identity === account.identity)
      ) {
        // Retry fresh evidence once before turning a transient inspection failure
        // into a modal. Never substitute the last successful observation.
        account = await this.inspect();
        assertCurrent();
      }
      const managed = account.kind === 'unknown' && (await this.verifyManagedConnection());
      assertCurrent();
      const consentApplies =
        account.kind === approvedAccount?.kind &&
        (account.identity !== undefined || account.kind === 'unknown') &&
        account.identity === approvedAccount.identity;
      // Explicit uncertainty consent covers this connection only. verify(true)
      // requires a new decision on reconnect; fresh observations detect known changes.
      // Stored trust suppresses only this dialog, for the owner that was just inspected.
      if (
        account.kind !== 'same-user' &&
        !managed &&
        !consentApplies &&
        !this.isTrusted(url, account)
      ) {
        // A slow lookup must not interrupt a connection that was verified before. The
        // caller retries, and nothing uses the connection until an inspection succeeds.
        if (account.timedOut && previous && !previous.account.timedOut)
          throw new ProcessInspectionTimeoutError(
            'Checking which OS user owns the OpenCode server timed out; the server was left untouched'
          );
        // An answer given after an earlier invalidation is a new decision.
        consentVersion = this.consentVersion;
        const confirmed = await this.confirm(account, url);
        assertCurrent();
        if (confirmed === 'cancel') this.declinedUrl = url;
        if (confirmed === 'cancel' || confirmed === 'unavailable')
          throw new ConnectionDeclinedError();
        const verified = await this.inspect();
        assertCurrent();
        const recoveredSameUser =
          account.kind === 'unknown' &&
          verified.kind === 'same-user' &&
          verified.identity !== undefined &&
          (account.identity === undefined || account.identity === verified.identity);
        if (
          !recoveredSameUser &&
          (verified.kind !== account.kind || verified.identity !== account.identity)
        ) {
          if (verified.timedOut)
            throw new ProcessInspectionTimeoutError(
              'Rechecking which OS user owns the OpenCode server timed out; the server was left untouched'
            );
          throw new Error(
            'OpenCode listener changed while confirmation was open; reconnect to verify it'
          );
        }
        // A recheck that timed out adds nothing to the evidence the user answered.
        if (!verified.timedOut) account = verified;
        if (confirmed === 'trust' && consentVersion === this.consentVersion)
          this.trust(url, account);
      }
      assertCurrent();
      // This approval starts a new connection, so it covers that connection's first event stream.
      // An earlier connection, such as one whose reconnect was refused, already used up its own.
      if (!previous) this.streamOpened = false;
      this.admitted = { url, account, managed };
      this.declinedUrl = undefined;
      // Missing SID evidence remains unknown. A verified Varro registration
      // admits its own process without downgrading it to an external server.
      this.external = account.kind !== 'same-user' && !managed;
      if (consentVersion === this.consentVersion) {
        this.checkedAt = Date.now();
        this.requiresConsent = false;
      } else {
        this.checkedAt = 0;
        this.requiresConsent = true;
        this.streamOpened = true;
      }
    })();
    this.operation = operation;
    try {
      await operation;
    } catch (error) {
      // Retain the prior decision, not its expired verification window. No
      // request can use it until a new inspection succeeds. Refusal and real
      // uncertainty still revoke admission as before.
      if (generation === this.generation) {
        this.checkedAt = 0;
        if (!(error instanceof ProcessInspectionTimeoutError)) this.admitted = null;
      }
      throw error;
    } finally {
      if (this.operation === operation) this.operation = null;
    }
  }

  async verify(reconnect = false, force = false) {
    if (this.operation) await this.operation;
    if (!this.admitted || this.admitted.url !== this.getUrl())
      throw new Error('OpenCode connection has not been approved');
    // The first event stream completes the connection that was just approved.
    const firstStream = reconnect && !this.streamOpened;
    if (firstStream) {
      this.streamOpened = true;
      if (!force) return;
    }
    if (reconnect || force || Date.now() - this.checkedAt >= 1000) {
      // An unverifiable listener's approval lasts only for the current connection.
      if (reconnect && !firstStream && this.admitted.account.kind === 'unknown')
        this.requiresConsent = true;
      await this.admit();
    }
  }
}
