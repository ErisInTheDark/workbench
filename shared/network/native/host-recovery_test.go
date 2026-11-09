// No exports. Verify host publication recovery waits for Tailscale, never overlaps, cancels cleanly and backs off.
package main

import (
	"context"
	"errors"
	"io"
	"testing"
	"time"
)

type recoveryWait struct {
	ctx   context.Context
	reply chan error
}

type recoveryProbe struct {
	waits   chan recoveryWait
	applied chan struct{}
	delays  chan time.Duration
}

func newProbedRecovery() (*hostRecovery, *recoveryProbe) {
	probe := &recoveryProbe{waits: make(chan recoveryWait, 4), applied: make(chan struct{}, 4), delays: make(chan time.Duration, 4)}
	recovery := &hostRecovery{
		wait: func(ctx context.Context) error {
			call := recoveryWait{ctx: ctx, reply: make(chan error, 1)}
			probe.waits <- call
			return <-call.reply
		},
		apply: func(context.Context) { probe.applied <- struct{}{} },
		after: func(delay time.Duration) <-chan time.Time {
			probe.delays <- delay
			fired := make(chan time.Time, 1)
			fired <- time.Time{}
			return fired
		},
	}
	return recovery, probe
}

// Guards against a hung goroutine failing the suite only at the global test timeout.
func receive[T any](t *testing.T, channel <-chan T) T {
	t.Helper()
	select {
	case value := <-channel:
		return value
	case <-time.After(5 * time.Second):
		t.Fatal("recovery did not progress")
		panic("unreachable")
	}
}

func TestHostRecoveryAppliesOnceTailscaleRuns(t *testing.T) {
	recovery, probe := newProbedRecovery()
	recovery.start(context.Background())
	recovery.start(context.Background())
	call := receive(t, probe.waits)
	if recovery.attempts != 1 { t.Fatal("a pending recovery started another attempt") }
	call.reply <- nil
	receive(t, probe.applied)
}

func TestHostRecoveryStopCancelsPendingWait(t *testing.T) {
	recovery, probe := newProbedRecovery()
	recovery.start(context.Background())
	call := receive(t, probe.waits)
	recovery.stop()
	receive(t, call.ctx.Done())
	call.reply <- call.ctx.Err()
	parent, cancel := context.WithCancel(context.Background())
	cancel()
	recovery.start(parent)
	if recovery.attempts != 0 { t.Fatal("a closed owner started recovery") }
}

func TestHostRecoveryBacksOffUntilPublished(t *testing.T) {
	recovery, probe := newProbedRecovery()
	expected := []time.Duration{0, hostRecoveryFirstDelay, 2 * hostRecoveryFirstDelay}
	for _, delay := range expected {
		recovery.start(context.Background())
		if delay > 0 && receive(t, probe.delays) != delay { t.Fatal("repeated failures did not back off") }
		receive(t, probe.waits).reply <- nil
		receive(t, probe.applied)
	}
	recovery.stop()
	recovery.start(context.Background())
	receive(t, probe.waits).reply <- nil
	receive(t, probe.applied)
	if len(probe.delays) != 0 { t.Fatal("a successful publication did not reset backoff") }
	if hostRecoveryDelay(100) != hostRecoveryMaxDelay { t.Fatal("backoff is not capped") }
}

func TestHostFailureRecoversOnlyTailscaleLoss(t *testing.T) {
	recovery, probe := newProbedRecovery()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	owner := &networkProcess{ctx: ctx, output: io.Discard, recovery: recovery}
	_, unavailable := hostIdentityFromStatus(nil)
	owner.hostFailure(errors.Join(unavailable, errors.New("watcher close failed")))
	call := receive(t, probe.waits)
	owner.hostFailure(errors.New("that Tailscale port already belongs to another serve mapping"))
	receive(t, call.ctx.Done())
	call.reply <- call.ctx.Err()
	if owner.runtime.DaemonServe.Phase != "failed" { t.Fatal("recovery hid the publication failure") }
}
