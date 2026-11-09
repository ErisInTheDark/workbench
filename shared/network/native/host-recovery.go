// No exports. Own automatic host publication recovery after host Tailscale becomes unavailable.
package main

import (
	"context"
	"errors"
	"sync"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
)

const (
	hostRecoveryFirstDelay = time.Second
	hostRecoveryMaxDelay   = 30 * time.Second
)

// Marks failures caused by host Tailscale being unreachable or disconnected; only these recover automatically.
type hostTailscaleError struct{ message string }

func (err *hostTailscaleError) Error() string { return err.message }

func hostTailscaleUnavailable(message string) error { return &hostTailscaleError{message: message} }

func isHostTailscaleUnavailable(err error) bool {
	var target *hostTailscaleError
	return errors.As(err, &target)
}

func hostRecoveryDelay(attempt int) time.Duration {
	if attempt <= 0 { return 0 }
	delay := hostRecoveryFirstDelay
	for step := 1; step < attempt && delay < hostRecoveryMaxDelay; step++ { delay *= 2 }
	return min(delay, hostRecoveryMaxDelay)
}

// Waits for host Tailscale to report Running, then re-applies host publication once.
// Consecutive attempts back off until a publication succeeds and stop resets them.
type hostRecovery struct {
	wait     func(context.Context) error
	apply    func(context.Context)
	after    func(time.Duration) <-chan time.Time
	mu       sync.Mutex
	cancel   context.CancelFunc
	attempts int
}

func newHostRecovery(apply func(context.Context)) *hostRecovery {
	return &hostRecovery{
		wait:  func(ctx context.Context) error { return waitForHostTailscale(ctx, time.After) },
		apply: apply, after: time.After,
	}
}

func (recovery *hostRecovery) start(parent context.Context) {
	if recovery == nil { return }
	recovery.mu.Lock()
	defer recovery.mu.Unlock()
	if recovery.cancel != nil || parent.Err() != nil { return }
	ctx, cancel := context.WithCancel(parent)
	recovery.cancel = cancel
	delay := hostRecoveryDelay(recovery.attempts)
	recovery.attempts++
	go recovery.run(ctx, cancel, delay)
}

func (recovery *hostRecovery) stop() {
	if recovery == nil { return }
	recovery.mu.Lock()
	defer recovery.mu.Unlock()
	if recovery.cancel != nil { recovery.cancel() }
	recovery.cancel, recovery.attempts = nil, 0
}

func (recovery *hostRecovery) run(ctx context.Context, cancel context.CancelFunc, delay time.Duration) {
	defer cancel()
	if delay > 0 {
		select {
		case <-ctx.Done(): return
		case <-recovery.after(delay):
		}
	}
	if recovery.wait(ctx) != nil { return }
	recovery.mu.Lock()
	if ctx.Err() != nil { recovery.mu.Unlock(); return }
	// Cleared before applying so a failed re-apply can start the next attempt.
	recovery.cancel = nil
	recovery.mu.Unlock()
	recovery.apply(ctx)
}

func waitForHostTailscale(ctx context.Context, after func(time.Duration) <-chan time.Time) error {
	for attempt := 0; ; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done(): return ctx.Err()
			case <-after(hostRecoveryDelay(attempt)):
			}
		}
		watcher, err := (&local.Client{}).WatchIPNBus(ctx, ipn.NotifyInitialState)
		if err != nil {
			if ctx.Err() != nil { return ctx.Err() }
			continue
		}
		for {
			notification, err := watcher.Next()
			if err != nil { break }
			if notification.State != nil && *notification.State == ipn.Running {
				watcher.Close()
				return nil
			}
		}
		watcher.Close()
		if ctx.Err() != nil { return ctx.Err() }
	}
}
