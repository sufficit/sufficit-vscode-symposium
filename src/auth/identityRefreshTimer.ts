/** One renewal timer per host. A new grant replaces any pending retry. */
export class IdentityRefreshTimer {
    private handle?: ReturnType<typeof setTimeout>;
    private delay = 30_000;
    private disposed = false;

    constructor(
        private readonly renew: () => Promise<unknown>,
        private readonly log: (message: string) => void,
    ) {}

    schedule(expiresAtMs: number): void {
        this.stop();
        this.arm(Math.max(10_000, expiresAtMs - Date.now() - 300_000));
    }

    retry(): void {
        if (this.disposed || this.handle) return;
        this.arm(this.delay);
        this.delay = Math.min(300_000, this.delay * 2);
    }

    stop(): void {
        clearTimeout(this.handle);
        this.handle = undefined;
        this.delay = 30_000;
    }

    dispose(): void {
        this.disposed = true;
        this.stop();
    }

    private arm(delay: number): void {
        if (this.disposed) return;
        this.handle = setTimeout(() => {
            this.handle = undefined;
            void this.renew().catch(() => {
                this.log("[auth] scheduled renewal failed unexpectedly");
                this.retry();
            });
        }, delay);
    }
}
