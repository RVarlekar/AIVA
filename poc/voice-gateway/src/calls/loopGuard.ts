/**
 * Stops takeover from creating a forwarding loop.
 *
 * Takeover transfers the caller to the owner's phone. If that phone forwards
 * busy/unanswered calls to AIVA, a declined or missed takeover comes straight
 * back as a new incoming call. That call is a "bounce" when:
 *  - the caller was transferred to the owner within the bounce window, or
 *  - the call arrives from our own AIVA number (the transfer leg presented our
 *    number as caller id), or
 *  - the carrier reports it has already been diverted maxDiversions times.
 * A bounced call is answered by the AI in message-only mode, with no takeover
 * offered, so the caller never rings round in circles.
 */

/** Indian numbers appear as +91XXXXXXXXXX, 0XXXXXXXXXX or XXXXXXXXXX; compare the last 10 digits. */
export function numberKey(number: string): string {
  return number.replace(/\D/g, "").slice(-10);
}

export interface LoopCheck {
  bounced: boolean;
  reason: string | null;
}

export class LoopGuard {
  private readonly referrals = new Map<string, number>();

  constructor(
    private readonly windowMs: number,
    private readonly maxDiversions: number,
  ) {}

  recordReferral(caller: string | null, nowMs: number = Date.now()): void {
    if (caller) this.referrals.set(numberKey(caller), nowMs);
  }

  check(
    call: { from: string | null; to: string | null; hops: number },
    nowMs: number = Date.now(),
  ): LoopCheck {
    if (call.hops >= this.maxDiversions) {
      return { bounced: true, reason: `the carrier diverted this call ${call.hops} times` };
    }
    if (call.from && call.to && numberKey(call.from) === numberKey(call.to)) {
      return { bounced: true, reason: "the call came from the AIVA number itself" };
    }
    if (call.from) {
      const referredAt = this.referrals.get(numberKey(call.from));
      if (referredAt !== undefined && nowMs - referredAt <= this.windowMs) {
        return {
          bounced: true,
          reason: "this caller was transferred to the owner moments ago and came back",
        };
      }
    }
    this.prune(nowMs);
    return { bounced: false, reason: null };
  }

  private prune(nowMs: number): void {
    for (const [key, at] of this.referrals) {
      if (nowMs - at > this.windowMs) this.referrals.delete(key);
    }
  }
}
