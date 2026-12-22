import { test } from "node:test";
import assert from "node:assert/strict";
import { IdentityRefreshTimer } from "../auth/identityRefreshTimer";

test("refresh retries back off, coalesce, reset on a new grant and stop on disposal", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let attempts = 0;
    const timer = new IdentityRefreshTimer(
        () => {
            attempts++;
            return Promise.reject(new Error("offline"));
        },
        () => undefined,
    );
    t.after(() => timer.dispose());
    timer.retry();
    timer.retry();
    for (const [index, delay] of [30, 60, 120, 240, 300, 300].entries()) {
        t.mock.timers.tick(delay * 1000 - 1);
        assert.equal(attempts, index);
        t.mock.timers.tick(1);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(attempts, index + 1);
    }
    timer.schedule(Date.now() + 3600000);
    t.mock.timers.tick(300000);
    assert.equal(attempts, 6);
    timer.stop();
    timer.retry();
    t.mock.timers.tick(30000);
    assert.equal(attempts, 7);
    timer.dispose();
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(3600000);
    assert.equal(attempts, 7);
});
