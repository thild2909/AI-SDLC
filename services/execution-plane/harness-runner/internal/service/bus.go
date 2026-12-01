package service

import (
	"sync"
	"time"
)

// busEvent is one HarnessEvent.
type busEvent struct {
	Seq  int64
	Type string
	Data map[string]any
	At   time.Time
}

// bus keeps the session's event history (bounded) and fans out live events. A subscription ends when the
// current run ends (paused / terminal); a resumed run opens a new epoch.
type bus struct {
	mu      sync.Mutex
	seq     int64
	history []busEvent
	subs    map[int]chan busEvent
	next    int
	ended   bool
}

const busHistory = 5000

func newBus() *bus { return &bus{subs: map[int]chan busEvent{}} }

func (b *bus) publish(typ string, data map[string]any, at time.Time) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.ended = false
	b.seq++
	e := busEvent{Seq: b.seq, Type: typ, Data: data, At: at}
	b.history = append(b.history, e)
	if len(b.history) > busHistory {
		b.history = b.history[len(b.history)-busHistory:]
	}
	for _, c := range b.subs {
		select {
		case c <- e:
		default: // slow consumer: drop (history remains for replay)
		}
	}
}

// endRun closes live subscriptions (they reconnect after a resume).
func (b *bus) endRun() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.ended = true
	for id, c := range b.subs {
		close(c)
		delete(b.subs, id)
	}
}

func (b *bus) subscribe(after int64) (<-chan busEvent, func()) {
	b.mu.Lock()
	defer b.mu.Unlock()
	c := make(chan busEvent, busHistory+256)
	for _, e := range b.history {
		if e.Seq > after {
			c <- e
		}
	}
	if b.ended {
		close(c)
		return c, func() {}
	}
	id := b.next
	b.next++
	b.subs[id] = c
	return c, func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		if ch, ok := b.subs[id]; ok {
			close(ch)
			delete(b.subs, id)
		}
	}
}
