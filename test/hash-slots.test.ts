import { describe, expect, it } from 'vitest';
import { withHashSlot, withShopHashSlot } from '../src/auth/credentials.ts';

// Lets every callback that is ready to run, run. No timing: this only orders promise callbacks.
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

// A call that stays inside its slot until open() is called.
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

describe('password hash slots', () => {
  it('runs at most three password hashes at once, so one thread of the four is always free', async () => {
    const started: number[] = [];
    const release = gate();
    const calls = [0, 1, 2, 3].map((i) =>
      withHashSlot(async () => {
        started.push(i);
        await release.wait;
      }),
    );
    await settle();
    expect(started).toEqual([0, 1, 2]);
    release.open();
    await Promise.all(calls);
    expect(started).toEqual([0, 1, 2, 3]);
  });

  it("lets one shop's waiting hashes hold no global slot, so another shop's sign-in still gets one", async () => {
    // Fill the three global slots, one gate each, so they can be freed one at a time.
    const holds = [gate(), gate(), gate()];
    const heldCalls = holds.map((h) => withHashSlot(() => h.wait));

    // Four hashes for shop A. Only one of them may take a global slot at a time.
    let running = 0;
    let most = 0;
    const started: number[] = [];
    const aRelease = gate();
    const aCalls = [0, 1, 2, 3].map((i) =>
      withShopHashSlot('shop-a', async () => {
        started.push(i);
        running += 1;
        most = Math.max(most, running);
        await aRelease.wait;
        running -= 1;
      }),
    );

    // Free one global slot: A's first call takes it, and A's others wait at A's gate.
    holds[0]!.open();
    await settle();
    expect(started).toEqual([0]);

    // Free a second global slot. A's others cannot use it, so B's sign-in gets it at once.
    holds[1]!.open();
    let bDone = false;
    // Shop B's sign-in takes a global slot directly, as login does.
    const bCall = withHashSlot(async () => 'b').then(() => {
      bDone = true;
    });
    await settle();
    expect(bDone).toBe(true);
    expect(started).toEqual([0]);

    holds[2]!.open();
    aRelease.open();
    await Promise.all([...heldCalls, ...aCalls, bCall]);
    expect(started).toEqual([0, 1, 2, 3]);
    expect(most).toBe(1);
  });
});
